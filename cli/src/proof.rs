use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const MAX_RANGE: u64 = 1 << 20;

fn valid_range(size: u64, offset: u64, length: u64) -> bool {
    (1..=MAX_SAFE_INTEGER).contains(&size)
        && (size.min(4096)..=MAX_RANGE).contains(&length)
        && length <= size
        && offset <= size - length
}

/// Read from a caller-confined file handle. The challenge supplies no path.
/// The expected size comes from the pinned manifest, never the remote range.
pub fn range_digest(
    file: &mut File,
    size: u64,
    offset: u64,
    length: u64,
    nonce: &str,
) -> io::Result<String> {
    if !valid_range(size, offset, length)
        || nonce.len() != 64
        || !nonce
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid challenge",
        ));
    }
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "not a regular file",
        ));
    }
    if metadata.len() != size {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "manifest size mismatch",
        ));
    }
    let mut raw = [0; 32];
    hex::decode_to_slice(nonce, &mut raw)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid nonce"))?;
    file.seek(SeekFrom::Start(offset))?;
    hash_exact(file, length, raw)
}

fn hash_exact(file: &mut File, mut remaining: u64, nonce: [u8; 32]) -> io::Result<String> {
    let mut hash = Sha256::new();
    hash.update(nonce);
    let mut buffer = [0; 16384];
    while remaining > 0 {
        let count = remaining.min(buffer.len() as u64) as usize;
        file.read_exact(&mut buffer[..count])?;
        hash.update(&buffer[..count]);
        remaining -= count as u64;
    }
    Ok(hex::encode(hash.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::io::Write;

    fn fixture() -> Value {
        serde_json::from_str(include_str!("../../fixtures/range-proof.json")).unwrap()
    }

    #[test]
    fn shared_proofs_match_real_file_bytes_and_detect_tampering() {
        let cases = fixture();
        let nonce = cases["nonce"].as_str().unwrap();
        let vectors = cases["vectors"].as_array().unwrap();
        assert_eq!(vectors.len(), 5);
        for vector in vectors {
            let size = vector["size"].as_u64().unwrap();
            let offset = vector["offset"].as_u64().unwrap();
            let length = vector["length"].as_u64().unwrap();
            let expected = vector["digest"].as_str().unwrap();
            let mut file = tempfile::tempfile().unwrap();
            let data: Vec<_> = (0..size).map(|i| (i % 251) as u8).collect();
            file.write_all(&data).unwrap();
            let digest = |f: &mut File, n: &str| range_digest(f, size, offset, length, n).unwrap();
            assert_eq!(digest(&mut file, nonce), expected);
            assert_ne!(digest(&mut file, &"ff".repeat(32)), expected);
            for index in [offset, offset + length - 1] {
                file.seek(SeekFrom::Start(index)).unwrap();
                file.write_all(&[255]).unwrap();
                assert_ne!(digest(&mut file, nonce), expected);
                file.seek(SeekFrom::Start(index)).unwrap();
                file.write_all(&[data[index as usize]]).unwrap();
            }
        }
    }

    #[test]
    fn range_arithmetic_rejects_overflow_and_preserves_large_offsets() {
        let cases = fixture();
        let invalid = cases["invalid"].as_array().unwrap();
        assert_eq!(invalid.len(), 9);
        for bad in invalid {
            assert!(!valid_range(
                bad[0].as_u64().unwrap(),
                bad[1].as_u64().unwrap(),
                bad[2].as_u64().unwrap()
            ));
        }
        assert!(!valid_range(4096, u64::MAX, 4096));
        assert!(!valid_range(4096, 0, u64::MAX));
        assert!(valid_range(1 << 40, (1 << 40) - 4096, 4096));
    }

    #[test]
    fn rejects_device_handles() {
        let mut device = File::open(if cfg!(windows) { "NUL" } else { "/dev/null" }).unwrap();
        // Windows rejects metadata requests on NUL before a file type is available.
        let metadata = device.metadata();
        let error = range_digest(&mut device, 1, 0, 1, &"00".repeat(32)).unwrap_err();
        if let Err(os_error) = metadata {
            assert!(os_error.raw_os_error().is_some());
            assert_eq!(error.raw_os_error(), os_error.raw_os_error());
        } else {
            assert_eq!(error.to_string(), "not a regular file");
        }
    }

    #[test]
    fn rejects_open_directory() {
        let dir = tempfile::tempdir().unwrap();
        let mut options = File::options();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x02000000); // FILE_FLAG_BACKUP_SEMANTICS opens a directory.
        }
        let mut directory = options.open(dir.path()).unwrap();
        let error = range_digest(&mut directory, 1, 0, 1, &"00".repeat(32)).unwrap_err();
        assert_eq!(error.to_string(), "not a regular file");
    }

    #[test]
    fn rejects_noncanonical_nonces_wrong_size_and_short_reads() {
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(b"abc").unwrap();
        for bad in [
            "0".repeat(63),
            "a".repeat(65),
            "AB".repeat(32),
            "g".repeat(64),
        ] {
            assert_eq!(
                range_digest(&mut file, 3, 0, 3, &bad).unwrap_err().kind(),
                io::ErrorKind::InvalidInput
            );
        }
        assert_eq!(
            range_digest(&mut file, 4, 0, 4, &"00".repeat(32))
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
        file.rewind().unwrap();
        assert_eq!(
            hash_exact(&mut file, 4, [0; 32]).unwrap_err().kind(),
            io::ErrorKind::UnexpectedEof
        );
    }
}
