//! Typed v2 challenge messages. Resolve a local file from the pinned manifest,
//! never from a server-supplied path.
use crate::proof::range_digest;
use serde::{Deserialize, Serialize};
use std::{fs::File, io};

pub const REQUEST_PATH: &str = "/api/challenges/request";
pub const VERIFY_PATH: &str = "/api/challenges/verify";

#[derive(Serialize)]
pub struct Request<'a> {
    pub file_id: &'a str,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Challenge {
    pub challenge_id: String,
    pub file_id: String,
    pub offset: u64,
    pub length: u64,
    pub nonce: String,
    pub expires_at: String,
}

#[derive(Serialize)]
pub struct Answer<'a> {
    pub challenge_id: &'a str,
    pub digest: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Verdict {
    pub challenge_id: String,
    pub result: String,
    pub backup_verified: bool,
    pub reason: Option<String>,
}

impl Challenge {
    pub fn timely(&self, now: time::OffsetDateTime) -> bool {
        let Ok(expiry) = time::OffsetDateTime::parse(
            &self.expires_at,
            &time::format_description::well_known::Rfc3339,
        ) else {
            return false;
        };
        crate::catalog::valid_id(&self.challenge_id)
            && expiry > now
            && expiry - now <= time::Duration::minutes(15)
    }

    pub fn answer(
        &self,
        expected_file: &str,
        size: u64,
        file: &mut File,
    ) -> io::Result<Answer<'_>> {
        if self.file_id != expected_file {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "wrong file"));
        }
        let digest = range_digest(file, size, self.offset, self.length, &self.nonce)?;
        Ok(Answer {
            challenge_id: &self.challenge_id,
            digest,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    #[test]
    fn rejects_bad_deadlines() {
        let mut challenge = Challenge {
            challenge_id: "44444444-4444-4444-8444-444444444444".into(),
            file_id: "x".into(),
            nonce: "a".repeat(64),
            offset: 0,
            length: 1,
            expires_at: "1970-01-01T00:10:00Z".into(),
        };
        let now = time::OffsetDateTime::UNIX_EPOCH;
        assert!(challenge.timely(now));
        assert!(!challenge.timely(now + time::Duration::minutes(10)));
        assert!(!challenge.timely(now - time::Duration::hours(1)));
        assert!(challenge.timely(now - time::Duration::minutes(5)));
        assert!(!challenge.timely(now - time::Duration::seconds(301)));
        challenge.expires_at = "never".into();
        assert!(!challenge.timely(now));
    }

    #[test]
    fn answers_for_the_requested_file_only() {
        let mut value = json!({
            "file_id":"local", "challenge_id":"proof", "offset":0, "length":1,
            "nonce":"00".repeat(32), "expires_at":"2030-01-01T00:00:00Z"
        });
        let challenge: Challenge = serde_json::from_value(value.clone()).unwrap();
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(&[42]).unwrap();
        assert!(challenge.answer("other", 1, &mut file).is_err());
        let reply = serde_json::to_value(challenge.answer("local", 1, &mut file).unwrap()).unwrap();
        assert_eq!(
            reply,
            json!({"challenge_id":"proof","digest":range_digest(&mut file,1,0,1,&"00".repeat(32)).unwrap()})
        );
        value["path"] = json!("../key");
        assert!(serde_json::from_value::<Challenge>(value).is_err());
    }
}
