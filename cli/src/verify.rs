use crate::client::{INVALID, Registry, Result, decode};
use crate::local::{Root, Stamp, safe_path, stamp};
use clap::Args;
use ed25519_dalek::SigningKey;
use serde::Deserialize;
use std::{
    collections::HashSet,
    path::PathBuf,
    thread::sleep,
    time::{Duration, SystemTime},
};
use time::OffsetDateTime;
use weight_index::{
    catalog::{MANIFEST_PATH, Manifest, ManifestFile, valid_id},
    challenge::{Challenge, REQUEST_PATH, Request, VERIFY_PATH, Verdict},
};

const LOCAL: &str = "Unsafe, missing, changed or corrupt local file. No answer sent for this file.";
const UNANSWERED: &str = "No answer sent. This issued challenge counts as a failure on expiry.";

#[derive(Args)]
pub struct Options {
    /// HTTPS origin or HTTP loopback development server.
    #[arg(long)]
    registry: String,
    /// Current sealed snapshot UUID from the catalog.
    #[arg(long)]
    snapshot: String,
    /// Dedicated local snapshot directory. Never use your home directory.
    #[arg(long)]
    root: PathBuf,
    /// Total full verification cycles, including the first.
    #[arg(long,default_value_t=1,value_parser=clap::value_parser!(u8).range(1..=12))]
    cycles: u8,
    /// Hours between cycle starts (default 21 days).
    #[arg(long,default_value_t=504,value_parser=clap::value_parser!(u64).range(192..=624))]
    interval_hours: u64,
}

impl Registry<'_> {
    pub(crate) fn manifest(&self, id: &str) -> Result<Vec<ManifestFile>> {
        #[derive(Deserialize)]
        struct Catalog {
            models: Vec<Model>,
        }
        #[derive(Deserialize)]
        struct Model {
            hf_repo_id: String,
            snapshots: [Pin; 1],
        }
        #[derive(Deserialize)]
        struct Pin {
            id: String,
            hf_commit_sha: String,
            file_count: usize,
            total_bytes: String,
        }
        let catalog: Catalog = self.get(&format!("/api/models?snapshot_id={id}"))?;
        let [
            Model {
                hf_repo_id,
                snapshots: [pin],
            },
        ] = catalog.models.as_slice()
        else {
            return Err(if catalog.models.is_empty() {
                "Snapshot is no longer current. Choose the current UUID."
            } else {
                INVALID
            });
        };
        if pin.id != id || !(1..=10000).contains(&pin.file_count) {
            return Err(INVALID);
        }
        let mut files = Vec::with_capacity(pin.file_count);
        let mut paths = HashSet::new();
        let mut cursor = String::new();
        let mut total = 0u128;
        for _ in 0..100 {
            let mut path = format!("{MANIFEST_PATH}?snapshot_id={id}&limit=100");
            if !cursor.is_empty() {
                path.push_str("&cursor=");
                path.push_str(&cursor);
            }
            let page: Manifest = self.get(&path)?;
            if page.snapshot_id != id
                || page.hf_repo_id != *hf_repo_id
                || page.hf_commit_sha != pin.hf_commit_sha
                || page.files.is_empty()
                || page.files[0].file_id <= cursor
                || files.len() + page.files.len() > pin.file_count
            {
                return Err(INVALID);
            }
            for f in page.files {
                if !safe_path(&f.path) || !paths.insert(f.path.to_lowercase()) {
                    return Err("Unsafe or duplicate manifest path.");
                }
                if f.sha256.is_none() {
                    return Err("Snapshot is missing a trusted SHA-256 checksum.");
                }
                total += u128::from(f.size_bytes);
                files.push(f);
            }
            match page.next_cursor {
                Some(next) => cursor = next,
                None if total > 0
                    && total.to_string() == pin.total_bytes
                    && files.len() == pin.file_count =>
                {
                    return Ok(files);
                }
                None => return Err(INVALID),
            }
        }
        Err(INVALID)
    }

    fn prove(&self, root: &Root, entry: &ManifestFile, expected: Stamp) -> Result<bool> {
        let (mut file, before) = root.checked(entry).map_err(|_| LOCAL)?;
        if before != expected {
            return Err(LOCAL);
        }
        let mut response = self.post(
            REQUEST_PATH,
            &Request {
                file_id: &entry.file_id,
            },
        )?;
        if response.status().as_u16() == 429 {
            #[derive(Deserialize)]
            struct Problem {
                error: String,
            }
            let raw = response
                .body_mut()
                .with_config()
                .limit(4096)
                .read_to_vec()
                .map_err(|_| INVALID)?;
            if serde_json::from_slice::<Problem>(&raw)
                .map_err(|_| INVALID)?
                .error
                == "recent_pass"
            {
                return Ok(false);
            }
            return Err("Request limit reached. Retry later.");
        }
        let c: Challenge = decode(response, 4096)?;
        if !c.timely(OffsetDateTime::now_utc()) {
            return Err(UNANSWERED);
        }
        let answer = c
            .answer(&entry.file_id, entry.size_bytes, &mut file)
            .map_err(|_| UNANSWERED)?;
        if stamp(&file).map_err(|_| UNANSWERED)? != expected
            || root.checked(entry).map_err(|_| UNANSWERED)?.1 != expected
        {
            return Err(UNANSWERED);
        }
        let verdict: Verdict = decode(self.post(VERIFY_PATH, &answer)?, 4096)?;
        if verdict.challenge_id != c.challenge_id
            || verdict.result != "passed"
            || !verdict.backup_verified
            || verdict.reason.is_some()
        {
            return Err("Proof was not accepted.");
        }
        Ok(true)
    }
}

