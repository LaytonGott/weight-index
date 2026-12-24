use crate::{
    client::{INVALID, Registry, Result},
    local::stamp,
    node::confirm,
    swarm::{self, Network, Swarm},
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, IsTerminal, Read},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use ureq::unversioned::{
    resolver::{DefaultResolver, ResolvedSocketAddrs, Resolver},
    transport::{DefaultConnector, NextTimeout},
};
use url::Url;
use weight_index::catalog::{ManifestFile, valid_hex, valid_id};

#[derive(clap::Args)]
pub struct Options {
    /// Print the magnet for an external client if mirrors fail. Peers see your IP.
    #[arg(long)]
    magnet: bool,
    /// Download from people sharing the model instead of Hugging Face. They can see your IP address.
    #[arg(long, conflicts_with = "magnet")]
    torrent: bool,
    /// Download one exact manifest path instead of the entire repository.
    #[arg(long, conflicts_with = "magnet")]
    file: Option<String>,
    #[arg(long, default_value = "https://weight-index-sandy.vercel.app")]
    registry: String,
    #[arg(long, required_unless_present = "repo", conflicts_with = "repo")]
    snapshot: Option<String>,
    /// Publisher and repository, for example unsloth/Qwen3-32B-GGUF.
    repo: Option<String>,
    /// Quoted path glob. * matches across folders and ? matches one character.
    #[arg(requires="repo",conflicts_with_all=["file","magnet"])]
    pattern: Option<String>,
    #[arg(long)]
    out: Option<PathBuf>,
}

#[derive(Deserialize)]
struct Catalog {
    models: Vec<Model>,
    next_cursor: Option<String>,
}
#[derive(Deserialize)]
struct Model {
    hf_repo_id: String,
    #[serde(default)]
    format: String,
    vram_gb_estimate: Option<u64>,
    #[serde(default)]
    downloads: u64,
    redistribution_allowed: bool,
    license_type: String,
    snapshots: [Pin; 1],
}
#[derive(Deserialize)]
struct Pin {
    id: String,
    hf_commit_sha: String,
    license_type: String,
    license_name: Option<String>,
    #[serde(default)]
    mirrors: Vec<String>,
    magnet_uri: Option<String>,
    bt_v2_infohash: Option<String>,
    swarm: Option<Swarm>,
}

#[derive(Debug)]
struct PublicDns;
impl Resolver for PublicDns {
    fn resolve(
        &self,
        uri: &ureq::http::Uri,
        config: &ureq::config::Config,
        timeout: NextTimeout,
    ) -> std::result::Result<ResolvedSocketAddrs, ureq::Error> {
        let mut result = self.empty();
        for addr in &DefaultResolver::default().resolve(uri, config, timeout)? {
            if let std::net::IpAddr::V4(ip) = addr.ip() {
                let [a, b, _, _] = ip.octets();
                if !ip.is_private()
                    && !ip.is_loopback()
                    && !ip.is_link_local()
                    && !ip.is_documentation()
                    && a != 0
                    && a < 224
                    && !matches!((a, b), (100, 64..=127) | (192, 0 | 88) | (198, 18 | 19))
                {
                    result.push(*addr);
                }
            }
        }
        if result.is_empty() {
            return Err(ureq::Error::HostNotFound);
        }
        Ok(result)
    }
}

fn agent(timeout: u64) -> ureq::Agent {
    let config = ureq::Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(timeout)))
        .build();
    ureq::Agent::with_parts(config, DefaultConnector::default(), PublicDns)
}
fn location(base: &str, file: &ManifestFile) -> Result<String> {
    let mut url = Url::parse(base).map_err(|_| INVALID)?;
    if base.len() > 512
        || !base.ends_with('/')
        || url.scheme() != "https"
        || url.port().is_some()
        || url.domain().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.as_str() != base
    {
        return Err(INVALID);
    }
    url.path_segments_mut()
        .map_err(|_| INVALID)?
        .pop_if_empty()
        .extend(file.path.split('/'));
    Ok(url.into())
}
fn check(mut f: File, entry: &ManifestFile) -> io::Result<bool> {
    if f.metadata()?.len() != entry.size_bytes {
        return Ok(false);
    }
    let mut h = Sha256::new();
    io::copy(&mut f, &mut h)?;
    Ok(bool::from(
        hex::encode(h.finalize())
            .as_bytes()
            .ct_eq(entry.sha256.as_deref().unwrap_or("").as_bytes()),
    ))
}
fn regular(p: &Path) -> io::Result<bool> {
    match p.symlink_metadata() {
        Ok(m) => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if m.nlink() != 1 {
                    return Err(io::Error::other("linked file"));
                }
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if m.file_attributes() & 1024 != 0 {
                    return Err(io::Error::other("reparse point"));
                }
            }
            if !m.is_file() {
                return Err(io::Error::other("unsafe file"));
            }
            Ok(true)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}
