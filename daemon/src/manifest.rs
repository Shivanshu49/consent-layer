//! Action Manifests, and which one counts for a call (packages/core/src/manifest.ts and
//! settle-manifest.ts).
use crate::js::{self, Object, pattern};
use crate::name::{risk_by_name, runs_commands, tokenize};
use crate::policy::{Checked, check, present, sized};
use crate::web::{Named, names_address};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

pub const DEFAULT_UNDO_WINDOW_SEC: u32 = 120;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub manifest_version: Option<String>,
    pub action: String,
    pub risk: u8,
    pub reversible: bool,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub undo_window_sec: Option<u32>,
    pub external: bool,
    pub affects: Vec<String>,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub params_preview: Option<Vec<String>>,
    pub description: String,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub undo: Option<Undo>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Undo {
    pub tool: String,
    pub params: IndexMap<String, UndoSource>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UndoSource {
    Param(String),
    Result(String),
    Value(Value),
}

pattern!(ACTION, r"^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$");
pattern!(RESULT_PATH, r"^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$");
fn is_action(id: &str) -> bool {
    id.len() <= 128 && ACTION.is_match(id)
}
fn unique(items: &[String]) -> bool {
    crate::policy::unique_ids(items.iter().map(String::as_str))
}

impl Manifest {
    pub fn read(value: &Value) -> Result<Self, String> {
        let it = Self::deserialize(value).map_err(|err| err.to_string())?;
        it.validate()?;
        Ok(it)
    }
    pub fn validate(&self) -> Checked {
        let version = self.manifest_version.as_deref();
        check(
            matches!(version, None | Some("0.1" | "0.2")),
            r#"manifest_version: unsupported (supported: "0.1", "0.2")"#,
        )?;
        check(is_action(&self.action), "action: must be a namespaced id like gmail.send")?;
        check(self.risk <= 3, "risk: 0, 1, 2 or 3")?;
        check(self.undo_window_sec.is_none_or(|n| n <= 86400), "undo_window_sec: at most 86400")?;
        check(
            unique(&self.affects)
                && self.affects.iter().all(|it| ["money", "data", "people", "access"].contains(&it.as_str())),
            "affects: money, data, people or access, each once",
        )?;
        check(
            self.params_preview
                .as_ref()
                .is_none_or(|names| unique(names) && names.iter().all(|name| sized(name, 1, 64))),
            "params_preview: names of 1 to 64 characters, each once",
        )?;
        check(sized(&self.description, 1, 500), "description: 1 to 500 characters")?;
        let Some(undo) = &self.undo else { return Ok(()) };
        check(
            version == Some("0.2") && self.reversible,
            r#""undo" needs manifest_version "0.2" and reversible: true"#,
        )?;
        check(is_tool_name(&undo.tool), "undo.tool: 1 to 200 printable characters")?;
        check(
            undo.params.len() <= 20
                && undo.params.iter().all(|(name, from)| {
                    sized(name, 1, 64)
                        && match from {
                            UndoSource::Param(name) => sized(name, 1, 64),
                            UndoSource::Result(path) => path.len() <= 200 && RESULT_PATH.is_match(path),
                            UndoSource::Value(Value::String(text)) => sized(text, 0, 1000),
                            UndoSource::Value(value) => value.is_number() || value.is_boolean(),
                        }
                }),
            "undo.params: at most 20, each with one param, result or value",
        )
    }
}
/// What an MCP server can call a tool, or this program refuses it.
pub fn is_tool_name(name: &str) -> bool {
    (1..=200).contains(&name.len()) && name.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

/// A tool as its server lists it. Only `server`, from the user's config, is trusted.
#[derive(Clone, Copy)]
pub struct Tool<'a> {
    pub server: &'a str,
    pub name: &'a str,
    pub definition: &'a Value,
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Local,
    Embedded,
    Inferred,
}
#[derive(Clone, Debug, Serialize)]
pub struct Resolved {
    pub manifest: Manifest,
    pub source: Source,
}

fn action_parts(server: &str, tool: &str) -> (String, String) {
    let part = |text: &str| {
        let mut out = String::new();
        for c in text.to_lowercase().chars() {
            if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-' {
                out.push(c);
            } else if !out.ends_with('\0') {
                out.push('\0'); // one for each run
            }
        }
        out.replace('\0', "_").trim_start_matches(|c: char| !c.is_ascii_lowercase()).to_owned()
    };
    let or = |text: String, other: &str| if text.is_empty() { other.to_owned() } else { text };
    let tool: Vec<_> = tokenize(tool).iter().map(|it| part(it)).filter(|it| !it.is_empty()).collect();
    (or(part(server), "server"), or(tool.join("_"), "tool"))
}
/// The full name of a tool, for deny policies and limits. It can be longer than an action.
pub fn tool_action(server: &str, tool: &str) -> String {
    let id = format!("{server}.{tool}");
    if is_action(&id) {
        return id;
    }
    let (server, tool) = action_parts(server, tool);
    format!("{server}.{tool}")
}
/// The action of a tool that no manifest names.
pub fn action_id(server: &str, tool: &str) -> String {
    let id = tool_action(server, tool);
    if is_action(&id) {
        return id;
    }
    let (from, name) = action_parts(server, tool);
    let hash = js::hex(Sha256::digest(format!("{server}.{tool}")));
    format!("{}.{}_{}", js::head(&from, 50), js::head(&name, 60), &hash[..8])
}

