//! Tokens of your tool servers in one encrypted file, with its key in the keychain of the system
//! (macOS Keychain, or the Secret Service on Linux: GNOME Keyring or KWallet). Without a keychain
//! there is no vault: a key beside the file would protect nothing.
use crate::api::{random, ulid};
use crate::files;
use crate::js;
use crate::keys::{self, Env};
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use nix::fcntl::{Flock, FlockArg};
use nix::sys::termios::{LocalFlags, SetArg, Termios, tcgetattr, tcsetattr};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{IsTerminal, Read, Write};
use std::process::ExitCode;

pub const FILE: &str = "vault.json";
const SERVICE: &str = "consent-layer";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Sealed {
    nonce: String,
    data: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Stored {
    version: u8,
    /// Names the key in the keychain, so that two vaults never share one.
    id: String,
    tokens: BTreeMap<String, Sealed>,
}
pub struct Vault {
    path: String,
    stored: Stored,
}

/// The name is part of what is signed: nobody can give one server the token of another one.
fn seal(key: &[u8], id: &str, name: &str, token: &str) -> Result<Sealed, String> {
    let nonce = random::<12>();
    let data = cipher(key)?
        .encrypt(&Nonce::from(nonce), Payload { msg: token.as_bytes(), aad: about(id, name).as_bytes() })
        .map_err(|_| "cannot encrypt")?;
    Ok(Sealed { nonce: js::base64url(&nonce), data: js::base64url(&data) })
}
fn open(key: &[u8], id: &str, name: &str, sealed: &Sealed) -> Result<String, String> {
    let nonce: [u8; 12] = js::from_base64(&sealed.nonce).try_into().map_err(|_| "damaged")?;
    let data = js::from_base64(&sealed.data);
    let text = cipher(key)?
        .decrypt(&Nonce::from(nonce), Payload { msg: &data, aad: about(id, name).as_bytes() })
        .map_err(|_| "it was changed, or the key in the keychain is another one")?;
    String::from_utf8(text).map_err(|_| "not text".into())
}
fn about(id: &str, name: &str) -> String {
    format!("consent-layer/vault/v1\n{id}\n{name}")
}
fn cipher(key: &[u8]) -> Result<Aes256Gcm, String> {
    Aes256Gcm::new_from_slice(key).map_err(|_| "the key in the keychain has another length".into())
}
fn entry(id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, &format!("vault-{id}")).map_err(no_keychain)
}
fn no_keychain(err: keyring::Error) -> String {
    match err {
        keyring::Error::NoEntry => {
            "the keychain has no key for this vault. Delete the vault file, then set the tokens again".into()
        }
        err => format!(
            "the keychain of the system does not answer ({err}). Unlock it, or use a chmod 600 file (\"file\" in place of \"vault\")"
        ),
    }
}

