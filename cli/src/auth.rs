use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};
use std::io;
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

/// Sign the exact bytes to be sent. Never follow redirects with this header.
pub fn authorization(
    key: &SigningKey,
    audience: &str,
    path: &str,
    body: &[u8],
) -> io::Result<String> {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?
        .as_secs();
    let mut nonce = [0; 32];
    getrandom::fill(&mut nonce).map_err(|_| io::Error::other("nonce generation failed"))?;
    sign_post(key, audience, path, body, timestamp, nonce)
}

pub fn valid_origin(audience: &str) -> bool {
    let Ok(url) = Url::parse(audience) else {
        return false;
    };
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    url.origin().ascii_serialization() == audience
        && (url.scheme() == "https" || (url.scheme() == "http" && local))
}

fn sign_post(
    key: &SigningKey,
    audience: &str,
    path: &str,
    body: &[u8],
    timestamp: u64,
    nonce: [u8; 32],
) -> io::Result<String> {
    let invalid = || io::Error::new(io::ErrorKind::InvalidInput, "invalid signed POST");
    if !valid_origin(audience)
        || body.len() > 16384
        || !(1_000_000_000..=9_999_999_999).contains(&timestamp)
        || !path.starts_with("/api/")
        || !path[5..].split('/').all(|part| {
            !part.is_empty()
                && part.bytes().all(|c| {
                    c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'-' | b'_')
                })
        })
    {
        return Err(invalid());
    }
    let nonce = hex::encode(nonce);
    let hash = hex::encode(Sha256::digest(body));
    let message =
        format!("weight-index/v2\n{audience}\nPOST\n{path}\n{timestamp}\n{nonce}\n{hash}");
    let sig = hex::encode(key.sign(message.as_bytes()).to_bytes());
    let public = hex::encode(key.verifying_key().to_bytes());
    Ok(format!(
        "Ed25519 key={public},ts={timestamp},nonce={nonce},sig={sig}"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signed_write_matches_independent_fixture() {
        let v: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/signed-write.json")).unwrap();
        let key = SigningKey::from_bytes(&[0x42; 32]);
        let audience = v["audience"].as_str().unwrap();
        let path = v["path"].as_str().unwrap();
        let timestamp = v["timestamp"].as_u64().unwrap();
        let body = v["body"].as_str().unwrap().as_bytes();
        let nonce = v["nonce"].as_str().unwrap();
        let header = sign_post(
            &key,
            audience,
            path,
            body,
            timestamp,
            hex::decode(nonce).unwrap().try_into().unwrap(),
        )
        .unwrap();
        assert_eq!(
            header,
            format!(
                "Ed25519 key={},ts={timestamp},nonce={nonce},sig={}",
                v["publicKey"].as_str().unwrap(),
                v["signature"].as_str().unwrap()
            )
        );
        let first = authorization(&key, audience, path, body).unwrap();
        let second = authorization(&key, audience, path, body).unwrap();
        assert_ne!(
            first.split("nonce=").nth(1).unwrap().split(',').next(),
            second.split("nonce=").nth(1).unwrap().split(',').next()
        );
    }

    #[test]
    fn refuses_ambiguous_targets_and_insecure_origins() {
        let key = SigningKey::from_bytes(&[0x42; 32]);
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/write-targets.json")).unwrap();
        let entries = |name: &str, count| {
            let items = cases[name].as_array().unwrap();
            assert_eq!(items.len(), count);
            items.iter().map(|item| item.as_str().unwrap())
        };
        for path in entries("invalidPaths", 7) {
            assert!(authorization(&key, "https://registry.example", path, b"{}").is_err());
        }
        for origin in entries("invalidOrigins", 6) {
            assert!(authorization(&key, origin, "/api/test", b"{}").is_err());
        }
        assert!(authorization(&key, "https://registry.example", "/api/test", &[0; 16385]).is_err());
        for origin in entries("localOrigins", 3) {
            assert!(authorization(&key, origin, "/api/test", b"{}").is_ok());
        }
    }
}