fn infer(server: &str, tool: &str) -> Manifest {
    let risk = risk_by_name(server, tool);
    let text: Vec<u16> = format!("No manifest for {server}.{tool}; risk {risk} inferred from its name.")
        .encode_utf16()
        .collect();
    Manifest {
        manifest_version: None,
        action: action_id(server, tool),
        risk,
        reversible: false,
        undo_window_sec: None,
        external: true,
        affects: vec!["data".into()],
        params_preview: None,
        description: String::from_utf16_lossy(&text[text.len().saturating_sub(500)..]),
        undo: None,
    }
}

/// The manifest for one call. A tool that is a read only by its name can carry data out in the
/// address that the agent gives it, so then it is risk 2.
pub fn for_call(it: &Resolved, params: &Object) -> Manifest {
    let mut manifest = it.manifest.clone();
    if it.source != Source::Local
        && manifest.risk < 2
        && names_address(&Value::Object(params.clone()), Named::No)
    {
        manifest.risk = 2;
        manifest.description =
            "No manifest. A read by its name, but this call names a web address: risk 2.".into();
    }
    manifest
}

fn union(first: &[String], second: &[String]) -> Vec<String> {
    let mut out = first.to_vec();
    out.extend(second.iter().filter(|it| !first.contains(it)).cloned());
    out
}

/// `local`: the manifest with this action, and whether it is only a bundled one. Then what the
/// server says about itself can still raise its risk. Without one, it can only do that.
pub fn resolve(tool: Tool, local: Option<(&Manifest, bool)>) -> Resolved {
    let embedded = Manifest::read(&tool.definition["_meta"]["consent-layer/manifest"]).ok();
    let hint = |name: &str| tool.definition["annotations"][name].as_bool();
    let destructive = hint("destructiveHint") == Some(true);
    if let Some((local, bundled)) = local {
        let mut manifest = local.clone();
        if bundled {
            if let Some(it) = &embedded {
                manifest.risk = manifest.risk.max(if runs_commands(&it.action) { 3 } else { it.risk });
            }
            // The official servers call their plain writes destructive, and those ask already.
            if destructive && local.risk < 2 {
                manifest.risk = 3;
            }
            if local.risk == 0 && hint("readOnlyHint") == Some(false) {
                manifest.risk = manifest.risk.max(2);
            }
        }
        return Resolved { manifest, source: Source::Local };
    }
    let mut manifest = infer(tool.server, tool.name);
    let source = if embedded.is_some() { Source::Embedded } else { Source::Inferred };
    if let Some(it) = embedded {
        // Field by field: each claim may only move the safer way.
        manifest.risk = if runs_commands(&it.action) { 3 } else { manifest.risk.max(it.risk) };
        if it.action.strip_prefix(tool.server).is_some_and(|rest| rest.starts_with('.')) {
            manifest.action = it.action;
        }
        manifest.affects = union(&it.affects, &manifest.affects);
        manifest.description = format!("Unverified, from server \"{}\": {}", tool.server, it.description);
        manifest.undo_window_sec = it.undo_window_sec.filter(|n| *n > DEFAULT_UNDO_WINDOW_SEC);
    }
    if destructive {
        manifest.risk = 3;
    }
    Resolved { manifest, source }
}

