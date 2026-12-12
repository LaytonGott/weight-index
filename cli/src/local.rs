//! Paths come from untrusted metadata. Keep user-selected roots separate.
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{self, Read},
    path::Path,
};
use subtle::ConstantTimeEq;
use weight_index::catalog::ManifestFile;

fn unsafe_file() -> io::Error {
    io::Error::other("unsafe or modified snapshot file")
}

pub fn safe_path(path: &str) -> bool {
    path.len() <= 8192
        && path.split('/').count() <= 128
        && path.split('/').all(|part| {
            let upper = part
                .split('.')
                .next()
                .unwrap_or_default()
                .trim_end()
                .to_uppercase();
            let device = upper
                .strip_prefix("COM")
                .or_else(|| upper.strip_prefix("LPT"));
            !part.is_empty()
                && !part.ends_with(['.', ' '])
                && !part
                    .chars()
                    .any(|c| c.is_control() || "\\:*?\"<>|".contains(c))
                && !matches!(
                    upper.as_str(),
                    "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
                )
                && !device.is_some_and(|s| {
                    s.chars().count() == 1 && "0123456789\u{b9}\u{b2}\u{b3}".contains(s)
                })
        })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Stamp {
    pub identity: (u64, u64),
    length: u64,
    changed: (i64, i64),
    modified: std::time::SystemTime,
}

#[cfg(unix)]
mod platform {
    use super::*;
    use rustix::fs::{Mode, OFlags, open, openat};
    use std::os::unix::fs::MetadataExt;

    pub struct Root(File);
    const FLAGS: OFlags = OFlags::RDONLY
        .union(OFlags::CLOEXEC)
        .union(OFlags::NOFOLLOW)
        .union(OFlags::NONBLOCK);
    impl Root {
        pub fn new(path: &Path) -> io::Result<Self> {
            Ok(Self(
                open(path, FLAGS | OFlags::DIRECTORY, Mode::empty())?.into(),
            ))
        }

        pub(super) fn open(&self, path: &str) -> io::Result<File> {
            let mut parent = self.0.try_clone()?;
            let mut parts = path.split('/').peekable();
            while let Some(part) = parts.next() {
                let flags = if parts.peek().is_some() {
                    FLAGS | OFlags::DIRECTORY
                } else {
                    FLAGS
                };
                parent = openat(&parent, part, flags, Mode::empty())?.into();
            }
            Ok(parent)
        }
    }

    pub fn stamp(file: &File) -> io::Result<Stamp> {
        let m = file.metadata()?;
        if !m.is_file() || m.nlink() != 1 {
            return Err(unsafe_file());
        }
        Ok(Stamp {
            identity: (m.dev(), m.ino()),
            length: m.len(),
            changed: (m.ctime(), m.ctime_nsec()),
            modified: m.modified()?,
        })
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::{
        fs::OpenOptions,
        os::windows::{
            fs::{MetadataExt, OpenOptionsExt},
            io::AsRawHandle,
        },
        path::{Component, PathBuf, Prefix},
    };
    use windows_sys::Win32::Storage::FileSystem::*;

    // Keep directories open without write/delete sharing until the leaf is open.
    // Verify the kernel's final name before reading. Never follow a reparse point.
    pub struct Root {
        path: PathBuf,
        _anchor: File,
    }

    fn checked_open(path: &Path, directory: bool) -> io::Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)?;
        let meta = file.metadata()?;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 || meta.is_dir() != directory
        {
            return Err(unsafe_file());
        }
        Ok(file)
    }

    fn final_path(file: &File) -> io::Result<PathBuf> {
        use std::os::windows::ffi::OsStringExt;
        let mut name = vec![0u16; 32768];
        // SAFETY: valid borrowed file handle and writable UTF-16 buffer.
        let n = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle(),
                name.as_mut_ptr(),
                name.len() as u32,
                0,
            )
        } as usize;
        if n == 0 || n >= name.len() {
            return Err(unsafe_file());
        }
        Ok(std::ffi::OsString::from_wide(&name[..n]).into())
    }

    impl Root {
        pub fn new(path: &Path) -> io::Result<Self> {
            let anchor = checked_open(path, true)?;
            let path = final_path(&anchor)?;
            if !matches!(path.components().next(),Some(Component::Prefix(p)) if matches!(p.kind(),Prefix::VerbatimDisk(_)))
            {
                return Err(unsafe_file());
            }
            Ok(Self {
                path,
                _anchor: anchor,
            })
        }
        pub(super) fn open(&self, relative: &str) -> io::Result<File> {
            let mut path = self.path.clone();
            let mut guards = Vec::new();
            let mut parts = relative.split('/').peekable();
            while let Some(part) = parts.next() {
                path.push(part);
                let file = checked_open(&path, parts.peek().is_some())?;
                if final_path(&file)? != path {
                    return Err(unsafe_file());
                }
                if parts.peek().is_none() {
                    return Ok(file);
                }
                guards.push(file);
            }
            Err(unsafe_file())
        }
    }
    pub fn stamp(file: &File) -> io::Result<Stamp> {
        let m = file.metadata()?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        let mut basic = FILE_BASIC_INFO::default();
        // SAFETY: the live handle is borrowed, each output buffer matches its API type.
        unsafe {
            if !m.is_file()
                || GetFileInformationByHandle(file.as_raw_handle(), &mut info) == 0
                || info.nNumberOfLinks != 1
                || GetFileInformationByHandleEx(
                    file.as_raw_handle(),
                    FileBasicInfo,
                    (&mut basic as *mut FILE_BASIC_INFO).cast(),
                    size_of::<FILE_BASIC_INFO>() as u32,
                ) == 0
            {
                return Err(unsafe_file());
            }
        }
        Ok(Stamp {
            identity: (
                info.dwVolumeSerialNumber as u64,
                (info.nFileIndexHigh as u64) << 32 | info.nFileIndexLow as u64,
            ),
            length: m.len(),
            changed: (basic.ChangeTime, 0),
            modified: m.modified()?,
        })
    }
}
pub use platform::{Root, stamp};