impl Vault {
    pub fn load(env: Env, home: &str) -> Result<Self, String> {
        let path = format!("{}/{FILE}", keys::key_directory(env, home));
        if std::fs::symlink_metadata(&path).is_err_and(|err| err.kind() == std::io::ErrorKind::NotFound) {
            let stored = Stored { version: 1, id: ulid(), tokens: BTreeMap::new() };
            return Ok(Self { path, stored });
        }
        let text = keys::read_secret_file("the vault", &path)?;
        let stored: Stored =
            serde_json::from_str(&text).map_err(|_| format!("the vault: {path} is damaged"))?;
        if stored.version != 1 || !crate::api::is_ulid(&stored.id) {
            return Err(format!("the vault: {path} is from another version"));
        }
        Ok(Self { path, stored })
    }
    /// The vault as it is now, for a change. While the lock lives, no other command changes it.
    fn locked(env: Env, home: &str) -> Result<(Self, Flock<File>), String> {
        let dir = keys::key_directory(env, home);
        let lock = File::open(&dir)
            .map_err(|err| err.to_string())
            .and_then(|it| Flock::lock(it, FlockArg::LockExclusive).map_err(|(_, err)| err.to_string()))
            .map_err(|err| format!("the vault: cannot lock {dir}: {err}"))?;
        Ok((Self::load(env, home)?, lock))
    }
    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.stored.tokens.keys().map(String::as_str)
    }
    pub fn token(&self, name: &str) -> Result<String, String> {
        let sealed = self.stored.tokens.get(name).ok_or_else(|| {
            format!("the vault has no token \"{name}\". Run consent-layer-daemon vault set {name}")
        })?;
        let key = entry(&self.stored.id)?.get_secret().map_err(no_keychain)?;
        open(&key, &self.stored.id, name, sealed).map_err(|why| format!("the vault: \"{name}\": {why}"))
    }
    pub fn set(&mut self, name: &str, token: &str) -> Result<(), String> {
        let entry = entry(&self.stored.id)?;
        let key = if self.stored.tokens.is_empty() {
            // The first token: a new key, read back, because some keychains forget it.
            let key = random::<32>();
            entry.set_secret(&key).map_err(no_keychain)?;
            entry.get_secret().ok().filter(|it| it[..] == key).ok_or("the keychain did not keep the key")?
        } else {
            entry.get_secret().map_err(no_keychain)?
        };
        let sealed = seal(&key, &self.stored.id, name, token)?;
        self.stored.tokens.insert(name.into(), sealed);
        self.save()
    }
    /// False if there was none. With the last token, the key goes too.
    pub fn remove(&mut self, name: &str) -> Result<bool, String> {
        if self.stored.tokens.remove(name).is_none() {
            return Ok(false);
        }
        self.save()?;
        if self.stored.tokens.is_empty() {
            match entry(&self.stored.id)?.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => {}
                Err(err) => return Err(no_keychain(err)),
            }
        }
        Ok(true)
    }
    fn save(&self) -> Result<(), String> {
        let text = serde_json::to_string_pretty(&self.stored).map_err(|err| err.to_string())?;
        files::replace(&self.path, &(text + "\n"))
            .map_err(|err| format!("the vault: cannot write {}: {err}", self.path))
    }
}

/// `vault set|list|remove`. It never prints a token.
pub fn main(args: &[&str]) -> ExitCode {
    let env = |name: &str| std::env::var(name).ok();
    let work = || {
        let home = crate::home();
        let vault = Vault::load(&env, &home)?;
        match *args {
            ["list"] => {
                vault.names().for_each(|it| println!("{it}"));
                if vault.stored.tokens.is_empty() {
                    println!("The vault is empty.");
                }
                Ok(())
            }
            ["set", name] => {
                if !keys::is_token_name(name) {
                    return Err(
                        "a name has letters, digits, '.', '_' and '-', such as github.token".to_owned()
                    );
                }
                let known = vault.stored.tokens.contains_key(name);
                if known && !typed("replace", &format!("The vault has a token \"{name}\" already."))? {
                    return Ok(());
                }
                let token =
                    hidden(&format!("Paste the token \"{name}\", then press Enter. It is not shown: "))?;
                // Another terminal can have changed it while this one asked.
                let (mut vault, _lock) = Vault::locked(&env, &home)?;
                if !known && vault.stored.tokens.contains_key(name) {
                    return Err(format!("another command just saved a token \"{name}\""));
                }
                vault.set(name, &token)?;
                println!("Saved. Name it in the config: {{ \"vault\": \"{name}\" }}");
                Ok(())
            }
            ["remove", name] if vault.stored.tokens.contains_key(name) => {
                if typed("remove", &format!("This deletes the token \"{name}\" from the vault."))? {
                    let (mut vault, _lock) = Vault::locked(&env, &home)?;
                    vault.remove(name)?;
                    println!("Removed.");
                }
                Ok(())
            }
            ["remove", _] => Err("the vault has no token with that name".into()),
            _ => Err("use vault set <name>, vault list or vault remove <name>".into()),
        }
    };
    match work() {
        Ok(()) => ExitCode::SUCCESS,
        Err(why) if why == STOPPED => ExitCode::from(130),
        Err(why) => {
            eprintln!("Nothing changed: {why}");
            ExitCode::FAILURE
        }
    }
}

