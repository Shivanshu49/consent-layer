//! `consent.config.json` (packages/core/src/gateway-config.ts and packages/gateway/src/config.ts).
use crate::files;
use crate::js::{self, pattern, trim};
use crate::keys::{self, Env};
use crate::manifest::{Manifest, OwnManifests, bundled};
use crate::paths::{ProtectedPath, ProtectedPaths};
use crate::policy::{Checked, Limit, Policy, check, present, sized, unique_ids};
use indexmap::IndexMap;
use serde::Deserialize;
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub servers: Vec<Server>,
    #[serde(default, deserialize_with = "present")]
    pub manifests_dir: Option<String>,
    #[serde(default = "default_api")]
    pub api_url: String,
    #[serde(default = "default_state")]
    pub state_dir: String,
    #[serde(default)]
    pub aliases: IndexMap<String, String>,
    #[serde(default)]
    pub kill_switch: bool,
    #[serde(default)]
    pub policies: Vec<Policy>,
    #[serde(default)]
    pub limits: Vec<Limit>,
    #[serde(default)]
    pub my_domains: Vec<String>,
    #[serde(default, deserialize_with = "present")]
    pub registry: Option<Registry>,
    #[serde(default)]
    pub provenance: Taint,
}
/// Only the TypeScript gateway has one: this program refuses to start with it (main.rs).
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Registry {
    pub url: String,
    pub public_key: String,
}
fn default_api() -> String {
    "http://127.0.0.1:3001".into()
}
fn default_state() -> String {
    ".consent-layer".into()
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Taint {
    /// Calls after a read that stay tainted. Nothing: until the user speaks again.
    #[serde(default, deserialize_with = "present")]
    pub taint_calls: Option<u32>,
    #[serde(default, deserialize_with = "present")]
    pub taint_minutes: Option<u32>,
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Server {
    pub name: String,
    #[serde(default, deserialize_with = "present")]
    pub timeout_sec: Option<u32>,
    #[serde(default, deserialize_with = "present")]
    pub command: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub args: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present")]
    pub env: Option<IndexMap<String, Setting>>,
    #[serde(default, deserialize_with = "present")]
    pub url: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub headers: Option<IndexMap<String, Header>>,
}
/// A value of a server's environment, or where its token is.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum Setting {
    Text(String),
    Token(Token),
}
/// `{ "file": ... }`, or `{ "vault": ... }`, which only this program knows.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Token {
    File(String),
    Vault(String),
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum Header {
    Text(String),
    Token(HeaderToken),
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HeaderToken {
    file: String,
    #[serde(default, deserialize_with = "present")]
    prefix: Option<String>,
}

pattern!(SERVER, r"^[a-z][a-z0-9-]*$");
pattern!(HEADER, r"^[A-Za-z0-9-]{1,64}$");
pattern!(
    OWN_HEADER,
    r"(?i-u)^(?:host|connection|content-[ -~]*|transfer-encoding|accept|mcp-[ -~]*|last-event-id)$"
);
pattern!(PREFIX, r"^[A-Za-z][A-Za-z0-9-]{0,19} $");
pattern!(DOMAIN, r"^[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+$");
pattern!(HTTP, r"(?i-u)^https?://");
pattern!(REGISTRY_KEY, r"^[A-Za-z0-9+/]{43}=$");
fn is_http(text: &str) -> bool {
    HTTP.is_match(trim(text)) && url::Url::parse(trim(text)).is_ok()
}

impl Registry {
    fn validate(&self) -> Checked {
        let known = url::Url::parse(&self.url).is_ok_and(|it| {
            it.username().is_empty()
                && it.password().is_none()
                && match it.scheme() {
                    "https" => true,
                    "http" => matches!(it.host_str(), Some("localhost" | "127.0.0.1")),
                    _ => self.url.starts_with("file:///"),
                }
        });
        check(known, "registry: an https address, a file:/// path, or a server on this computer")?;
        check(REGISTRY_KEY.is_match(&self.public_key), "registry: public_key is 32 bytes as base64")
    }
}

impl Server {
    fn validate(&self) -> Checked {
        let named = |what: &str| format!("server \"{}\": {what}", js::head(&self.name, 32));
        let check = |ok: bool, what: &str| if ok { Ok(()) } else { Err(named(what)) };
        check(
            sized(&self.name, 0, 32) && SERVER.is_match(&self.name),
            "name: use lowercase letters, digits and hyphens, starting with a letter",
        )?;
        check(self.timeout_sec.is_none_or(|n| (1..=540).contains(&n)), "timeout_sec: 1 to 540")?;
        let token = |name: &str| check(keys::is_token_name(name), TOKEN_NAME);
        let Some(url) = &self.url else {
            check(self.headers.is_none(), "headers: only a remote (url) server has them")?;
            check(self.command.as_ref().is_some_and(|it| !it.is_empty()), "command: missing")?;
            for setting in self.env.iter().flatten().map(|it| it.1) {
                match setting {
                    Setting::Text(_) => {}
                    Setting::Token(Token::File(name) | Token::Vault(name)) => token(name)?,
                }
            }
            return Ok(());
        };
        check(
            self.command.is_none() && self.args.is_none() && self.env.is_none(),
            "a remote (url) server takes only \"name\", \"url\", \"headers\" and \"timeout_sec\"",
        )?;
        check(is_http(url), "url: an http or https address")?;
        let mut has_token = false;
        for (name, header) in self.headers.iter().flatten() {
            check(
                HEADER.is_match(name) && !OWN_HEADER.is_match(name),
                "headers: a name that it cannot take",
            )?;
            match header {
                Header::Text(text) => check(
                    text.len() <= 4096 && text.bytes().all(|b| (0x20..=0x7e).contains(&b)),
                    "headers: printable ASCII, at most 4,096 characters",
                )?,
                Header::Token(it) => {
                    has_token = true;
                    token(&it.file)?;
                    check(
                        it.prefix.as_ref().is_none_or(|it| PREFIX.is_match(it)),
                        "prefix: such as \"Bearer \"",
                    )?;
                }
            }
        }
        let here = url::Url::parse(url)
            .is_ok_and(|it| matches!(it.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")));
        check(
            !has_token || url.starts_with("https:") || here,
            "a token goes to another computer only over https",
        )
    }
}
const TOKEN_NAME: &str =
    "a token's name has letters, digits, '.', '_' and '-', and is none of Consent Layer's own files";

impl Config {
    pub fn read(raw: &Value) -> Result<Self, String> {
        no_lists(raw)?;
        let it = Self::deserialize(raw).map_err(|err| without_values(&err.to_string()))?;
        it.validate()?;
        Ok(it)
    }
    fn validate(&self) -> Checked {
        check(!self.servers.is_empty(), "servers: at least one")?;
        self.servers.iter().try_for_each(Server::validate)?;
        check(unique_ids(self.servers.iter().map(|it| it.name.as_str())), "server names must be unique")?;
        check(self.manifests_dir.as_deref() != Some("") && !self.state_dir.is_empty(), "a path is empty")?;
        check(is_http(&self.api_url), "api_url: an http or https address")?;
        for policy in &self.policies {
            policy.validate().map_err(|err| format!("policies: {err}"))?;
        }
        for limit in &self.limits {
            limit.validate().map_err(|err| format!("limits: {err}"))?;
        }
        check(unique_ids(self.policies.iter().map(|it| it.id.as_str())), "policy ids must be unique")?;
        check(unique_ids(self.limits.iter().map(|it| it.id.as_str())), "limit ids must be unique")?;
        check(
            self.my_domains.len() <= 20
                && self.my_domains.iter().all(|it| it.len() <= 253 && DOMAIN.is_match(it)),
            "my_domains: use a lowercase domain such as \"mycompany.com\"",
        )?;
        self.registry.as_ref().map_or(Ok(()), Registry::validate)?;
        check(self.provenance.taint_calls.is_none_or(|n| n <= 10_000), "taint_calls: 0 to 10,000")?;
        check(
            self.provenance.taint_minutes.is_none_or(|n| (1..=10_000).contains(&n)),
            "taint_minutes: 1 to 10,000",
        )
    }
}
/// The library also reads an object from a list of its values. We do not, as the TypeScript gateway.
fn no_lists(raw: &Value) -> Checked {
    let all = |list: &Value| list.as_array().cloned().unwrap_or_default();
    let values = |it: &Value| it.as_object().into_iter().flatten().map(|it| it.1.clone()).collect::<Vec<_>>();
    let mut objects = vec![raw.clone(), raw["provenance"].clone()];
    for server in all(&raw["servers"]) {
        objects.extend(values(&server["env"]));
        objects.extend(values(&server["headers"]));
        objects.push(server);
    }
    for policy in all(&raw["policies"]) {
        objects.extend(all(&policy["when"]));
        objects.push(policy);
    }
    objects.extend(all(&raw["limits"]));
    check(!objects.iter().any(Value::is_array), "a list ([...]) where an object ({...}) belongs")
}
pattern!(
    VALUE_IN_ERROR,
    r#"(invalid (?:type|value): [a-z ]+|unknown variant) (?:"(?:[^"\\]|\\.)*"|`[^`]*`)"#
);
/// An error of serde without the value in the file: that can be a token.
fn without_values(err: &str) -> String {
    VALUE_IN_ERROR.replace_all(err, "$1").into_owned()
}

/// A config file that is loaded. Its paths are absolute.
#[derive(Clone, Debug, PartialEq)]
pub struct Loaded {
    pub config: Config,
    pub file: String,
    pub dir: String,
    /// It holds a secret, and the user allowed that for development.
    pub warning: Option<String>,
}
pub fn load(path: &str, env: Env, home: &str) -> Result<Loaded, String> {
    let file = js::resolve(&[path]);
    let text = files::read(&file).map_err(|err| format!("Cannot read {file}: {err}"))?;
    let raw = serde_json::from_str(&text).map_err(|_| format!("Cannot read {file}: not valid JSON"))?;
    let raw = js::parsed(raw);
    let mut config = Config::read(&raw).map_err(|err| format!("Invalid {file}:\n{err}"))?;
    let secrets = keys::secrets_in_config(&raw);
    let mut warning = None;
    if !secrets.is_empty() {
        let message = format!(
            "{file} holds what looks like a secret at {} (values not shown). Put each in the vault (consent-layer-daemon vault set github.token) or in a chmod 600 file in {}, and name it in env, e.g. \"env\": {{ \"GITHUB_TOKEN\": {{ \"vault\": \"github.token\" }} }}. A token in args has no such form: pass it through env.",
            secrets.join(", "),
            keys::tool_key_directory(env, home)
        );
        let flag = keys::DEV_SECRETS_FLAG;
        if env(flag).as_deref() != Some("1") {
            return Err(format!("{message} ({flag}=1 starts anyway, for development only.)"));
        }
        warning = Some(format!("{message} Starting anyway because {flag}=1: for development only."));
    }
    let dir = js::dirname(&file).to_owned();
    config.state_dir = js::resolve(&[&dir, &config.state_dir]);
    config.manifests_dir = config.manifests_dir.map(|it| js::resolve(&[&dir, &it]));
    Ok(Loaded { config, file, dir, warning })
}

/// The user's own manifests and aliases. Nothing if the config names none.
pub fn own_manifests(config: &Config) -> Result<OwnManifests, String> {
    let Some(dir) = &config.manifests_dir else {
        for (from, to) in &config.aliases {
            check(bundled(to).is_some(), &format!("Alias \"{from}\" -> \"{to}\": no manifest \"{to}\""))?;
        }
        let aliases = Some(config.aliases.clone()).filter(|it| !it.is_empty());
        return Ok(OwnManifests { manifests: None, aliases });
    };
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .map_err(|err| format!("Cannot read {dir}: {err}"))?
        .flatten()
        // Not a link, which can lead anywhere.
        .filter(|it| it.file_type().is_ok_and(|it| it.is_file()))
        .map(|it| it.file_name().to_string_lossy().into_owned())
        .filter(|name| name.ends_with(".json"))
        .collect();
    names.sort();
    let mut manifests: Vec<Manifest> = Vec::new();
    for name in names {
        let file = format!("{dir}/{name}");
        let invalid = |why: String| format!("Invalid manifest {file}: {why}");
        let text = files::read(&file).map_err(|err| invalid(err.to_string()))?;
        let raw = serde_json::from_str(&text).map_err(|_| invalid("not valid JSON".into()))?;
        let raw = js::parsed(raw);
        for raw in raw.as_array().map_or(std::slice::from_ref(&raw), Vec::as_slice) {
            check(raw.is_object(), &format!("Invalid manifest {file}: not an object"))?;
            let it = Manifest::read(raw).map_err(invalid)?;
            check(
                !manifests.iter().any(|known| known.action == it.action),
                &format!("Duplicate manifest for action \"{}\" in {file}", it.action),
            )?;
            manifests.push(it);
        }
    }
    for (from, to) in &config.aliases {
        check(
            bundled(to).is_some() || manifests.iter().any(|it| it.action == *to),
            &format!("Alias \"{from}\" -> \"{to}\": no manifest \"{to}\""),
        )?;
    }
    Ok(OwnManifests { manifests: Some(manifests), aliases: Some(config.aliases.clone()) })
}

/// What no tool call can touch. `own` is this program, by each path that starts it.
pub fn protected_paths(
    loaded: &Loaded,
    env: Env,
    home: &str,
    cwd: &str,
    own: &[String],
) -> Result<ProtectedPaths, String> {
    let mut paths = Vec::new();
    let mut add = |path: String, label: &str, secret: bool| {
        paths.push(ProtectedPath { path, label: label.into(), secret: secret.then_some(true) });
    };
    add(keys::key_directory(env, home), "Consent Layer's key directory", true);
    add(loaded.file.clone(), "the Consent Layer config file", false);
    add(loaded.config.state_dir.clone(), "Consent Layer's state directory", false);
    for (variable, _, label) in keys::OWN_FILES {
        add(keys::own_file(variable, env, home)?, label, true);
    }
    if let Some(dir) = &loaded.config.manifests_dir {
        add(dir.clone(), "your Action Manifests", false);
    }
    let mut settings = js::Notes::default();
    for it in [home, &loaded.dir, cwd] {
        settings.add(format!("{it}/.claude"));
    }
    if let Some(dir) = env("CLAUDE_PROJECT_DIR").filter(|it| !it.is_empty()) {
        settings.add(js::resolve(&[&dir, ".claude"]));
    }
    if let Some(dir) = env("CLAUDE_CONFIG_DIR").filter(|it| !it.is_empty()) {
        settings.add(js::resolve(&[&dir]));
    }
    for dir in settings.0 {
        for name in ["settings.json", "settings.local.json"] {
            add(format!("{dir}/{name}"), "the Claude Code hook settings", false);
        }
    }
    let config = env("XDG_CONFIG_HOME").filter(|it| it.starts_with('/'));
    let config = config.unwrap_or_else(|| format!("{home}/.config"));
    const DESKTOP: &str = "the Claude Desktop MCP settings";
    const DESKTOP_FILE: &str = "Claude/claude_desktop_config.json";
    add(format!("{home}/Library/Application Support/{DESKTOP_FILE}"), DESKTOP, false);
    add(format!("{home}/.cursor/mcp.json"), "the Cursor MCP settings", false);
    if cwd != home {
        add(format!("{cwd}/.cursor/mcp.json"), "the Cursor project MCP settings", false);
    }
    add(js::resolve(&[&config, DESKTOP_FILE]), DESKTOP, false);
    for path in own {
        add(path.clone(), "the Consent Layer daemon", false);
    }
    Ok(ProtectedPaths { base_dir: cwd.into(), home_dir: home.into(), paths, cli_files: Some(own.to_vec()) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_error_does_not_quote_a_value() {
        let config = serde_json::json!({
            "servers": [{ "name": "a", "command": "x" }],
            "policies": [{ "id": "p", "effect": "ghp_pasted", "action": "*" }],
        });
        let said = Config::read(&config).unwrap_err();
        assert!(said.contains("unknown variant") && !said.contains("ghp_pasted"), "{said}");
    }
}
