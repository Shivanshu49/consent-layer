//! Keys, tokens and the files that hold them (packages/core/src/secrets.ts and redact.ts).
use crate::files;
use crate::js::{self, SPACE, pattern, trim};
use crate::name::tokenize;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::Value;
use sha2::Sha256;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

pub type Env<'a> = &'a dyn Fn(&str) -> Option<String>;
pub const DEV_SECRETS_FLAG: &str = "CONSENT_DEV_SECRETS_IN_ENV";

pub fn hmac(key: &[u8], bytes: &[u8]) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes a key of any length");
    mac.update(bytes);
    mac.finalize().into_bytes().to_vec()
}
/// Whether `proof` is that, in a time that says nothing about the difference.
pub fn is_hmac(key: &[u8], bytes: &[u8], proof: &[u8]) -> bool {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes a key of any length");
    mac.update(bytes);
    mac.verify_slice(proof).is_ok()
}
/// A key for one purpose. Whoever has it cannot get back to the first one.
pub fn derived(secret: &[u8], purpose: &str) -> Vec<u8> {
    hmac(secret, format!("consent-layer/{purpose}").as_bytes())
}

pattern!(KEY, r"^[A-Za-z0-9+/]{43}=$");
/// 32 random bytes as base64. The value is in no message.
pub fn parse_key(name: &str, value: &str) -> Result<Vec<u8>, String> {
    const GENERATE: &str = "generate one with: openssl rand -base64 32";
    let value = trim(value);
    if value.is_empty() {
        return Err(format!("{name} is not set; {GENERATE}"));
    }
    if !KEY.is_match(value) {
        return Err(format!("{name} must be 32 bytes, base64-encoded; {GENERATE}"));
    }
    let key = js::from_base64(value);
    let distinct: std::collections::HashSet<_> = key.iter().collect();
    if distinct.len() < 16 {
        return Err(format!("{name} looks weak (repeated bytes); {GENERATE}"));
    }
    Ok(key)
}

pub fn key_directory(env: Env, home: &str) -> String {
    let xdg = env("XDG_CONFIG_HOME").filter(|it| it.starts_with('/'));
    js::resolve(&[&xdg.unwrap_or_else(|| format!("{home}/.config")), "consent-layer"])
}
/// The tokens of your tool servers, and nothing else.
pub fn tool_key_directory(env: Env, home: &str) -> String {
    format!("{}/tools", key_directory(env, home))
}

/// Consent Layer's own files: the variable that moves one, its name, and what it is.
pub const OWN_FILES: [(&str, &str, &str); 14] = [
    ("CONSENT_APPROVER_SECRET_FILE", "approver.key", "the approver secret file"),
    ("CONSENT_APPROVER_PUBLIC_KEY_FILE", "approver.pub", "the approver public key file"),
    ("CONSENT_SERVICE_SECRET_FILE", "service.key", "the gateway's secret file"),
    ("CONSENT_AUDIT_KEY_FILE", "audit.key", "the audit key file"),
    ("CONSENT_AUDIT_ANCHOR_FILE", "audit-checkpoints.log", "the audit checkpoint log"),
    ("CONSENT_SESSION_SECRET_FILE", "session.key", "the browser session key file"),
    ("CONSENT_FORWARDER_SECRET_FILE", "forwarder.key", "the approvals app's forwarder key file"),
    ("CONSENT_VAPID_KEY_FILE", "vapid.key", "the push notification key file"),
    ("CONSENT_DATABASE_URL_FILE", "database.url", "the database URL file"),
    ("CONSENT_MIGRATION_DATABASE_URL_FILE", "migration-database.url", "the migration database URL file"),
    ("CONSENT_REDIS_PASSWORD_FILE", "redis.password", "the Redis password file"),
    ("CONSENT_DATA_KEY_FILE", "data.key", "the data key file"),
    ("CONSENT_POSTGRES_PASSWORD_FILE", "postgres.password", "the Postgres owner password file"),
    (
        "CONSENT_POSTGRES_APP_PASSWORD_FILE",
        "postgres-app.password",
        "the Postgres runtime role password file",
    ),
];
const OTHER_NAMES: &[&str] = &["settings.json", "delete-data.json", "chat.json", crate::vault::FILE];

