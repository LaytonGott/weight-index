//! The manifest is metadata. A caller must confine paths before opening files.
use serde::{Deserialize, Deserializer, de::Error};

pub const MANIFEST_PATH: &str = "/api/manifest";

#[derive(Deserialize)]
#[serde(try_from = "Page")]
pub struct Manifest {
    pub snapshot_id: String,
    pub hf_repo_id: String,
    pub hf_commit_sha: String,
    pub files: Vec<ManifestFile>,
    pub next_cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    snapshot_id: String,
    hf_repo_id: String,
    hf_commit_sha: String,
    files: Vec<ManifestFile>,
    next_cursor: Option<String>,
}

pub fn valid_hex(raw: &str, len: usize) -> bool {
    raw.len() == len
        && raw
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn valid_id(raw: &str) -> bool {
    raw.len() == 36
        && raw.as_bytes()[14] == b'4'
        && matches!(raw.as_bytes()[19], b'8' | b'9' | b'a' | b'b')
        && raw.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_digit() || (b'a'..=b'f').contains(&b)
            }
        })
}

impl TryFrom<Page> for Manifest {
    type Error = &'static str;
    fn try_from(p: Page) -> Result<Self, Self::Error> {
        let mut paths = std::collections::HashSet::new();
        if !valid_id(&p.snapshot_id)
            || !valid_hex(&p.hf_commit_sha, 40)
            || p.files.len() > 100
            || p.files.iter().any(|f| !paths.insert(&f.path))
            || p.files.windows(2).any(|w| w[0].file_id >= w[1].file_id)
            || p.next_cursor
                .as_ref()
                .is_some_and(|id| Some(id) != p.files.last().map(|f| &f.file_id))
        {
            return Err("invalid manifest page");
        }
        Ok(Self {
            snapshot_id: p.snapshot_id,
            hf_repo_id: p.hf_repo_id,
            hf_commit_sha: p.hf_commit_sha,
            files: p.files,
            next_cursor: p.next_cursor,
        })
    }
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ManifestFile {
    #[serde(deserialize_with = "file_id")]
    pub file_id: String,
    pub path: String,
    #[serde(deserialize_with = "size")]
    pub size_bytes: u64,
    #[serde(deserialize_with = "checksum")]
    pub sha256: Option<String>,
}

fn file_id<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let raw = String::deserialize(d)?;
    if !valid_id(&raw) {
        return Err(D::Error::custom("invalid file id"));
    }
    Ok(raw)
}

fn checksum<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    let raw = Option::<String>::deserialize(d)?;
    if raw.as_ref().is_some_and(|s| !valid_hex(s, 64)) {
        return Err(D::Error::custom("invalid checksum"));
    }
    Ok(raw)
}

fn size<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let raw = String::deserialize(d)?;
    let bytes = raw.parse::<u64>().map_err(D::Error::custom)?;
    if raw != bytes.to_string() || bytes > 9_007_199_254_740_991 {
        return Err(D::Error::custom("unsupported file size"));
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validates_identifiers_and_paging() {
        let fixture = include_str!("../../fixtures/manifest-page.json");
        let page: Manifest = serde_json::from_str(fixture).unwrap();
        assert_eq!(page.next_cursor.unwrap(), page.files[0].file_id);
        assert!(page.files[0].sha256.is_none());
        let raw: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/manifest.json")).unwrap();
        for (pointer, bad) in [
            ("/snapshot_id", json!("invalid")),
            ("/hf_commit_sha", json!("a".repeat(39))),
            ("/next_cursor", json!("?limit=999")),
            ("/files/0/sha256", json!("F".repeat(64))),
            ("/files/1/file_id", json!("../../key")),
            ("/files/1/file_id", raw["files"][0]["file_id"].clone()),
            ("/files/1/path", json!("a")),
        ] {
            let mut changed = raw.clone();
            *changed.pointer_mut(pointer).unwrap() = bad;
            assert!(serde_json::from_value::<Manifest>(changed).is_err());
        }
    }

    #[test]
    fn reads_exact_manifest_sizes_and_rejects_injected_fields() {
        let fixture = include_str!("../../fixtures/manifest.json");
        let page: Manifest = serde_json::from_str(fixture).unwrap();
        assert_eq!(page.files.len(), 3);
        assert_eq!(page.files[1].size_bytes, 2);
        let mut raw: serde_json::Value = serde_json::from_str(fixture).unwrap();
        for size in [
            json!(2),
            json!("01"),
            json!("-1"),
            json!("9007199254740992"),
        ] {
            raw["files"][1]["size_bytes"] = size;
            assert!(serde_json::from_value::<Manifest>(raw.clone()).is_err());
        }
        raw["files"][1]["size_bytes"] = json!("2");
        raw["files"][1]["url"] = json!("untrusted");
        assert!(serde_json::from_value::<Manifest>(raw).is_err());
    }
}
