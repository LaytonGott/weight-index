use crate::client::{INVALID, Registry, Result, decode};
use serde::Deserialize;
use serde_json::json;
use weight_index::catalog::{valid_hex, valid_id};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Report {
    snapshot_id: String,
    reporting: bool,
    expires_at: Option<String>,
}

pub fn report(client: &Registry, snapshot: String, hash: Option<String>) -> Result<()> {
    if !valid_id(&snapshot) {
        return Err("Check the snapshot UUID.");
    }
    let (path, body) = match hash.as_deref() {
        Some(value) if valid_hex(value, 64) => (
            "/api/seeding/report",
            json!({"snapshot_id":snapshot,"bt_v2_infohash":value}),
        ),
        Some(_) => {
            return Err(
                "Supply the full 64-character lowercase v2 infohash from your external client.",
            );
        }
        None => ("/api/seeding/stop", json!({"snapshot_id":snapshot})),
    };
    let mut response = client.post(path, &body)?;
    if response.status().as_u16() == 409 {
        let raw = response
            .body_mut()
            .with_config()
            .limit(4096)
            .read_to_vec()
            .map_err(|_| INVALID)?;
        return Err(conflict(&raw));
    }
    let ack: Report = decode(response, 4096)?;
    if ack.snapshot_id != snapshot || ack.reporting != hash.is_some() {
        return Err(INVALID);
    }
    match (ack.reporting, ack.expires_at) {
        (true, Some(raw)) => {
            let expires =
                time::OffsetDateTime::parse(&raw, &time::format_description::well_known::Rfc3339)
                    .map_err(|_| INVALID)?;
            println!("Report expires {expires}. Your external client controls sharing.");
        }
        (false, None) => {
            println!("Report withdrawn. Stop sharing separately in your external client.")
        }
        _ => return Err(INVALID),
    }
    Ok(())
}

fn conflict(raw: &[u8]) -> &'static str {
    #[derive(Deserialize)]
    struct Problem {
        error: String,
    }
    let Ok(problem) = serde_json::from_slice::<Problem>(raw) else {
        return INVALID;
    };
    match problem.error.as_str() {
        "verification_required" => "Complete verified coverage is required. Run verify first.",
        "seeding_unavailable" => "Check the current swarm and redistribution permission.",
        "replayed" => "This signed request was already received. Retry with a fresh request.",
        _ => INVALID,
    }
}

#[test]
fn separates_replay_and_rejects_untrusted_error_text() {
    assert!(conflict(br#"{"error":"replayed"}"#).contains("already received"));
    assert_eq!(conflict(br#"{"error":"untrusted"}"#), INVALID);
    assert_eq!(conflict(b"not JSON"), INVALID);
}
