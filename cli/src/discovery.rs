use crate::client::{INVALID, Result};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
    time::Duration,
};
use subtle::ConstantTimeEq;

#[derive(clap::Args)]
pub struct Scan {
    /// Scan only these local library roots.
    roots: Vec<PathBuf>,
    #[arg(long, default_value = "https://weight-index-sandy.vercel.app")]
    registry: String,
}

#[derive(Deserialize)]
struct Entry {
    hf_repo_id: String,
    files: Vec<Weight>,
}
#[derive(Deserialize)]
struct Weight {
    path: String,
    size_bytes: String,
    sha256: Option<String>,
}
type Index = HashMap<u64, HashMap<String, Vec<String>>>;

fn index(data: &str) -> Result<Index> {
    let mut map = Index::new();
    for line in data.lines() {
        let entry: Entry = serde_json::from_str(line).map_err(|_| INVALID)?;
        for f in entry.files {
            let Some(hash) = f.sha256 else { continue };
            if ![
                ".gguf",
                ".safetensors",
                ".bin",
                ".pt",
                ".pth",
                ".onnx",
                ".ckpt",
            ]
            .iter()
            .any(|ext| f.path.to_ascii_lowercase().ends_with(ext))
            {
                continue;
            }
            let size = f.size_bytes.parse().map_err(|_| INVALID)?;
            if size > 0 && weight_index::catalog::valid_hex(&hash, 64) {
                map.entry(size)
                    .or_default()
                    .entry(hash)
                    .or_default()
                    .push(format!("{} / {}", entry.hf_repo_id, f.path));
            }
        }
    }
    Ok(map)
}
fn inspect(path: &Path, map: &Index, size: u64) -> io::Result<Option<Vec<String>>> {
    let Some(candidates) = map.get(&size) else {
        return Ok(None);
    };
    let mut file = fs::File::open(path)?;
    let mut hash = Sha256::new();
    if io::copy(&mut file, &mut hash)? != size {
        return Err(io::Error::other("File changed"));
    }
    let digest = hex::encode(hash.finalize());
    Ok(candidates
        .iter()
        .find(|(k, _)| bool::from(k.as_bytes().ct_eq(digest.as_bytes())))
        .map(|(_, v)| v.clone()))
}
pub fn scan(o: Scan) -> Result<()> {
    crate::client::Registry::connect(&o.registry, None)?;
    let mut response = ureq::Agent::config_builder()
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(90)))
        .build()
        .new_agent()
        .get(format!("{}/catalog.jsonl", o.registry))
        .call()
        .map_err(|_| "Cannot load catalog.")?;
    if response.status().as_u16() != 200 {
        return Err(INVALID);
    }
    let map = index(
        &response
            .body_mut()
            .with_config()
            .limit(128 << 20)
            .read_to_string()
            .map_err(|_| INVALID)?,
    )?;
    let mut roots = o.roots;
    if roots.is_empty() {
        let home = std::env::home_dir().ok_or("Specify a library path.")?;
        for name in [
            ".cache/huggingface/hub",
            ".lmstudio/models",
            ".cache/lm-studio/models",
            ".ollama/models",
        ] {
            roots.push(home.join(name))
        }
        for key in [
            "HF_HUB_CACHE",
            "HUGGINGFACE_HUB_CACHE",
            "OLLAMA_MODELS",
            "LM_STUDIO_MODELS",
        ] {
            if let Some(p) = std::env::var_os(key).filter(|s| !s.is_empty()) {
                roots.push(p.into())
            }
        }
        if let Some(p) = std::env::var_os("HF_HOME") {
            roots.push(PathBuf::from(p).join("hub"))
        }
        #[cfg(target_os = "linux")]
        roots.push("/usr/share/ollama/.ollama/models".into());
    }
    let mut seen = HashSet::new();
    let (mut matched, mut checked, mut failures) = (0, 0, 0);
    for root in roots {
        let Ok(root) = root.canonicalize() else {
            continue;
        };
        let mut stack = vec![root.clone()];
        while let Some(p) = stack.pop() {
            let Ok(real) = p.canonicalize() else {
                failures += 1;
                continue;
            };
            if !real.starts_with(&root) || !seen.insert(real.clone()) {
                continue;
            }
            let Ok(meta) = real.metadata() else {
                failures += 1;
                continue;
            };
            if meta.is_dir() {
                let Ok(dir) = real.read_dir() else {
                    failures += 1;
                    continue;
                };
                stack.extend(dir.flatten().map(|e| e.path()));
            } else if meta.is_file() && map.contains_key(&meta.len()) {
                checked += 1;
                match inspect(&real, &map, meta.len()) {
                    Ok(Some(names)) => {
                        matched += 1;
                        println!("{:?} matches {:?}", real, names);
                    }
                    Ok(None) => println!("No matching hash for {real:?}"),
                    Err(_) => failures += 1,
                }
            }
        }
    }
    println!(
        "{matched} matching files, {checked} size candidates, {failures} unreadable. Local checks only. No proof submitted."
    );
    if failures > 0 {
        return Err("Some files could not be checked.");
    }
    Ok(())
}

