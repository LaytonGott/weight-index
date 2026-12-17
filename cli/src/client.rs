use ed25519_dalek::SigningKey;
use serde::{Serialize, de::DeserializeOwned};
use std::time::Duration;
use weight_index::auth::{authorization, valid_origin};

pub type Result<T> = std::result::Result<T, &'static str>;
pub const INVALID: &str = "Invalid or incomplete registry response.";
const NETWORK: &str = "Registry connection failed. Check the origin and network.";
pub struct Registry<'a> {
    agent: ureq::Agent,
    origin: &'a str,
    key: Option<&'a SigningKey>,
}

pub fn decode<T: DeserializeOwned>(
    mut response: ureq::http::Response<ureq::Body>,
    limit: u64,
) -> Result<T> {
    match response.status().as_u16() {
        200 => (),
        401 => return Err("Check registration, identity and system clock."),
        404 => return Err("Snapshot or challenge unavailable. Check the current catalog."),
        409 => {
            return Err(
                "Challenge unavailable. Check capacity, open challenges and reference availability.",
            );
        }
        429 => return Err("Request limit reached. Retry later."),
        _ => return Err("Registry refused the request."),
    }
    let raw = response
        .body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .map_err(|_| INVALID)?;
    serde_json::from_slice(&raw).map_err(|_| INVALID)
}

impl<'a> Registry<'a> {
    pub fn new(origin: &'a str, key: &'a SigningKey) -> Result<Self> {
        Self::connect(origin, Some(key))
    }
    pub fn connect(origin: &'a str, key: Option<&'a SigningKey>) -> Result<Self> {
        if !valid_origin(origin) {
            return Err("Check the registry origin.");
        }
        Ok(Self {
            origin,
            key,
            agent: ureq::Agent::config_builder()
                .max_redirects(0)
                .http_status_as_error(false)
                .timeout_global(Some(Duration::from_secs(20)))
                .build()
                .new_agent(),
        })
    }
    pub fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        let res = self
            .agent
            .get(format!("{}{path}", self.origin))
            .call()
            .map_err(|_| NETWORK)?;
        decode(res, 1 << 20)
    }
    pub fn post(
        &self,
        path: &str,
        data: &impl Serialize,
    ) -> Result<ureq::http::Response<ureq::Body>> {
        let body = serde_json::to_vec(data).map_err(|_| INVALID)?;
        let header = authorization(self.key.ok_or(INVALID)?, self.origin, path, &body)
            .map_err(|_| "Cannot sign request.")?;
        let res = self
            .agent
            .post(format!("{}{path}", self.origin))
            .header("Authorization", header)
            .header("Content-Type", "application/json")
            .send(body.as_slice())
            .map_err(|_| NETWORK)?;
        Ok(res)
    }
}