fn target(root: &Path, entry: &ManifestFile) -> io::Result<PathBuf> {
    let path = root.join(&entry.path);
    let mut dir = root.to_owned();
    for part in Path::new(&entry.path).parent().unwrap().components() {
        dir.push(part);
        if let Err(e) = fs::create_dir(&dir)
            && e.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(e);
        }
        if !dir.symlink_metadata()?.is_dir() || dir.canonicalize()? != dir {
            return Err(io::Error::other("unsafe directory"));
        }
    }
    Ok(path)
}
fn transfer(client: &ureq::Agent, base: &str, entry: &ManifestFile, path: &Path) -> io::Result<()> {
    let url = location(base, entry).map_err(io::Error::other)?;
    receive(client, &url, entry, path)
}
fn receive(client: &ureq::Agent, url: &str, entry: &ManifestFile, path: &Path) -> io::Result<()> {
    let err = || io::Error::other("mirror failed");
    let tmp = path.with_file_name(format!(".weight-index-{}.part", entry.file_id));
    let exists = regular(&tmp)?;
    let mut start = if exists { tmp.metadata()?.len() } else { 0 };
    if start > entry.size_bytes {
        return Err(err());
    }
    if start == entry.size_bytes && exists && !check(File::open(&tmp)?, entry)? {
        start = 0;
    }
    // Copy the previous prefix into a fresh private file. Never append through an existing link.
    let mut stage = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    if start > 0 && io::copy(&mut File::open(&tmp)?.take(start), &mut stage)? != start {
        return Err(err());
    }
    if start < entry.size_bytes {
        let mut req = client.get(url).header("Accept-Encoding", "identity");
        if start > 0 {
            req = req.header("Range", format!("bytes={start}-"));
        }
        let mut res = req.call().map_err(|_| err())?;
        if res.headers().contains_key("content-encoding") {
            return Err(err());
        }
        match res.status().as_u16() {
            200 => {
                if start > 0 {
                    stage = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
                    start = 0;
                }
            }
            206 if start > 0
                && res
                    .headers()
                    .get("content-range")
                    .and_then(|h| h.to_str().ok())
                    == Some(&format!(
                        "bytes {start}-{}/{}",
                        entry.size_bytes - 1,
                        entry.size_bytes
                    )) => {}
            _ => return Err(err()),
        }
        let want = entry.size_bytes - start;
        let n = io::copy(&mut res.body_mut().as_reader().take(want + 1), &mut stage);
        if stage.as_file().metadata()?.len() < entry.size_bytes {
            stage.persist(&tmp).map_err(|_| err())?;
            return Err(err());
        }
        if n? != want {
            return Err(err());
        }
    }
    if !check(stage.reopen()?, entry)? {
        if exists {
            fs::remove_file(&tmp)?;
        }
        return Err(err());
    }
    stage.persist_noclobber(path).map_err(|_| err())?;
    if exists {
        fs::remove_file(tmp)?;
    }
    Ok(())
}
fn allowed(model: &Model) -> bool {
    let p = &model.snapshots[0];
    model.redistribution_allowed
        && p.license_type == model.license_type
        && matches!(
            (
                p.license_type.as_str(),
                p.license_name
                    .as_deref()
                    .unwrap_or("")
                    .to_ascii_lowercase()
                    .as_str()
            ),
            ("mit", "mit")
                | ("apache_2_0", "apache-2.0")
                | ("bsd_2_clause", "bsd-2-clause")
                | ("bsd_3_clause", "bsd-3-clause")
        )
}
#[derive(clap::Args)]
pub struct Search {
    query: String,
    #[arg(long)]
    vram: Option<u64>,
    #[arg(long)]
    gguf: bool,
    #[arg(long, default_value = "https://weight-index-sandy.vercel.app")]
    registry: String,
}
fn find(client: &Registry, query: &str) -> Result<Vec<Model>> {
    if query.is_empty()
        || query.len() > 96
        || !query
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-/".contains(&b))
    {
        return Err("Use a model name or org/repo.");
    }
    let mut found = Vec::new();
    let mut cursor = String::new();
    for _ in 0..100 {
        let page: Catalog = client.get(&format!("/api/models?limit=100&q={query}{cursor}"))?;
        found.extend(page.models);
        match page.next_cursor {
            None => return Ok(found),
            Some(id) if valid_id(&id) => cursor = format!("&cursor={id}"),
            _ => return Err(INVALID),
        }
    }
    Err(INVALID)
}
pub fn search(o: Search) -> Result<()> {
    let mut results = find(&Registry::connect(&o.registry, None)?, &o.query)?;
    results.sort_by_key(|m| std::cmp::Reverse(m.downloads));
    let mut count = 0;
    for m in results {
        if o.gguf && m.format != "gguf"
            || o.vram
                .is_some_and(|limit| m.vram_gb_estimate.is_none_or(|n| n > limit))
        {
            continue;
        }
        println!(
            "{}  {}  {}  {}",
            m.hf_repo_id,
            m.format,
            m.vram_gb_estimate
                .map_or("unknown VRAM".into(), |n| format!("~{n} GB")),
            if allowed(&m) {
                "pull"
            } else {
                "verification only"
            }
        );
        count += 1;
    }
    if count == 0 {
        println!("No matching models.");
    }
    Ok(())
}
fn matches(pattern: &str, path: &str) -> bool {
    let mut row = vec![false; path.chars().count() + 1];
    row[0] = true;
    for c in pattern.chars() {
        let mut prev = row[0];
        row[0] &= c == '*';
        for (j, x) in path.chars().enumerate() {
            let old = row[j + 1];
            row[j + 1] = if c == '*' {
                old || row[j]
            } else {
                prev && (c == '?' || c.eq_ignore_ascii_case(&x))
            };
            prev = old;
        }
    }
    *row.last().unwrap()
}
/// One listed model that its license lets people pass on, by repository or snapshot.
fn resolve(client: &Registry, repo: Option<&str>, snapshot: Option<&str>) -> Result<Model> {
    let mut models: Vec<_> = if let Some(repo) = repo {
        find(client, repo)?
            .into_iter()
            .filter(|m| m.hf_repo_id.eq_ignore_ascii_case(repo))
            .collect()
    } else {
        let id = snapshot.filter(|id| valid_id(id)).ok_or(INVALID)?;
        client
            .get::<Catalog>(&format!("/api/models?snapshot_id={id}"))?
            .models
    };
    let (Some(model), true) = (models.pop(), models.is_empty()) else {
        return Err("No unique repository match. Try weight-index search.");
    };
    if !allowed(&model) {
        return Err("Verification only. Community retrieval is disabled.");
    }
    let p = &model.snapshots[0];
    let repo = &model.hf_repo_id;
    if !valid_id(&p.id)
        || snapshot.is_some_and(|s| s != p.id)
        || !valid_hex(&p.hf_commit_sha, 40)
        || p.mirrors.len() > 8
        || repo.split('/').count() != 2
        || !repo.split('/').all(|part| {
            part.starts_with(|c: char| c.is_ascii_alphanumeric())
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
    {
        return Err(INVALID);
    }
    Ok(model)
}
/// The folder pull creates when none is given. Share looks in the same place.
fn default_folder(model: &Model) -> PathBuf {
    PathBuf::from(format!(
        "{}-{}",
        model.hf_repo_id.replace('/', "--"),
        &model.snapshots[0].hf_commit_sha[..8]
    ))
}
/// True if the finished file is already there. A different file is never overwritten.
fn have(root: &Path, file: &ManifestFile) -> Result<bool> {
    let path = target(root, file).map_err(|_| "Unsafe output directory.")?;
    if !regular(&path).map_err(|_| INVALID)? {
        return Ok(false);
    }
    if File::open(&path)
        .and_then(|f| check(f, file))
        .unwrap_or(false)
    {
        return Ok(true);
    }
    Err("Existing file differs. Use a dedicated output folder.")
}
/// The private folder for unfinished files. The torrent engine follows links and
/// opens every listed file, so refuse any link already waiting at one of its paths.
fn staging(root: &Path, manifest: &[ManifestFile]) -> io::Result<PathBuf> {
    let staging = root.join(".weight-index-swarm");
    if let Err(e) = fs::create_dir(&staging)
        && e.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(e);
    }
    if !staging.symlink_metadata()?.is_dir() || staging.canonicalize()? != staging {
        return Err(io::Error::other("unsafe directory"));
    }
    for file in manifest {
        let path = target(&staging, file)?;
        if regular(&path)? {
            stamp(&File::open(&path)?)?;
        }
    }
    Ok(staging)
}
/// Fetch what is missing from people sharing it. Files leave the staging folder
/// only after their SHA-256 matches. Unfinished pieces stay there for next time.
fn from_people(
    model: &Model,
    root: &Path,
    manifest: &[ManifestFile],
    files: &[ManifestFile],
    network: &Network,
) -> Result<()> {
    let p = &model.snapshots[0];
    let (Some(swarm), Some(hash)) = (&p.swarm, &p.bt_v2_infohash) else {
        return Err("Nobody is known to be sharing this model yet.");
    };
    let magnet = swarm.magnet(&model.hf_repo_id, &p.hf_commit_sha, hash)?;
    let mut wanted = Vec::new();
    for file in files {
        if !have(root, file)? {
            wanted.push(file);
        }
    }
    if wanted
        .iter()
        .all(|f| swarm.optional(&model.hf_repo_id, &p.hf_commit_sha, f))
    {
        return Ok(());
    }
    let staging = staging(root, manifest).map_err(|_| "Unsafe output directory.")?;
    let got = swarm::download(magnet, &staging, manifest, &wanted, network)?;
    println!("Checking every file...");
    for file in wanted.iter().filter(|f| got.contains(&f.path)) {
        let part = staging.join(&file.path);
        if !File::open(&part)
            .and_then(|f| check(f, file))
            .unwrap_or(false)
        {
            let _ = fs::remove_file(&part);
            return Err("A file did not match its checksum, so it was thrown away. Try again.");
        }
        if !have(root, file)? {
            fs::rename(&part, root.join(&file.path)).map_err(|_| "Cannot save a file.")?;
        }
    }
    let _ = fs::remove_dir_all(&staging);
    Ok(())
}

#[derive(clap::Args)]
pub struct Share {
    /// Publisher and repository, for example Qwen/Qwen3-8B.
    repo: String,
    /// Folder that holds the model. Defaults to the one pull creates.
    #[arg(long)]
    root: Option<PathBuf>,
    #[arg(long, default_value = "https://weight-index-sandy.vercel.app")]
    registry: String,
    /// Ask your router to let people connect to you. Helps when nobody can reach you.
    #[arg(long)]
    open_port: bool,
    /// Start without asking.
    #[arg(long)]
    yes: bool,
}
pub fn share(o: Share) -> Result<()> {
    let client = Registry::connect(&o.registry, None)?;
    let model = resolve(&client, Some(&o.repo), None)?;
    let p = &model.snapshots[0];
    let (Some(swarm), Some(hash)) = (&p.swarm, &p.bt_v2_infohash) else {
        return Err("This model cannot be shared here yet.");
    };
    let files = client.manifest(&p.id)?;
    let root = o
        .root
        .unwrap_or_else(|| default_folder(&model))
        .canonicalize()
        .map_err(|_| "Model folder not found. Run pull first, or point to it with --root.")?;
    println!(
        "Sharing sends {} to other people until you stop it. They, and the public trackers that connect you, can see your IP address.",
        model.hf_repo_id
    );
    if !o.yes && !confirm("Start sharing?") {
        return Err("Not sharing. Nothing was sent.");
    }
    println!("Checking your files...");
    let metainfo = swarm::prepare(
        swarm,
        &model.hf_repo_id,
        &p.hf_commit_sha,
        hash,
        &root,
        &files,
    )?;
    let network = Network {
        open_port: o.open_port,
        ..Default::default()
    };
    let ready = |_| println!("You are sharing. Keep this window open. Press Ctrl+C to stop.");
    let sent = swarm::share(metainfo, &root, &network, ready, async {
        let _ = tokio::signal::ctrl_c().await;
    })?;
    println!("Stopped. You sent {:.1} GB.", sent as f64 / 1e9);
    Ok(())
}
pub fn run(o: Options) -> Result<()> {
    let client = Registry::connect(&o.registry, None)?;
    let model = &resolve(&client, o.repo.as_deref(), o.snapshot.as_deref())?;
    let p = &model.snapshots[0];
    let repo = &model.hf_repo_id;
    let manifest = client.manifest(&p.id)?;
    let mut files = manifest.clone();
    if let Some(name) = o.file {
        files.retain(|f| f.path == name);
        if files.len() != 1 {
            return Err("File not found in this revision.");
        }
    }
    if let Some(pattern) = o.pattern {
        if pattern.len() > 256 {
            return Err("Pattern too long.");
        }
        files.retain(|f| matches(&pattern, &f.path));
        if files.is_empty() {
            return Err("No matching files in this revision.");
        }
    }
    let out = o.out.unwrap_or_else(|| default_folder(model));
    println!(
        "Downloading {} files ({} bytes) into {}",
        files.len(),
        files.iter().map(|f| f.size_bytes).sum::<u64>(),
        out.display()
    );
    let sample = files.iter().max_by_key(|f| f.size_bytes).ok_or(INVALID)?;
    let mut ranked = Vec::new();
    let probe = agent(8);
    for base in &p.mirrors {
        let start = Instant::now();
        if let Ok(mut res) = probe
            .get(location(base, sample)?)
            .header("Range", "bytes=0-65535")
            .call()
            && matches!(res.status().as_u16(), 200 | 206)
            && io::copy(&mut res.body_mut().as_reader().take(65536), &mut io::sink()).ok()
                == Some(sample.size_bytes.min(65536))
        {
            ranked.push((start.elapsed(), base));
        }
    }
    ranked.sort();
    let origin = format!("https://huggingface.co/{repo}/resolve/{}/", p.hf_commit_sha);
    let publisher = ureq::Agent::with_parts(
        ureq::Agent::config_builder()
            .proxy(None)
            .https_only(true)
            .max_redirects(6)
            // A blocked site often never answers. Move on instead of waiting.
            .timeout_connect(Some(Duration::from_secs(20)))
            .timeout_recv_response(Some(Duration::from_secs(60)))
            .timeout_global(Some(Duration::from_secs(86400)))
            .build(),
        DefaultConnector::default(),
        PublicDns,
    );
    fs::create_dir_all(&out).map_err(|_| "Cannot create output folder.")?;
    let root = out.canonicalize().map_err(|_| INVALID)?;
    let download = agent(86400);
    let mut asked = o.torrent;
    if o.torrent {
        from_people(model, &root, &manifest, &files, &Network::default())?;
    }
    let mut left_out = 0;
    for file in &files {
        if have(&root, file)? {
            continue;
        }
        let path = target(&root, file).map_err(|_| "Unsafe output directory.")?;
        if ranked
            .iter()
            .any(|(_, base)| transfer(&download, base, file, &path).is_ok())
        {
            continue;
        }
        if o.magnet
            && let Some(hash) = &p.bt_v2_infohash
            && valid_hex(hash, 64)
            && let Some(uri) = match (&p.swarm, &p.magnet_uri) {
                (Some(swarm), _) => Some(swarm.magnet(repo, &p.hf_commit_sha, hash)?),
                (None, Some(uri)) if *uri == format!("magnet:?xt=urn:btmh:1220{hash}") => {
                    Some(uri.as_str())
                }
                _ => None,
            }
        {
            println!(
                "Open in an external client. Peers see your IP. Rerun pull to check the files.\n{uri}"
            );
            return Ok(());
        }
        if transfer(&publisher, &origin, file, &path).is_ok() {
            continue;
        }
        if !asked && p.swarm.is_some() {
            if !io::stdin().is_terminal() {
                return Err(
                    "Hugging Face did not deliver. Add --torrent to download from people sharing this model. They can see your IP address.",
                );
            }
            println!("Hugging Face did not deliver. Other people are sharing this model.");
            asked = confirm("Download from them? They can see your IP address.");
            if asked {
                from_people(model, &root, &manifest, &files, &Network::default())?;
                if have(&root, file)? {
                    continue;
                }
            }
        }
        if asked
            && let Some(swarm) = &p.swarm
            && swarm.optional(repo, &p.hf_commit_sha, file)
        {
            left_out += 1;
            continue;
        }
        return Err("Download incomplete or hash mismatch. Retry to resume.");
    }
    if left_out > 0 {
        println!(
            "{} is not shared and was skipped. The model works without it.",
            weight_index::torrent::LEFT_OUT
        );
    }
    println!(
        "Verified {} files against the pinned SHA-256 manifest.",
        files.len() - left_out
    );
    if p.swarm.is_some() && files.len() == manifest.len() {
        println!(
            "Help keep it available: weight-index share {repo} --registry {}",
            o.registry
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn quant_globs() {
        assert!(matches("*Q4_K_M*", "dir/model-q4_k_m-00001-of-00002.gguf"));
        assert!(!matches("*Q4_K_M*", "model-Q8_0.gguf"));
        assert!(!matches("model", "models"));
        assert!(matches("a?c", "abc"));
    }
    #[test]
    fn staging_refuses_links_planted_at_any_listed_path() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let victim = root.join("victim");
        fs::write(&victim, b"keep me").unwrap();
        let files: Vec<_> = ["part/weights", "config"]
            .into_iter()
            .map(|path| ManifestFile {
                file_id: "abc".into(),
                path: path.into(),
                size_bytes: 7,
                sha256: None,
            })
            .collect();
        let folder = staging(&root, &files).unwrap();
        // An unfinished file from an earlier run is fine.
        fs::write(folder.join("config"), b"half").unwrap();
        assert!(staging(&root, &files).is_ok());
        let planted = folder.join("part").join("weights");
        fs::hard_link(&victim, &planted).unwrap();
        assert!(staging(&root, &files).is_err());
        fs::remove_file(&planted).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(&victim, &planted).unwrap();
            assert!(staging(&root, &files).is_err());
            fs::remove_file(&planted).unwrap();
            fs::remove_dir(folder.join("part")).unwrap();
            symlink(&root, folder.join("part")).unwrap();
            assert!(staging(&root, &files).is_err());
            fs::remove_file(folder.join("part")).unwrap();
            fs::remove_dir_all(&folder).unwrap();
            symlink(&root, &folder).unwrap();
            assert!(staging(&root, &files).is_err());
        }
        assert_eq!(fs::read(&victim).unwrap(), b"keep me");
    }
    #[test]
    fn resume_requires_correct_range_and_pinned_hash() {
        let entry = ManifestFile {
            file_id: "abc".into(),
            path: "folder/name".into(),
            size_bytes: 6,
            sha256: Some(hex::encode(Sha256::digest(b"abcdef"))),
        };
        for base in [
            "http://example.com/",
            "https://127.0.0.1/",
            "https://user@mirror.org/",
            "https://mirror.org/?q=/",
        ] {
            assert!(location(base, &entry).is_err());
        }
        let dir = tempfile::tempdir().unwrap();
        let path = target(&dir.path().canonicalize().unwrap(), &entry).unwrap();
        let part = path.with_file_name(".weight-index-abc.part");
        for (offset, body, ok) in [(2, "def", false), (3, "bad", false), (3, "def", true)] {
            fs::write(&part, b"abc").unwrap();
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/file", listener.local_addr().unwrap());
            let server = std::thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                let mut input = Vec::new();
                while !input.ends_with(b"\r\n\r\n") {
                    let mut b = [0];
                    socket.read_exact(&mut b).unwrap();
                    input.push(b[0]);
                }
                assert!(
                    String::from_utf8(input)
                        .unwrap()
                        .to_lowercase()
                        .contains("range: bytes=3-")
                );
                write!(socket,"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {offset}-5/6\r\nContent-Length: 3\r\nConnection: close\r\n\r\n{body}").unwrap();
            });
            let client = ureq::Agent::config_builder()
                .proxy(None)
                .build()
                .new_agent();
            assert_eq!(receive(&client, &url, &entry, &path).is_ok(), ok);
            server.join().unwrap();
            assert_eq!(path.exists(), ok);
        }
        assert_eq!(fs::read(path).unwrap(), b"abcdef");
    }
}
