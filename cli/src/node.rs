use crate::client::{INVALID, Registry, Result, decode};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::HashSet,
    io::{BufRead, Write},
    path::{Path, PathBuf},
};
use weight_index::catalog::{valid_hex, valid_id};

/// A copy is safe to drop only when at least this many other verified copies remain.
pub const SAFE_OTHERS: u32 = 3;
const MAX_IN_USE: usize = 1000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Listing {
    capacity_bytes: String,
    committed_bytes: String,
    total_holdings: u32,
    holdings: Vec<Holding>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Holding {
    snapshot_id: String,
    hf_repo_id: String,
    committed_bytes: String,
    total_bytes: String,
    verified_copies: u32,
    complete: bool,
    current: bool,
    planned: bool,
}

/// One snapshot this key holds or plans to hold, as the registry counts it.
#[derive(Clone, Debug, PartialEq)]
pub struct Held {
    pub id: String,
    pub repo: String,
    pub bytes: u64,
    pub total: u64,
    pub copies: u32,
    pub complete: bool,
    pub current: bool,
    pub planned: bool,
}

pub struct Node {
    pub capacity: u64,
    pub committed: u64,
    pub held: Vec<Held>,
    pub hidden: u32,
}

fn valid_repo(raw: &str) -> bool {
    let mut parts = raw.split('/');
    let ok = |p: Option<&str>| {
        p.is_some_and(|p| {
            !p.is_empty()
                && p.len() <= 96
                && !p.starts_with('.')
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
    };
    ok(parts.next()) && ok(parts.next()) && parts.next().is_none()
}

fn number(raw: &str) -> Result<u64> {
    if raw.is_empty() || raw.len() > 16 || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(INVALID);
    }
    raw.parse().map_err(|_| INVALID)
}

/// The registry's error code, or empty when the body is not a known shape.
fn problem_code(mut response: ureq::http::Response<ureq::Body>) -> String {
    #[derive(Deserialize)]
    struct Problem {
        error: String,
    }
    let raw = response
        .body_mut()
        .with_config()
        .limit(4096)
        .read_to_vec()
        .unwrap_or_default();
    serde_json::from_slice::<Problem>(&raw)
        .map(|p| p.error)
        .unwrap_or_default()
}

fn read_error(response: ureq::http::Response<ureq::Body>) -> &'static str {
    let status = response.status().as_u16();
    let code = problem_code(response);
    match (status, code.as_str()) {
        (409, "challenge_open") => {
            "A check is still open for this snapshot. Let it finish or expire (10 minutes), then retry."
        }
        (409, "replayed") => "This signed request was already received. Retry.",
        (404, "backup_not_found") => "This key holds no copy or plan for that snapshot.",
        (401, _) => "Check registration, identity and system clock.",
        (429, _) => "Request limit reached. Retry later.",
        _ => "Registry refused the request.",
    }
}

/// The key's holdings. Naming a snapshot makes the registry include it even
/// when it falls outside the 200 most widely held.
pub fn node(client: &Registry, target: Option<&str>) -> Result<Node> {
    let body = match target {
        Some(id) => json!({ "snapshot_id": id }),
        None => json!({}),
    };
    let response = client.post("/api/backups/list", &body)?;
    if response.status().as_u16() != 200 {
        return Err(read_error(response));
    }
    let listing: Listing = decode(response, 1 << 18)?;
    let limit = if target.is_some() { 201 } else { 200 };
    if listing.holdings.len() > limit || listing.total_holdings < listing.holdings.len() as u32 {
        return Err(INVALID);
    }
    let mut held = Vec::with_capacity(listing.holdings.len());
    let mut seen = HashSet::new();
    for h in listing.holdings {
        let bytes = number(&h.committed_bytes)?;
        let total = number(&h.total_bytes)?;
        if !valid_id(&h.snapshot_id)
            || !valid_repo(&h.hf_repo_id)
            || bytes > total
            || !seen.insert(h.snapshot_id.clone())
        {
            return Err(INVALID);
        }
        held.push(Held {
            id: h.snapshot_id,
            repo: h.hf_repo_id,
            bytes,
            total,
            copies: h.verified_copies,
            complete: h.complete,
            current: h.current,
            planned: h.planned,
        });
    }
    let node = Node {
        capacity: number(&listing.capacity_bytes)?,
        committed: number(&listing.committed_bytes)?,
        hidden: listing.total_holdings - held.len() as u32,
        held,
    };
    Ok(node)
}

/// Pick copies to drop so `needed` bytes fit. Only complete, current copies that
/// at least `SAFE_OTHERS` other keys also hold qualify, most widely held first.
/// Returns None when safe drops cannot free enough space.
pub fn plan_drops<'a>(
    held: &'a [Held],
    keep: &HashSet<String>,
    target: &str,
    free: u64,
    needed: u64,
) -> Option<Vec<&'a Held>> {
    let mut candidates: Vec<&Held> = held
        .iter()
        .filter(|h| {
            h.id != target
                && !keep.contains(&h.id)
                && !h.planned
                && h.current
                && h.complete
                && h.copies > SAFE_OTHERS
        })
        .collect();
    candidates.sort_by(|a, b| {
        b.copies
            .cmp(&a.copies)
            .then(b.bytes.cmp(&a.bytes))
            .then(a.id.cmp(&b.id))
    });
    let mut room = free;
    let mut chosen = Vec::new();
    for h in candidates {
        if room >= needed {
            break;
        }
        room = room.saturating_add(h.bytes);
        chosen.push(h);
    }
    (room >= needed).then_some(chosen)
}

