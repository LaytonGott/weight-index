//! Builds the info dictionary of a hybrid torrent from local files alone, so
//! anyone who still holds a model can bring its swarm back.
//! `packages/db/scripts/torrent.ts` must stay byte-for-byte identical. Both read
//! `fixtures/hybrid.json` and `fixtures/openface.json`.
use crate::catalog::ManifestFile;
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    io::{self, Read},
};
use subtle::ConstantTimeEq;

const BLOCK: usize = 16 * 1024;
pub const MIN_PIECE: u64 = 1 << 20;
pub const MAX_PIECE: u64 = 1 << 26;

/// Git settings only. Torrents with a plain name leave this one file out.
pub const LEFT_OUT: &str = ".gitattributes";

/// The two conventions people already share. The name shows which one a torrent follows.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Layout<'a> {
    Plain,
    /// OpenFace 1.0: every file, the commit in the name, padding only between files.
    OpenFace(&'a str),
}

impl Layout<'_> {
    pub fn name(self, repo: &str) -> String {
        match self {
            Layout::Plain => repo.replace('/', "__"),
            Layout::OpenFace(commit) => format!(
                "{}@{}",
                repo.replace('/', "--"),
                commit.get(..12).unwrap_or(commit)
            ),
        }
    }
}

type Hash = [u8; 32];

fn pair(a: &Hash, b: &Hash) -> Hash {
    Sha256::new()
        .chain_update(a)
        .chain_update(b)
        .finalize()
        .into()
}

/// Binary carry, keeping at most one hash per level.
#[derive(Default)]
struct Tree {
    levels: Vec<Option<Hash>>,
    count: usize,
}
impl Tree {
    fn push(&mut self, mut hash: Hash) {
        for level in &mut self.levels {
            match level.take() {
                Some(left) => hash = pair(&left, &hash),
                None => {
                    *level = Some(hash);
                    self.count += 1;
                    return;
                }
            }
        }
        self.levels.push(Some(hash));
        self.count += 1;
    }
    fn finish(mut self, padding: Hash, width: usize) -> Hash {
        while self.count < width {
            self.push(padding);
        }
        self.levels.pop().flatten().unwrap_or(padding)
    }
}

enum Node<'a> {
    Dir(BTreeMap<&'a [u8], Node<'a>>),
    File(&'a ManifestFile),
}

fn text(out: &mut Vec<u8>, value: &[u8]) {
    out.extend(format!("{}:", value.len()).bytes());
    out.extend(value);
}

struct Builder<'f, F> {
    piece: u64,
    open: F,
    tree: Vec<u8>,
    list: Vec<u8>,
    pieces: Vec<u8>,
    count: usize,
    openface: bool,
    last: Option<&'f str>,
}

impl<R: Read, F: FnMut(&ManifestFile) -> io::Result<R>> Builder<'_, F> {
    fn walk<'a>(
        &mut self,
        dir: &BTreeMap<&'a [u8], Node<'a>>,
        path: &mut Vec<&'a [u8]>,
    ) -> io::Result<()> {
        self.tree.push(b'd');
        for (name, node) in dir {
            text(&mut self.tree, name);
            path.push(name);
            match node {
                Node::Dir(children) => self.walk(children, path)?,
                Node::File(file) => self.file(file, path)?,
            }
            path.pop();
        }
        self.tree.push(b'e');
        Ok(())
    }

    fn file(&mut self, file: &ManifestFile, path: &[&[u8]]) -> io::Result<()> {
        let size = file.size_bytes;
        // OpenFace adds no zeros after the last file with any content.
        let end = self.openface && self.last == Some(file.path.as_str());
        let root = self.hash(file, end)?;
        self.tree.extend(b"d0:d6:length");
        self.tree.extend(format!("i{size}e").bytes());
        if let Some(root) = root {
            text(&mut self.tree, b"pieces root");
            text(&mut self.tree, &root);
        }
        self.tree.extend(b"ee");
        self.list
            .extend(format!("d6:lengthi{size}e4:pathl").bytes());
        for part in path {
            text(&mut self.list, part);
        }
        self.list.extend(b"ee");
        self.count += 1;
        let pad = size.next_multiple_of(self.piece) - size;
        if pad > 0 && !end {
            self.list
                .extend(format!("d4:attr1:p6:lengthi{pad}e4:pathl4:.pad").bytes());
            let name = match self.openface {
                true => pad.to_string(),
                false => format!("{}-{pad}", self.count),
            };
            text(&mut self.list, name.as_bytes());
            self.list.extend(b"ee");
        }
        Ok(())
    }

    /// One pass over the file: its trusted SHA-256, its v1 pieces and its v2 root.
    fn hash(&mut self, file: &ManifestFile, end: bool) -> io::Result<Option<Hash>> {
        let width = (self.piece / BLOCK as u64) as usize;
        let mut input = (self.open)(file)?.take(file.size_bytes + 1);
        let mut whole = Sha256::new();
        let (mut leaves, mut roots, mut v1) = (Tree::default(), Tree::default(), Sha1::new());
        let mut block = vec![0; BLOCK];
        let mut total = 0;
        loop {
            let mut n = 0;
            while n < BLOCK {
                match input.read(&mut block[n..])? {
                    0 => break,
                    read => n += read,
                }
            }
            if n > 0 {
                whole.update(&block[..n]);
                v1.update(&block[..n]);
                leaves.push(Sha256::digest(&block[..n]).into());
                total += n as u64;
            }
            if leaves.count == width {
                roots.push(std::mem::take(&mut leaves).finish([0; 32], width));
                self.pieces.extend(v1.finalize_reset());
            }
            if n < BLOCK {
                break;
            }
        }
        let trusted = file.sha256.as_deref().unwrap_or("");
        if total != file.size_bytes
            || !bool::from(
                hex::encode(whole.finalize())
                    .as_bytes()
                    .ct_eq(trusted.as_bytes()),
            )
        {
            return Err(io::Error::other("file does not match its checksum"));
        }
        if leaves.count > 0 {
            let zeros = vec![0; BLOCK];
            let mut left = match end {
                true => 0,
                false => self.piece - total % self.piece,
            };
            while left > 0 {
                let n = left.min(BLOCK as u64);
                v1.update(&zeros[..n as usize]);
                left -= n;
            }
            self.pieces.extend(v1.finalize());
            if roots.count == 0 {
                let width = leaves.count.next_power_of_two();
                return Ok(Some(leaves.finish([0; 32], width)));
            }
            roots.push(leaves.finish([0; 32], width));
        }
        if roots.count == 0 {
            return Ok(None);
        }
        let empty = Tree::default().finish([0; 32], width);
        let width = roots.count.next_power_of_two();
        Ok(Some(roots.finish(empty, width)))
    }
}