const STOPPED: &str = "stopped";
/// The terminal as it was, whatever happens.
struct Terminal(Termios);
impl Drop for Terminal {
    fn drop(&mut self) {
        let _ = tcsetattr(std::io::stdin(), SetArg::TCSAFLUSH, &self.0);
    }
}
/// One line from the terminal, which does not show it. Ctrl-C and Ctrl-D stop.
fn hidden(question: &str) -> Result<String, String> {
    let before = tcgetattr(std::io::stdin()).map_err(|_| "this needs a terminal")?;
    let mut quiet = before.clone();
    quiet.local_flags &= !(LocalFlags::ECHO | LocalFlags::ICANON | LocalFlags::ISIG);
    tcsetattr(std::io::stdin(), SetArg::TCSAFLUSH, &quiet).map_err(|err| err.to_string())?;
    ends_with(before.clone());
    let _before = Terminal(before);
    let line = read_line(question)?;
    match js::trim(&line) {
        "" => Err("no token".into()),
        token if token.chars().any(|c| c.is_control()) => {
            Err("a token is one line without control characters".into())
        }
        token => Ok(token.into()),
    }
}
/// A signal that ends this program gives the terminal back first.
fn ends_with(before: Termios) {
    use tokio::signal::unix::{SignalKind, signal};
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build();
        let Ok(runtime) = runtime else { return };
        runtime.block_on(async {
            let kinds = (signal(SignalKind::terminate()), signal(SignalKind::hangup()));
            let (Ok(mut end), Ok(mut gone)) = kinds else { return };
            tokio::select! {
                _ = end.recv() => {}
                _ = gone.recv() => {}
            }
            drop(Terminal(before));
            std::process::exit(143);
        });
    });
}
fn typed(word: &str, about: &str) -> Result<bool, String> {
    if !std::io::stdin().is_terminal() {
        return Err("this needs a terminal".into());
    }
    let said = read_line(&format!("{about}\nType {word} to go on: "))?;
    let same = js::trim(&said) == word;
    if !same {
        println!("Nothing changed.");
    }
    Ok(same)
}
fn read_line(question: &str) -> Result<String, String> {
    print!("{question}");
    std::io::stdout().flush().map_err(|err| err.to_string())?;
    let mut line = Vec::new();
    // Byte by byte, and nothing after the end of the line: that is for the next question.
    for byte in std::io::stdin().lock().bytes() {
        match byte.map_err(|err| err.to_string())? {
            b'\n' | b'\r' => {
                println!();
                return String::from_utf8(line).map_err(|_| "that is not text".into());
            }
            3 | 4 => break,
            8 | 127 => {
                line.pop();
            }
            byte if line.len() < 10_000 => line.push(byte),
            _ => return Err("that is too long".into()),
        }
    }
    println!();
    Err(STOPPED.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_token_opens_only_with_its_key_and_its_name() {
        let (key, other) = ([7; 32], [8; 32]);
        let mut sealed = seal(&key, "id", "github.token", "s3cret").unwrap();
        assert_eq!(open(&key, "id", "github.token", &sealed).unwrap(), "s3cret");
        assert!(open(&other, "id", "github.token", &sealed).is_err());
        assert!(open(&key, "id", "slack.token", &sealed).is_err());
        assert!(open(&key, "other", "github.token", &sealed).is_err());
        assert_ne!(sealed.data, seal(&key, "id", "github.token", "s3cret").unwrap().data);
        sealed.data.replace_range(..1, if sealed.data.starts_with('A') { "B" } else { "A" });
        assert!(open(&key, "id", "github.token", &sealed).is_err());
    }
}