fn status(h: &Held, keep: &HashSet<String>) -> &'static str {
    if !h.current {
        "old revision"
    } else if h.planned {
        "planned"
    } else if !h.complete {
        "checking"
    } else if h.copies == 1 {
        "only copy"
    } else if h.copies <= SAFE_OTHERS {
        "needed"
    } else if keep.contains(&h.id) {
        "in use"
    } else {
        "safe to drop"
    }
}

pub fn size(bytes: u64) -> String {
    let b = bytes as f64;
    if b >= 1e12 {
        format!("{:.2} TB", b / 1e12)
    } else if b >= 1e9 {
        format!("{:.1} GB", b / 1e9)
    } else if b >= 1e6 {
        format!("{:.1} MB", b / 1e6)
    } else {
        format!("{bytes} bytes")
    }
}

pub fn holdings(client: &Registry, in_use: &Path) -> Result<()> {
    let node = node(client, None)?;
    let keep = InUse::load(in_use)?.ids();
    println!(
        "{} of {} committed. {} free.",
        size(node.committed),
        size(node.capacity),
        size(node.capacity.saturating_sub(node.committed))
    );
    if node.held.is_empty() {
        println!("Nothing on this node yet. Run use or recommend to add a model.");
    }
    for h in &node.held {
        let mark = if keep.contains(&h.id) { "*" } else { " " };
        println!(
            "{mark} {:<48} {:>10}  {} verified  {}  {}",
            h.repo,
            size(h.bytes),
            h.copies,
            status(h, &keep),
            h.id
        );
    }
    if node.hidden > 0 {
        println!("{} more not shown.", node.hidden);
    }
    if !keep.is_empty() {
        println!("* in use on this machine. use and unuse change this list.");
    }
    Ok(())
}

pub fn withdraw(client: &Registry, id: &str) -> Result<()> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Ack {
        withdrawn: String,
    }
    if !valid_id(id) {
        return Err("Check the snapshot UUID.");
    }
    let response = client.post("/api/backups/withdraw", &json!({"snapshot_id":id}))?;
    if response.status().as_u16() != 200 {
        return Err(read_error(response));
    }
    let ack: Ack = decode(response, 4096)?;
    if ack.withdrawn != id {
        return Err(INVALID);
    }
    Ok(())
}

/// Local list of snapshots the contributor runs. Never sent to the registry.
pub struct InUse {
    entries: Vec<(String, String)>,
}