/// The bencoded info dictionary. Fails if any file differs from its trusted SHA-256.
pub fn info<R: Read>(
    repo: &str,
    layout: Layout,
    piece: u64,
    files: &[ManifestFile],
    open: impl FnMut(&ManifestFile) -> io::Result<R>,
) -> io::Result<Vec<u8>> {
    let bad = || io::Error::other("unsupported file list");
    if !(MIN_PIECE..=MAX_PIECE).contains(&piece) || !piece.is_power_of_two() {
        return Err(bad());
    }
    let mut root = BTreeMap::new();
    let openface = layout != Layout::Plain;
    for file in files.iter().filter(|f| openface || f.path != LEFT_OUT) {
        let mut parts: Vec<_> = file.path.split('/').map(str::as_bytes).collect();
        let name = parts.pop().ok_or_else(bad)?;
        let mut dir = &mut root;
        for part in parts {
            match dir
                .entry(part)
                .or_insert_with(|| Node::Dir(BTreeMap::new()))
            {
                Node::Dir(next) => dir = next,
                Node::File(_) => return Err(bad()),
            }
        }
        if dir.insert(name, Node::File(file)).is_some() {
            return Err(bad());
        }
    }
    let mut b = Builder {
        piece,
        open,
        tree: Vec::new(),
        list: Vec::new(),
        pieces: Vec::new(),
        count: 0,
        openface,
        last: files
            .iter()
            .filter(|f| f.size_bytes > 0)
            .map(|f| f.path.as_str())
            .max_by(|a, b| a.split('/').cmp(b.split('/'))),
    };
    b.walk(&root, &mut Vec::new())?;
    let mut out = b"d9:file tree".to_vec();
    out.append(&mut b.tree);
    out.extend(b"5:filesl");
    out.append(&mut b.list);
    out.extend(b"e12:meta versioni2e4:name");
    text(&mut out, layout.name(repo).as_bytes());
    out.extend(format!("12:piece lengthi{piece}e6:pieces").bytes());
    text(&mut out, &b.pieces);
    out.push(b'e');
    Ok(out)
}

/// The v1 and v2 hashes of an info dictionary, in lowercase hex.
pub fn hashes(info: &[u8]) -> (String, String) {
    (
        hex::encode(Sha1::digest(info)),
        hex::encode(Sha256::digest(info)),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Vector {
        repo: String,
        commit: Option<String>,
        piece_length: u64,
        files: Vec<Entry>,
        info_length: usize,
        bt_v1_infohash: String,
        bt_v2_infohash: String,
    }
    #[derive(Deserialize)]
    struct Entry {
        path: String,
        size: u64,
        sha256: String,
    }

    #[test]
    fn rebuilds_both_shared_layouts_and_refuses_changed_files() {
        rebuilds(include_str!("../../fixtures/hybrid.json"));
        rebuilds(include_str!("../../fixtures/openface.json"));
    }

    fn rebuilds(vector: &str) {
        let v: Vector = serde_json::from_str(vector).unwrap();
        let layout = v.commit.as_deref().map_or(Layout::Plain, Layout::OpenFace);
        let mut files: Vec<_> = v
            .files
            .iter()
            .enumerate()
            .map(|(i, f)| ManifestFile {
                file_id: i.to_string(),
                path: f.path.clone(),
                size_bytes: f.size,
                sha256: Some(f.sha256.clone()),
            })
            .collect();
        let read = |f: &ManifestFile| {
            let seed: u64 = f.file_id.parse().unwrap();
            let data: Vec<u8> = (0..f.size_bytes)
                .map(|i| ((i + seed) % 251) as u8)
                .collect();
            Ok(io::Cursor::new(data))
        };
        let out = info(&v.repo, layout, v.piece_length, &files, read).unwrap();
        assert_eq!(out.len(), v.info_length);
        assert_eq!(hashes(&out), (v.bt_v1_infohash, v.bt_v2_infohash));
        for piece in [0, 1 << 19, (1 << 20) + 1, 1 << 27] {
            assert!(info(&v.repo, layout, piece, &files, read).is_err());
        }
        files[0].sha256 = files[1].sha256.clone();
        assert!(info(&v.repo, layout, v.piece_length, &files, read).is_err());
        files[0].sha256 = None;
        assert!(info(&v.repo, layout, v.piece_length, &files, read).is_err());
    }
}