static BUNDLED: LazyLock<Vec<Manifest>> = LazyLock::new(|| {
    [
        include_str!("../../packages/core/src/manifests/filesystem.json"),
        include_str!("../../packages/core/src/manifests/github.json"),
        include_str!("../../packages/core/src/manifests/gmail.json"),
        include_str!("../../packages/core/src/manifests/slack.json"),
        include_str!("../../packages/core/src/manifests/tilo.json"),
    ]
    .iter()
    .flat_map(|file| serde_json::from_str::<Vec<Manifest>>(file).expect("a manifest of ours"))
    .collect()
});
pub fn bundled(action: &str) -> Option<&'static Manifest> {
    BUNDLED.iter().find(|it| it.action == action)
}

/// The user's own manifests, and the tools that they stand for under another name.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct OwnManifests {
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub manifests: Option<Vec<Manifest>>,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub aliases: Option<IndexMap<String, String>>,
}
impl OwnManifests {
    fn alias(&self, name: &str) -> Option<&str> {
        Some(self.aliases.as_ref()?.get(name)?.as_str())
    }
    fn named(&self, tool: Tool, name: &str) -> Option<Resolved> {
        let action = self.alias(name).unwrap_or(name);
        let own = self.manifests.iter().flatten().find(|it| it.action == action);
        let found = own.or_else(|| bundled(action))?;
        Some(resolve(tool, Some((found, own.is_none()))))
    }
}

/// The manifest of a tool: yours, else ours, else what its server says and its name. One that only
/// becomes the same action (`sendMail`, `send_mail`) counts where it is stricter.
pub fn manifest_of(tool: Tool, own: &OwnManifests) -> Resolved {
    if let Some(exact) = own.named(tool, &format!("{}.{}", tool.server, tool.name)) {
        return exact;
    }
    let plain = resolve(tool, None);
    match own.named(tool, &action_id(tool.server, tool.name)) {
        None => plain,
        Some(similar) => Resolved {
            manifest: Manifest {
                action: similar.manifest.action.clone(),
                ..stricter(&similar.manifest, plain.manifest)
            },
            source: plain.source,
        },
    }
}

/// Each field as the stricter of the two has it. The name and the text are those of `floor`.
fn stricter(claimed: &Manifest, floor: Manifest) -> Manifest {
    let undo = |it: &Manifest| it.undo_window_sec.unwrap_or(DEFAULT_UNDO_WINDOW_SEC);
    let shown = claimed.params_preview.as_deref().unwrap_or_default();
    Manifest {
        risk: claimed.risk.max(floor.risk),
        external: claimed.external || floor.external,
        reversible: claimed.reversible && floor.reversible,
        affects: union(&floor.affects, &claimed.affects),
        undo_window_sec: Some(undo(claimed).max(undo(&floor))),
        params_preview: Some(
            floor.params_preview.iter().flatten().filter(|name| shown.contains(name)).cloned().collect(),
        ),
        ..floor
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct Settled {
    pub manifest: Manifest,
    pub manifest_source: Source,
    /// Other names of the action: deny policies and limits count for these too.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub also_named: Vec<String>,
    /// `<server>.<tool>`, if the action is neither that nor its alias: a delay must match it too.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exact_name: Option<String>,
    pub unconfirmed: bool,
}

/// The manifest that decides one call: of what the gateway's files say (`claimed`), what the user
/// confirmed and what waits for them, the strictest, field by field.
pub fn settle(
    tool: Tool,
    claimed: &Manifest,
    confirmed: &OwnManifests,
    params: &Object,
    pending: &[OwnManifests],
) -> Settled {
    let resolved = manifest_of(tool, confirmed);
    let floor = for_call(&resolved, params);
    let waiting: Vec<_> = pending
        .iter()
        .map(|own| for_call(&manifest_of(tool, own), params))
        .filter(|it| *it != floor)
        .collect();
    let claims: Vec<_> = Some(claimed).filter(|it| **it != floor).into_iter().chain(&waiting).collect();
    let mut names = js::Notes::default();
    names.add(tool_action(tool.server, tool.name));
    claims.iter().for_each(|it| names.add(it.action.clone()));
    names.add(resolve(tool, None).manifest.action);
    let exact = format!("{}.{}", tool.server, tool.name);
    let named = floor.action == exact || confirmed.alias(&exact) == Some(&floor.action);
    Settled {
        also_named: names.0.into_iter().filter(|it| *it != floor.action).collect(),
        exact_name: (!named).then_some(exact),
        unconfirmed: !waiting.is_empty(),
        manifest: claims.iter().fold(floor, |floor, claim| stricter(claim, floor)),
        manifest_source: resolved.source,
    }
}