impl InUse {
    pub fn load(path: &Path) -> Result<Self> {
        let text = match std::fs::read_to_string(path) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(_) => return Err("Cannot read the in-use list."),
        };
        let mut entries = Vec::new();
        for line in text.lines().filter(|l| !l.trim().is_empty()) {
            let (id, repo) = line.split_once(' ').ok_or("In-use list is damaged.")?;
            if !valid_id(id) || !valid_repo(repo) || entries.len() >= MAX_IN_USE {
                return Err("In-use list is damaged.");
            }
            entries.push((id.to_owned(), repo.to_owned()));
        }
        Ok(Self { entries })
    }
    pub fn ids(&self) -> HashSet<String> {
        self.entries.iter().map(|(id, _)| id.clone()).collect()
    }
    fn save(&self, path: &Path) -> Result<()> {
        let dir = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let mut file =
            tempfile::NamedTempFile::new_in(dir).map_err(|_| "Cannot save the in-use list.")?;
        for (id, repo) in &self.entries {
            writeln!(file, "{id} {repo}").map_err(|_| "Cannot save the in-use list.")?;
        }
        file.persist(path)
            .map_err(|_| "Cannot save the in-use list.")?;
        Ok(())
    }
    fn add(&mut self, id: &str, repo: &str) -> Result<()> {
        self.entries.retain(|(_, r)| !r.eq_ignore_ascii_case(repo));
        if self.entries.len() >= MAX_IN_USE {
            return Err("The in-use list is full. Remove a model with unuse first.");
        }
        self.entries.push((id.to_owned(), repo.to_owned()));
        Ok(())
    }
}

pub fn unuse(in_use: &Path, repo: &str) -> Result<()> {
    let mut list = InUse::load(in_use)?;
    let before = list.entries.len();
    list.entries.retain(|(_, r)| !r.eq_ignore_ascii_case(repo));
    if list.entries.len() == before {
        return Err("That model is not on the in-use list.");
    }
    list.save(in_use)?;
    println!("{repo} is no longer marked in use. It stays on the node until you drop it.");
    Ok(())
}

struct Target {
    repo: String,
    id: String,
    sha: String,
    total: u64,
    copies: u32,
    shareable: bool,
}

fn find(client: &Registry, repo: &str) -> Result<Option<Target>> {
    #[derive(Deserialize)]
    struct Catalog {
        models: Vec<Model>,
        next_cursor: Option<String>,
    }
    #[derive(Deserialize)]
    struct Model {
        hf_repo_id: String,
        redistribution_allowed: bool,
        snapshots: [Pin; 1],
    }
    #[derive(Deserialize)]
    struct Pin {
        id: String,
        hf_commit_sha: String,
        total_bytes: String,
        verified_backup_count: u32,
        files_missing_sha256: u32,
    }
    let mut cursor: Option<String> = None;
    for _ in 0..20 {
        let after = cursor
            .as_deref()
            .map(|c| format!("&cursor={c}"))
            .unwrap_or_default();
        let page: Catalog = client.get(&format!("/api/models?q={repo}&limit=100{after}"))?;
        for model in page.models {
            // Hugging Face ids ignore case. Keep the registry's own spelling.
            if !model.hf_repo_id.eq_ignore_ascii_case(repo) {
                continue;
            }
            let [pin] = model.snapshots;
            if !valid_id(&pin.id) || !valid_hex(&pin.hf_commit_sha, 40) {
                return Err(INVALID);
            }
            if pin.files_missing_sha256 > 0 {
                return Err("This model still lacks trusted checksums. Try again later.");
            }
            if !valid_repo(&model.hf_repo_id) {
                return Err(INVALID);
            }
            return Ok(Some(Target {
                repo: model.hf_repo_id,
                id: pin.id,
                sha: pin.hf_commit_sha,
                total: number(&pin.total_bytes)?,
                copies: pin.verified_backup_count,
                shareable: model.redistribution_allowed,
            }));
        }
        match page.next_cursor {
            Some(next) if valid_id(&next) => cursor = Some(next),
            Some(_) => return Err(INVALID),
            None => return Ok(None),
        }
    }
    Err(INVALID)
}

fn confirm(question: &str) -> bool {
    print!("{question} (y/N) ");
    let _ = std::io::stdout().flush();
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line).is_ok()
        && matches!(line.trim().to_ascii_lowercase().as_str(), "y" | "yes")
}

