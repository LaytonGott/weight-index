use crate::client::{INVALID, Registry, Result};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use weight_index::catalog::valid_id;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    reservation_id: String,
    snapshot_id: String,
    expires_at: String,
}

impl Plan {
    fn display(&self) -> Result<()> {
        if !valid_id(&self.reservation_id) || !valid_id(&self.snapshot_id) {
            return Err(INVALID);
        }
        let expires = time::OffsetDateTime::parse(
            &self.expires_at,
            &time::format_description::well_known::Rfc3339,
        )
        .map_err(|_| INVALID)?;
        println!(
            "Reservation {} for snapshot {} expires {}",
            self.reservation_id, self.snapshot_id, expires
        );
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Choice {
    hf_repo_id: String,
    snapshot_id: String,
    total_bytes: String,
    additional_bytes: String,
    verified_copies: u32,
    pending: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct List {
    reservations: Vec<Plan>,
    recommendations: Vec<Choice>,
}

fn request<T: DeserializeOwned>(
    client: &Registry,
    action: &str,
    body: Value,
    status: u16,
) -> Result<T> {
    let mut res = client.post(&format!("/api/assignments/{action}"), &body)?;
    match res.status().as_u16() {
        code if code == status => (),
        401 => return Err("Check registration, identity and clock."),
        404 => return Err("Snapshot or reservation is no longer available for this key."),
        409 => return Err("Unavailable or already planned. Run recommend to refresh your list."),
        429 => return Err("Request limit reached. Retry later."),
        _ => return Err("Registry refused the request."),
    }
    let bytes = res
        .body_mut()
        .with_config()
        .limit(32768)
        .read_to_vec()
        .map_err(|_| INVALID)?;
    serde_json::from_slice(&bytes).map_err(|_| INVALID)
}

pub fn recommend(client: &Registry) -> Result<()> {
    let list: List = request(client, "recommend", json!({}), 200)?;
    if list.reservations.len() > 10 || list.recommendations.len() > 10 {
        return Err(INVALID);
    }
    for item in list.reservations {
        item.display()?;
    }
    if list.recommendations.is_empty() {
        println!("No new snapshots fit the current budget and coverage target.");
    }
    for item in list.recommendations {
        if !valid_id(&item.snapshot_id)
            || !item
                .hf_repo_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-/".contains(&b))
        {
            return Err(INVALID);
        }
        let total = item.total_bytes.parse::<u64>().map_err(|_| INVALID)?;
        let needed = item.additional_bytes.parse::<u64>().map_err(|_| INVALID)?;
        if needed > total || total == 0 {
            return Err(INVALID);
        }
        println!(
            "{}  {}  {needed} additional bytes ({total} total)  {} verified  {} planned",
            item.hf_repo_id, item.snapshot_id, item.verified_copies, item.pending
        );
    }
    Ok(())
}

pub fn reserve(client: &Registry, id: String) -> Result<()> {
    if !valid_id(&id) {
        return Err("Check the snapshot UUID.");
    }
    let plan: Plan = request(client, "reserve", json!({"snapshot_id":id}), 201)?;
    if plan.snapshot_id != id {
        return Err(INVALID);
    }
    plan.display()
}

pub fn release(client: &Registry, id: String) -> Result<()> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Ack {
        released: String,
    }
    if !valid_id(&id) {
        return Err("Check the reservation UUID.");
    }
    let ack: Ack = request(client, "release", json!({"reservation_id":id}), 200)?;
    if ack.released != id {
        return Err(INVALID);
    }
    println!("Released {id}.");
    Ok(())
}
