use ed25519_dalek::SigningKey;
use std::{
    fs::OpenOptions,
    io::{self, Read, Write},
    path::Path,
};
use zeroize::Zeroizing;

const HEADER: &[u8] = b"weight-index-key-v1\n";

#[cfg(windows)]
fn protect(data: &mut [u8], encrypt: bool) -> io::Result<Zeroizing<Vec<u8>>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
    };
    use zeroize::Zeroize;
    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len().try_into().map_err(io::Error::other)?,
        pbData: data.as_mut_ptr(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: input lives through the call. DPAPI allocates output on success.
    // Copy it to a zeroizing buffer and clear it before releasing with LocalFree.
    unsafe {
        let ok = if encrypt {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pbData.is_null() {
            return Err(io::Error::last_os_error());
        }
        let bytes = std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        let result = Zeroizing::new(bytes.to_vec());
        bytes.zeroize();
        LocalFree(output.pbData.cast());
        Ok(result)
    }
}

pub fn create(path: &Path) -> io::Result<SigningKey> {
    let mut seed = Zeroizing::new([0u8; 32]);
    getrandom::fill(seed.as_mut()).map_err(|_| io::Error::other("randomness unavailable"))?;
    let key = SigningKey::from_bytes(&seed);
    #[cfg(windows)]
    let encoded = protect(seed.as_mut(), true)?;
    #[cfg(unix)]
    let encoded = seed;
    // The temporary file is owner-only on Unix. Never publish a partial seed.
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.write_all(HEADER)?;
    file.write_all(&encoded[..])?;
    file.as_file().sync_all()?;
    file.persist_noclobber(path).map_err(|err| err.error)?;
    Ok(key)
}

pub fn load(path: &Path) -> io::Result<SigningKey> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, "invalid or unsafe key file");
    if !metadata.is_file() || metadata.len() > 8192 {
        return Err(invalid());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid takes no arguments and cannot fail.
        if metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o077 != 0
            || metadata.nlink() != 1
        {
            return Err(invalid());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err(invalid());
        }
    }
    let mut data = Zeroizing::new(Vec::with_capacity(8193));
    file.take(8193).read_to_end(&mut data)?;
    if data.len() > 8192 || !data.starts_with(HEADER) {
        return Err(invalid());
    }
    let encoded = &mut data[HEADER.len()..];
    #[cfg(windows)]
    let decoded = protect(encoded, false)?;
    #[cfg(unix)]
    let decoded = encoded;
    Ok(SigningKey::from_bytes(
        (&decoded[..]).try_into().map_err(|_| invalid())?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_roundtrip_refuses_overwrite_and_bad_format() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("key");
        let key = create(&path).unwrap();
        assert_eq!(
            create(&path).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(load(&path).unwrap().verifying_key(), key.verifying_key());
        #[cfg(windows)]
        assert!(
            !std::fs::read(&path)
                .unwrap()
                .windows(32)
                .any(|v| v == key.as_bytes())
        );
        std::fs::write(&path, HEADER).unwrap();
        assert!(load(&path).is_err());
        assert!(load(dir.path()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_links_and_public_key_files() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("key");
        create(&path).unwrap();
        let alias = dir.path().join("alias");
        symlink(&path, &alias).unwrap();
        assert!(load(&alias).is_err());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(load(&path).is_err());
    }
}