/// Where one of them is. A key that somebody pasted into the variable is in no message.
pub fn own_file(variable: &str, env: Env, home: &str) -> Result<String, String> {
    let (_, name, _) = OWN_FILES.iter().find(|it| it.0 == variable).expect("one of ours");
    let Some(value) = env(variable) else { return Ok(format!("{}/{name}", key_directory(env, home))) };
    let mut found = js::resolve(&[&value]);
    while found != "/" && !Path::new(&found).exists() {
        found = js::dirname(&found).to_owned();
    }
    if !value.starts_with('/') || found == "/" || looks_like_credential(&value) {
        return Err(format!(
            "{variable} must be the full path of a file, in a folder that exists. Its value is not shown: it may be a key."
        ));
    }
    Ok(value)
}

/// A file that only you can read, trimmed. Its text is in no message.
pub fn read_secret_file(name: &str, path: &str) -> Result<String, String> {
    let cannot = |why: String| format!("{name}: cannot read {path} ({why})");
    let file = files::open(path).map_err(|err| cannot(err.to_string()))?;
    let stat = file.metadata().map_err(|err| cannot(err.to_string()))?;
    if !stat.is_file() {
        return Err(cannot("not a regular file".into()));
    }
    let uid = nix::unistd::getuid().as_raw();
    if stat.uid() != uid {
        return Err(format!(
            "{name}: {path} is owned by uid {}, not you (uid {uid}); chown it to yourself",
            stat.uid()
        ));
    }
    if stat.mode() & 0o077 != 0 {
        return Err(format!("{name}: {path} is readable by other users; run chmod 600 {path}"));
    }
    let text = files::read_open(&file, files::MAX_BYTES).map_err(|err| cannot(err.to_string()))?;
    match trim(&text) {
        "" => Err(format!("{name}: {path} is empty")),
        text => Ok(text.to_owned()),
    }
}

/// The key that the gateway shares with the API, and a warning if it came from the environment.
pub fn service_secret(env: Env, home: &str) -> Result<(Vec<u8>, Option<String>), String> {
    const FILE: &str = "CONSENT_SERVICE_SECRET_FILE";
    let Some(value) = env("CONSENT_SERVICE_SECRET") else {
        let text = read_secret_file(FILE, &own_file(FILE, env, home)?)?;
        return Ok((parse_key(FILE, &text)?, None));
    };
    if env(DEV_SECRETS_FLAG).as_deref() != Some("1") {
        return Err(format!(
            "CONSENT_SERVICE_SECRET is set in the environment, where an agent may read it. Put it in a chmod 600 file ({FILE}, default {}), or set {DEV_SECRETS_FLAG}=1 for development only.",
            own_file(FILE, env, home)?
        ));
    }
    let warning = format!(
        "CONSENT_SERVICE_SECRET is read from the environment ({DEV_SECRETS_FLAG}=1): for development only, an agent that can read the environment can act as the gateway."
    );
    Ok((parse_key("CONSENT_SERVICE_SECRET", &value)?, Some(warning)))
}

pattern!(FILE_NAME, r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$");
/// A name for a tool server's token, which is none of our own files.
pub fn is_token_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let own = OWN_FILES.iter().map(|it| it.1).chain(OTHER_NAMES.iter().copied());
    FILE_NAME.is_match(name)
        && !own
            .into_iter()
            .any(|own| lower.strip_prefix(own).is_some_and(|rest| rest.is_empty() || rest.starts_with('.')))
}

fn file_id(path: &str) -> Option<(u64, u64)> {
    std::fs::metadata(path).ok().map(|it| (it.dev(), it.ino()))
}
/// A tool server's token, from its file in `tools/`.
pub fn tool_token(what: &str, name: &str, env: Env, home: &str) -> Result<String, String> {
    let dir = tool_key_directory(env, home);
    if std::fs::symlink_metadata(&dir).is_ok_and(|it| it.is_symlink()) {
        return Err(format!("{what}: {dir} is a link. Use a real directory."));
    }
    let path = format!("{dir}/{name}");
    // The names are refused already. This finds one of our files that is linked or moved.
    if let Some(id) = file_id(&path) {
        for (variable, ..) in OWN_FILES {
            if file_id(&own_file(variable, env, home)?) == Some(id) {
                return Err(format!(
                    "{what}: {path} is one of Consent Layer's own keys or credentials, which no tool server gets"
                ));
            }
        }
    }
    read_secret_file(what, &path)
}

