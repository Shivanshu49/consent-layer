//! What this gateway remembers between two starts (packages/gateway/src/proposal-store.ts and
//! tool-pins.ts). Each file is replaced as a whole, and only you can read it.
use crate::api::{self, is_ulid};
use crate::decide::Provenance;
use crate::files;
use crate::js::{self, Object, pattern};
use crate::keys;
use crate::log::log;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::io::ErrorKind;

/// Keeps its place in the list of the API: actions that wait come back to this gateway.
pub fn gateway_id(state_dir: &str) -> Result<String, String> {
    let path = format!("{state_dir}/gateway-id");
    let cannot = |why: String| format!("{path}: {why}");
    match files::read(&path) {
        Ok(text) if is_ulid(js::trim(&text)) => return Ok(js::trim(&text).into()),
        Ok(_) => return Err(cannot("it has no gateway id. Delete the file to get a new one".into())),
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(cannot(err.to_string())),
    }
    let id = api::ulid();
    files::replace(&path, &format!("{id}\n")).map_err(|err| cannot(err.to_string()))?;
    Ok(id)
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Held {
    Staged,
    PendingApproval,
}
/// What this gateway itself proposed and the API holds: nothing else runs.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Record {
    pub id: String,
    pub server: String,
    pub tool: String,
    /// Of the canonical params. Records of v0.2 have a plain hash, which never matches here.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params_hmac: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params_sha256: Option<String>,
    /// The tool's definition that the agent saw.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trust_keys: Option<Vec<String>>,
    pub provenance: Provenance,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provenance_detail: Option<String>,
    pub status: Held,
    /// This computer's clock: the undo window counts from here, not from the API's word.
    pub proposed_at: u64,
    pub keep_until: u64,
}
pub fn params_hmac(secret: &[u8], params: &Object) -> String {
    let text = js::canonical(&serde_json::Value::Object(params.clone()));
    js::hex(keys::hmac(&keys::derived(secret, "proposals/v1"), text.as_bytes()))
}

const MAX_PROPOSALS: usize = 10_000;
pub struct Proposals {
    path: String,
    records: IndexMap<String, Record>,
}
impl Proposals {
    /// If the file cannot be read, the actions in it cannot run any more.
    pub fn open(state_dir: &str) -> Result<Self, String> {
        let path = format!("{state_dir}/proposals.json");
        let read = std::fs::read_to_string(&path);
        let missing = matches!(&read, Err(err) if err.kind() == ErrorKind::NotFound);
        let records: Option<Vec<Record>> = read.ok().and_then(|it| serde_json::from_str(&it).ok());
        if records.is_none() && !missing {
            log("error", "proposal_store_unreadable", json!({ "file": path }));
        }
        let records = records.into_iter().flatten().map(|it| (it.id.clone(), it)).collect();
        let it = Self { path, records };
        it.save(&it.records).map_err(|err| format!("{}: {err}", it.path))?;
        Ok(it)
    }
    fn save(&self, records: &IndexMap<String, Record>) -> std::io::Result<()> {
        files::replace(&self.path, &serde_json::to_string(&records.values().collect::<Vec<_>>())?)
    }
    pub fn get(&self, id: &str) -> Option<&Record> {
        self.records.get(id).filter(|it| it.keep_until >= api::now())
    }
    /// False, and nothing is stored, if there is no room or the disk says no.
    pub fn put(&mut self, record: Record) -> bool {
        let now = api::now();
        self.records.retain(|_, it| it.keep_until >= now);
        if self.records.len() >= MAX_PROPOSALS {
            return false;
        }
        let id = record.id.clone();
        self.records.insert(id.clone(), record);
        let saved = self.save(&self.records).is_ok();
        if !saved {
            self.records.shift_remove(&id);
        }
        saved
    }
    /// It is gone here at once. If the disk says no, the caller must not run the action.
    pub fn delete(&mut self, id: &str) -> bool {
        self.records.shift_remove(id).is_none() || self.save(&self.records).is_ok()
    }
}

pattern!(SERVER_FILE, r"^([a-z][a-z0-9-]*)\.json$");
pub type Known = IndexMap<String, String>;
/// The definitions that the API said you know: tool to hash, for each server. Of a changed one
/// only the name is known, so its hash is empty.
#[derive(Default)]
pub struct Pins {
    dir: String,
    known: HashMap<String, Known>,
}
impl Pins {
    pub fn open(state_dir: &str) -> Self {
        let dir = format!("{state_dir}/tools");
        let mut known = HashMap::new();
        let files = match std::fs::read_dir(&dir) {
            Ok(files) => files.flatten().map(|it| it.file_name().to_string_lossy().into_owned()).collect(),
            Err(err) => {
                if err.kind() != ErrorKind::NotFound {
                    log("error", "tool_pins_unreadable", json!({ "file": dir }));
                }
                Vec::new()
            }
        };
        for file in files {
            let Some(server) = SERVER_FILE.captures(&file).map(|it| it[1].to_owned()) else { continue };
            let read = std::fs::read_to_string(format!("{dir}/{file}")).ok();
            let pins = read.and_then(|it| serde_json::from_str(&it).ok());
            if pins.is_none() {
                log("error", "tool_pins_unreadable", json!({ "file": file }));
            }
            known.insert(server, pins.unwrap_or_default());
        }
        Self { dir, known }
    }
    pub fn hash(&self, server: &str, tool: &str) -> Option<&str> {
        self.known.get(server)?.get(tool).map(String::as_str)
    }
    pub fn set(&mut self, server: &str, tools: Known) {
        if self.known.get(server) == Some(&tools) {
            return;
        }
        let text = json!(tools).to_string();
        if let Err(err) = files::replace(&format!("{}/{server}.json", self.dir), &text) {
            log("error", "tool_pins_not_saved", json!({ "error": err.to_string() }));
        }
        self.known.insert(server.into(), tools);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(id: &str, keep_until: u64) -> Record {
        Record {
            id: id.into(),
            server: "mail".into(),
            tool: "send".into(),
            params_hmac: None,
            params_sha256: None,
            tool_hash: None,
            trust_keys: None,
            provenance: Provenance::Agent,
            provenance_detail: None,
            status: Held::Staged,
            proposed_at: 1,
            keep_until,
        }
    }

    #[test]
    fn remembers_what_waits_and_nothing_old_or_damaged() {
        let dir = std::env::temp_dir().join(format!("consent-layer-test-{}", api::ulid()));
        let dir = dir.to_str().unwrap();
        let id = gateway_id(dir).unwrap();
        assert_eq!(gateway_id(dir).unwrap(), id);

        let mut it = Proposals::open(dir).unwrap();
        assert!(it.put(record("a", u64::MAX / 2)) && it.put(record("b", 5)));
        assert!(it.get("a").is_some() && it.get("b").is_none());
        let mut again = Proposals::open(dir).unwrap();
        assert!(again.get("a").is_some() && again.delete("a"));
        assert!(Proposals::open(dir).unwrap().get("a").is_none());
        let file = format!("{dir}/proposals.json");
        std::fs::write(&file, "[{").unwrap();
        assert!(Proposals::open(dir).unwrap().records.is_empty());

        let mut pins = Pins::open(dir);
        assert_eq!(pins.hash("mail", "send"), None);
        pins.set("mail", Known::from([("send".into(), "h".into())]));
        assert_eq!(Pins::open(dir).hash("mail", "send"), Some("h"));
        std::fs::write(format!("{dir}/tools/mail.json"), "[]").unwrap();
        assert_eq!(Pins::open(dir).hash("mail", "send"), None);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