fn cycle_starts(
    count: u8,
    interval: Duration,
    mut work: impl FnMut(u8) -> Result<()>,
) -> Result<()> {
    for cycle in 1..=count {
        let deadline = SystemTime::now() + interval;
        work(cycle)?;
        if cycle < count {
            while let Ok(left) = deadline.duration_since(SystemTime::now()) {
                sleep(left.min(Duration::from_secs(60)));
            }
        }
    }
    Ok(())
}

pub fn run(options: Options, key: &SigningKey) -> Result<()> {
    if !valid_id(&options.snapshot) {
        return Err("Check registry origin and snapshot UUID.");
    }
    let client = Registry::new(&options.registry, key)?;
    let root = Root::new(&options.root).map_err(|_| "Cannot open snapshot directory.")?;
    cycle_starts(
        options.cycles,
        Duration::from_secs(options.interval_hours * 3600),
        |cycle| {
            let files = client.manifest(&options.snapshot)?;
            let mut identities = HashSet::new();
            let mut checked = Vec::new();
            for entry in &files {
                let state = root.inspect(entry).map_err(|_| LOCAL)?;
                if !identities.insert(state.identity) {
                    return Err(LOCAL);
                }
                if entry.size_bytes > 0 {
                    checked.push((entry, state));
                }
            }
            println!(
                "Checked {} local files. Starting proof cycle {cycle}.",
                files.len()
            );
            let mut accepted = 0;
            for (i, (file, state)) in checked.iter().enumerate() {
                // Two signed writes per file. Leave headroom in the rolling quota.
                if i > 0 && i % 50 == 0 {
                    sleep(Duration::from_secs(61));
                }
                accepted += usize::from(client.prove(&root, file, *state)?);
            }
            println!(
                "{accepted} range proofs accepted. {} recent passes retained.",
                checked.len() - accepted
            );
            Ok(())
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn runs_bounded_cycles_and_stops_on_failure() {
        let mut seen = Vec::new();
        let start = std::time::Instant::now();
        cycle_starts(2, Duration::from_millis(25), |n| {
            seen.push(n);
            Ok(())
        })
        .unwrap();
        assert_eq!(seen, [1, 2]);
        assert!(start.elapsed() >= Duration::from_millis(24));
        let mut calls = 0;
        assert!(
            cycle_starts(3, Duration::ZERO, |_| {
                calls += 1;
                Err(INVALID)
            })
            .is_err()
        );
        assert_eq!(calls, 1);
    }
}