/// For `Authorization: Bearer`, one minute long.
pub fn service_token(secret: &[u8], now: u64) -> String {
    let claims = format!(r#"{{"sub":"gateway","iat":{now},"exp":{},"v":2}}"#, now + 60_000);
    let payload = js::base64url(claims.as_bytes());
    let signed = hmac(secret, format!("consent-layer/token/v1/gateway\n{payload}").as_bytes());
    format!("{payload}.{}", js::base64url(&signed))
}

const SECRET_WORDS: &[&str] =
    &["key", "keys", "auth", "pin", "otp", "jwt", "pwd", "bearer", "session", "sid"];
pattern!(SECRET_PARTS, r"token|passw|secret|apikey|authoriz|cookie|credential|privatekey");
/// Whether a name says that its value is a credential.
pub fn looks_secret(name: &str) -> bool {
    let tokens = tokenize(name);
    tokens.iter().any(|it| SECRET_WORDS.contains(&it.as_str())) || SECRET_PARTS.is_match(&tokens.concat())
}
const ABOUT_A_SECRET: &[&str] = &[
    "file", "files", "path", "dir", "url", "uri", "host", "port", "user", "username", "name", "id", "env",
    "enabled", "mode", "type",
];
fn secret_name(name: &str) -> bool {
    looks_secret(name) && !tokenize(name).last().is_some_and(|it| ABOUT_A_SECRET.contains(&it.as_str()))
}
pattern!(PLAIN, r"^(?:(?i-u:true|false|yes|no|on|off)|-?[0-9]+(?:\.[0-9]+)?)$");
fn holds_secret(value: &str) -> bool {
    let value = trim(value);
    !value.is_empty() && !PLAIN.is_match(value) && !value.starts_with(['/', '~', '.'])
}

pattern!(
    CREDENTIAL,
    [
        r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----",
        r"(?-u:\b)github_pat_[A-Za-z0-9_]{20,}",
        r"(?-u:\b)gh[pousr]_[A-Za-z0-9]{16,}",
        r"(?-u:\b)sk-[A-Za-z0-9_-]{8,}",
        r"(?-u:\b)(?:AKIA|ASIA)[0-9A-Z]{16}(?-u:\b)",
        r"(?-u:\b)xox[abposr]-[A-Za-z0-9-]{8,}",
    ]
    .join("|")
);
pattern!(URL_WITH_PASSWORD, format!(r"^(?i-u:[a-z][a-z0-9+.-]*)://[^/@{SPACE}]*:[^/@{SPACE}]+@"));
pub fn looks_like_credential(value: &str) -> bool {
    CREDENTIAL.is_match(value) || URL_WITH_PASSWORD.is_match(trim(value)) || KEY.is_match(trim(value))
}

pattern!(FLAG, r"(?s)^--?([A-Za-z][A-Za-z0-9_-]*)(?:=(.*))?$");
/// Where a config holds what looks like a secret. Never what.
pub fn secrets_in_config(config: &Value) -> Vec<String> {
    let mut found = Vec::new();
    for (i, server) in config["servers"].as_array().into_iter().flatten().enumerate() {
        for place in ["env", "headers"] {
            let entries: Vec<(String, &Value)> = match &server[place] {
                Value::Object(all) => all.iter().map(|(name, it)| (name.clone(), it)).collect(),
                Value::Array(all) => all.iter().enumerate().map(|(n, it)| (n.to_string(), it)).collect(),
                _ => vec![],
            };
            for (name, value) in entries {
                if value
                    .as_str()
                    .is_some_and(|it| (secret_name(&name) && holds_secret(it)) || looks_like_credential(it))
                {
                    found.push(format!("servers[{i}].{place}.{name}"));
                }
            }
        }
        let args = server["args"].as_array().map(Vec::as_slice).unwrap_or_default();
        for (j, arg) in args.iter().enumerate() {
            let Some(arg) = arg.as_str() else { continue };
            let next = args.get(j + 1).and_then(Value::as_str);
            let flag = FLAG.captures(arg);
            let name = flag.as_ref().and_then(|it| it.get(1)).is_some_and(|it| secret_name(it.as_str()));
            let value = flag.as_ref().and_then(|it| it.get(2));
            if looks_like_credential(arg) || (name && value.is_some_and(|it| holds_secret(it.as_str()))) {
                found.push(format!("servers[{i}].args[{j}]"));
            } else if name
                && value.is_none()
                && next
                    .is_some_and(|it| !it.starts_with('-') && holds_secret(it) && !looks_like_credential(it))
            {
                found.push(format!("servers[{i}].args[{}]", j + 1));
            }
        }
        if let Some(text) = server["url"].as_str() {
            let secret = url::Url::parse(text).is_ok_and(|url| {
                url.password().is_some_and(|it| !it.is_empty())
                    || url.query_pairs().any(|(name, value)| secret_name(&name) && holds_secret(&value))
            });
            if looks_like_credential(text) || secret {
                found.push(format!("servers[{i}].url"));
            }
        }
    }
    found
}