pub struct UseOptions<'a> {
    pub repo: &'a str,
    pub root: Option<&'a Path>,
    pub yes: bool,
    pub in_use: &'a Path,
    pub registry: &'a str,
}

pub fn use_model(client: &Registry, o: UseOptions) -> Result<()> {
    if !valid_repo(o.repo) {
        return Err("Use a Hugging Face repository id like org/name.");
    }
    let Some(target) = find(client, o.repo)? else {
        return Err(
            "Not in the registry, so it would not count as a copy. Download it outside your node budget.",
        );
    };
    let repo = target.repo.as_str();
    let mut list = InUse::load(o.in_use)?;
    let node = node(client, Some(&target.id))?;
    let mine = node.held.iter().find(|h| h.id == target.id);
    let short = &target.sha[..7];
    println!(
        "{}  commit {short}  {}  {} verified {}",
        repo,
        size(target.total),
        target.copies,
        if target.copies == 1 { "copy" } else { "copies" }
    );
    let folder = o
        .root
        .map(|r| r.join(repo.replace('/', std::path::MAIN_SEPARATOR_STR)))
        .unwrap_or_else(|| PathBuf::from(repo));
    if mine.is_some_and(|h| h.complete) {
        list.add(&target.id, repo)?;
        list.save(o.in_use)?;
        println!("Already on this node and counted. Marked in use, so it will not be dropped.");
        return Ok(());
    }
    let needed = target.total - mine.map_or(0, |h| h.bytes.min(target.total));
    let free = node.capacity.saturating_sub(node.committed);
    let keep = list.ids();
    let drops = plan_drops(&node.held, &keep, &target.id, free, needed).ok_or(
        "Not enough room, and nothing else on this node is safe to drop. Raise your budget with capacity.",
    )?;
    if drops.is_empty() {
        println!("Fits in your budget: {} free.", size(free));
    } else {
        println!(
            "Your node needs {} more room. Drop copies others already keep:",
            size(needed - free)
        );
        for h in &drops {
            println!(
                "  {:<44} {:>10}   {} others keep it",
                h.repo,
                size(h.bytes),
                h.copies - 1
            );
        }
        let names: Vec<&str> = drops.iter().map(|h| h.repo.as_str()).collect();
        if !o.yes && !confirm(&format!("Drop {} and add {}?", names.join(", "), repo)) {
            return Err("Nothing changed.");
        }
        let mut done: Vec<&str> = Vec::new();
        for h in &drops {
            if let Err(reason) = withdraw(client, &h.id) {
                // Earlier drops already stopped counting. Say exactly where it stopped.
                eprintln!("Could not drop {}: {reason}", h.repo);
                if !done.is_empty() {
                    eprintln!("Already dropped: {}.", done.join(", "));
                }
                eprintln!("{repo} was not planned or marked in use. Run use again to finish.");
                return Err("Stopped before adding the model.");
            }
            done.push(&h.repo);
            println!(
                "Dropped {}. Delete its folder now to free the space.",
                h.repo
            );
        }
    }
    if target.copies < SAFE_OTHERS && !mine.is_some_and(|h| h.planned) {
        let plan = client.post(
            "/api/assignments/reserve",
            &json!({"snapshot_id":target.id}),
        )?;
        match plan.status().as_u16() {
            201 => println!("Planned {repo} for this node for 48 hours."),
            status => {
                let code = problem_code(plan);
                match (status, code.as_str()) {
                    (409, "unavailable") => println!(
                        "Not planned: enough others already plan it. Your copy still counts once checked."
                    ),
                    (409, "already_reserved") => println!("Already planned for this node."),
                    _ => {
                        if !drops.is_empty() {
                            eprintln!("Dropped copies stay dropped, but {repo} was not planned.");
                        }
                        return Err(match status {
                            401 => "Check registration, identity and system clock.",
                            404 => "The registry no longer lists this snapshot. Run use again.",
                            429 => "Request limit reached. Run use again later.",
                            _ => "Registry could not plan the model. Run use again later.",
                        });
                    }
                }
            }
        }
    }
    list.add(&target.id, repo)?;
    list.save(o.in_use)?;
    println!();
    println!("Download it from Hugging Face. Nothing passes through the registry:");
    println!(
        "  hf download {} --revision {} --local-dir {}",
        repo,
        target.sha,
        folder.display()
    );
    println!("Point your app at that folder. Then prove the copy so it counts:");
    println!(
        "  weight-index verify --registry {} --snapshot {} --root {}",
        o.registry,
        target.id,
        folder.display()
    );
    if target.shareable {
        println!("Its license allows sharing. Seeding is optional: see report-seeding.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn held(id: u8, bytes: u64, copies: u32) -> Held {
        Held {
            id: format!("00000000-0000-4000-8000-0000000000{id:02}"),
            repo: format!("org/m{id}"),
            bytes,
            total: bytes,
            copies,
            complete: true,
            current: true,
            planned: false,
        }
    }

    #[test]
    fn drops_only_widely_held_copies_most_redundant_first() {
        let list = vec![
            held(1, 50, 4),
            held(2, 30, 6),
            held(3, 90, 3),
            held(4, 40, 5),
        ];
        let keep = HashSet::new();
        let picked = plan_drops(&list, &keep, "x", 10, 45).unwrap();
        assert_eq!(picked, vec![&list[1], &list[3]]);
        assert!(plan_drops(&list, &keep, "x", 10, 5).unwrap().is_empty());
        // The copy with only two others is never offered.
        assert!(plan_drops(&list, &keep, "x", 0, 121).is_none());
        assert_eq!(plan_drops(&list, &keep, "x", 0, 120).unwrap().len(), 3);
    }

    #[test]
    fn never_drops_kept_planned_partial_old_or_target_copies() {
        let mut list = vec![held(1, 10, 9); 5];
        for (i, h) in list.iter_mut().enumerate() {
            h.id = format!("00000000-0000-4000-8000-00000000000{i}");
        }
        list[1].planned = true;
        list[2].complete = false;
        list[3].current = false;
        let keep = HashSet::from([list[4].id.clone()]);
        assert!(plan_drops(&list, &keep, &list[0].id.clone(), 0, 1).is_none());
        assert_eq!(status(&list[3], &keep), "old revision");
        assert_eq!(status(&list[4], &keep), "in use");
    }

    #[test]
    fn rejects_unsafe_repository_ids() {
        assert!(valid_repo("deepseek-ai/DeepSeek-R1-Distill-Qwen-7B"));
        for bad in [
            "org",
            "org/",
            "/name",
            "a/b/c",
            "../key",
            "org/..",
            "org/na me",
            "org/n&q=x",
        ] {
            assert!(!valid_repo(bad), "{bad}");
        }
    }

    #[test]
    fn in_use_list_round_trips_and_rejects_damage() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("key.in-use");
        let mut list = InUse::load(&path).unwrap();
        list.add("00000000-0000-4000-8000-000000000001", "org/a")
            .unwrap();
        list.add("00000000-0000-4000-8000-000000000002", "Org/A")
            .unwrap();
        list.save(&path).unwrap();
        let again = InUse::load(&path).unwrap();
        assert_eq!(again.entries.len(), 1);
        assert!(again.ids().contains("00000000-0000-4000-8000-000000000002"));
        std::fs::write(&path, "nope org/a\n").unwrap();
        assert!(InUse::load(&path).is_err());
    }

    #[test]
    fn in_use_list_refuses_to_grow_past_what_it_can_load() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("key.in-use");
        let mut list = InUse::load(&path).unwrap();
        for i in 0..MAX_IN_USE {
            list.add(
                &format!("00000000-0000-4000-8000-{i:012}"),
                &format!("org/m{i}"),
            )
            .unwrap();
        }
        assert!(
            list.add("00000000-0000-4000-8000-999999999999", "org/extra")
                .is_err()
        );
        // Replacing an entry already on the list still works when full.
        list.add("00000000-0000-4000-8000-999999999999", "org/m0")
            .unwrap();
        list.save(&path).unwrap();
        assert_eq!(InUse::load(&path).unwrap().entries.len(), MAX_IN_USE);
    }
}
