use crate::client::{INVALID, Registry, Result, decode};
use serde::Deserialize;
use serde_json::{Value, json};
use weight_index::catalog::valid_id;

#[derive(Clone, clap::ValueEnum)]
pub enum Action {
    Status,
    /// Publish future complete proofs, including model names and UTC days.
    Publish,
    /// Remove attribution. Publishing again creates a new profile.
    Hide,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Setting {
    revision: String,
    profile_id: Value,
}

impl Setting {
    fn id(&self) -> Result<Option<&str>> {
        if !valid_id(&self.revision) {
            return Err(INVALID);
        }
        match &self.profile_id {
            Value::Null => Ok(None),
            Value::String(id) if valid_id(id) => Ok(Some(id)),
            _ => Err(INVALID),
        }
    }
}

pub fn run(client: &Registry, action: Action) -> Result<()> {
    let path = "/api/profile";
    let mut state: Setting = decode(client.post(path, &json!({}))?, 4096)?;
    state.id()?;
    if !matches!(action, Action::Status) {
        let visible = matches!(action, Action::Publish);
        let response = client.post(path, &json!({"visible":visible,"revision":state.revision}))?;
        if response.status().as_u16() == 409 {
            return Err("Profile changed or request replayed. Check profile status.");
        }
        let next: Setting = decode(response, 4096)?;
        if next.revision == state.revision || next.id()?.is_some() != visible {
            return Err(INVALID);
        }
        state = next;
    }
    match state.id()? {
        Some(id) => {
            println!("Public profile {id}. New complete proofs share model names and UTC dates.")
        }
        None => println!("Private. No public profile."),
    }
    Ok(())
}

#[test]
fn refuses_untrusted_identity_text_and_missing_state() {
    let id = "b49e54e8-3c41-4acb-aba7-192a62fb196f";
    for value in [
        json!({"revision":id}),
        json!({"revision":id,"profile_id":"bad\ninput"}),
        json!({"revision":"bad","profile_id":null}),
        json!({"revision":id,"profile_id":null,"extra":true}),
    ] {
        if let Ok(setting) = serde_json::from_value::<Setting>(value) {
            assert_eq!(setting.id(), Err(INVALID));
        }
    }
}