fn version(s: &str) -> Option<[u32; 3]> {
    let parts = s
        .split('.')
        .map(str::parse)
        .collect::<std::result::Result<Vec<u32>, _>>()
        .ok()?;
    parts.try_into().ok()
}
fn checksum<'a>(s: &'a str, name: &str) -> Result<&'a str> {
    let mut candidates = s
        .lines()
        .filter_map(|l| l.split_once("  "))
        .filter(|(_, n)| *n == name);
    let (hash, _) = candidates.next().ok_or(INVALID)?;
    if candidates.next().is_some() || !weight_index::catalog::valid_hex(hash, 64) {
        return Err(INVALID);
    }
    Ok(hash)
}
pub fn update(check: bool) -> Result<()> {
    let client = ureq::Agent::config_builder()
        .https_only(true)
        .max_redirects(5)
        .timeout_global(Some(Duration::from_secs(120)))
        .build()
        .new_agent();
    let read = |url: &str| {
        client
            .get(url)
            .header("User-Agent", "weight-index")
            .call()
            .map_err(|_| "GitHub release unavailable.")
    };
    let data = read("https://api.github.com/repos/LaytonGott/weight-index/releases/latest")?
        .body_mut()
        .with_config()
        .limit(1 << 20)
        .read_to_vec()
        .map_err(|_| INVALID)?;
    #[derive(Deserialize)]
    struct Release {
        tag_name: String,
        draft: bool,
        prerelease: bool,
    }
    let r: Release = serde_json::from_slice(&data).map_err(|_| INVALID)?;
    let tag = r.tag_name.strip_prefix('v').ok_or(INVALID)?;
    if r.draft || r.prerelease || !tag.bytes().all(|c| c.is_ascii_digit() || c == b'.') {
        return Err(INVALID);
    }
    let installed = env!("CARGO_PKG_VERSION");
    println!("Installed {installed}, latest {tag}");
    if version(tag).ok_or(INVALID)? <= version(installed).ok_or(INVALID)? || check {
        return Ok(());
    }
    let asset = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => "windows-x86_64.exe",
        ("macos", "aarch64") => "macos-arm64",
        ("macos", "x86_64") => "macos-x86_64",
        ("linux", "aarch64") => "linux-aarch64",
        ("linux", "x86_64") => "linux-x86_64",
        _ => return Err("No published binary for this platform."),
    };
    let base = format!("https://github.com/LaytonGott/weight-index/releases/download/v{tag}");
    let name = format!("weight-index-{asset}");
    let sums = read(&format!("{base}/SHA256SUMS.txt"))?
        .body_mut()
        .with_config()
        .limit(16384)
        .read_to_string()
        .map_err(|_| INVALID)?;
    let expected = checksum(&sums, &name)?;
    let bytes = read(&format!("{base}/{name}"))?
        .body_mut()
        .with_config()
        .limit(128 << 20)
        .read_to_vec()
        .map_err(|_| INVALID)?;
    if !bool::from(
        expected
            .as_bytes()
            .ct_eq(hex::encode(Sha256::digest(&bytes)).as_bytes()),
    ) {
        return Err("Release checksum mismatch.");
    }
    install(&bytes).map_err(|_| "Cannot replace binary. Check install directory permissions.")?;
    println!("Installed {tag}.");
    Ok(())
}
fn install(bytes: &[u8]) -> io::Result<()> {
    use io::Write;
    let exe = std::env::current_exe()?;
    let parent = exe.parent().ok_or(io::Error::other("Missing parent"))?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tmp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o755))?;
    }
    #[cfg(windows)]
    {
        let old = tempfile::tempdir_in(parent)?;
        let backup = old.path().join("previous.exe");
        fs::rename(&exe, &backup)?;
        if let Err(e) = tmp.persist_noclobber(&exe) {
            fs::rename(backup, &exe)?;
            return Err(e.error);
        }
    }
    #[cfg(not(windows))]
    tmp.persist(exe)?;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn release_checks() {
        assert!(version("0.10.1") > version("0.2.1"));
        assert_eq!(version("1.2.3.4"), None);
        let line = format!("{}  test", "a".repeat(64));
        assert!(checksum(&line, "test").is_ok());
        assert!(checksum(&format!("{line}\n{line}"), "test").is_err());
    }
    #[test]
    fn local_hash_checks() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("blob");
        let map=index(&serde_json::json!({"hf_repo_id":"lab/model","files":[{"path":"q.gguf","size_bytes":"3","sha256":hex::encode(Sha256::digest(b"abc"))}]}).to_string()).unwrap();
        fs::write(&p, b"abc").unwrap();
        assert!(inspect(&p, &map, 3).unwrap().is_some());
        fs::write(&p, b"abd").unwrap();
        assert!(inspect(&p, &map, 3).unwrap().is_none());
    }
}