impl Root {
    pub fn checked(&self, entry: &ManifestFile) -> io::Result<(File, Stamp)> {
        if !safe_path(&entry.path) {
            return Err(unsafe_file());
        }
        let file = self.open(&entry.path)?;
        let before = stamp(&file)?;
        if before.length != entry.size_bytes {
            return Err(unsafe_file());
        }
        Ok((file, before))
    }

    pub fn inspect(&self, entry: &ManifestFile) -> io::Result<Stamp> {
        let expected = entry.sha256.as_ref().ok_or_else(unsafe_file)?;
        let (mut file, before) = self.checked(entry)?;
        let mut sha = Sha256::new();
        let mut buf = vec![0u8; 1 << 20];
        let mut left = entry.size_bytes;
        while left > 0 {
            let n = left.min(buf.len() as u64) as usize;
            file.read_exact(&mut buf[..n])?;
            sha.update(&buf[..n]);
            left -= n as u64;
        }
        if stamp(&file)? != before
            || !bool::from(
                hex::encode(sha.finalize())
                    .as_bytes()
                    .ct_eq(expected.as_bytes()),
            )
        {
            return Err(unsafe_file());
        }
        Ok(before)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_escape_devices_aliases_and_hard_links() {
        for path in [
            "", ".", "..", "../file", "x/../key", "a//b", "/abs", "C:/a", "a\\b", "a:b",
            "COM1.txt", "NUL", "LPT2", "aux .txt", "x. ", "x\0y", "a/./b",
        ] {
            assert!(!safe_path(path));
        }
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a"), "a").unwrap();
        let root = Root::new(dir.path()).unwrap();
        let mut page: weight_index::catalog::Manifest =
            serde_json::from_str(include_str!("../../fixtures/manifest.json")).unwrap();
        let f = &mut page.files[0];
        let first = root.inspect(f).unwrap();
        std::fs::write(dir.path().join("a"), "b").unwrap();
        assert!(root.inspect(f).is_err());
        // Windows also blocks creating hard links in the pinned directory.
        drop(root);
        std::fs::hard_link(dir.path().join("a"), dir.path().join("link")).unwrap();
        let root = Root::new(dir.path()).unwrap();
        assert_eq!(
            root.checked(f).unwrap_err().to_string(),
            unsafe_file().to_string()
        );
        assert_eq!(first.length, 1);
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("a", dir.path().join("sym")).unwrap();
            f.path = "sym".into();
            assert!(root.checked(f).is_err());
            std::os::unix::fs::symlink(".", dir.path().join("sub")).unwrap();
            f.path = "sub/a".into();
            assert!(root.checked(f).is_err());
        }
    }
}
