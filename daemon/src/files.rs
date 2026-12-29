//! Reads files that a tool call can name, or that hold a secret (packages/core/src/read-bounded.ts
//! and own-package.ts).
use crate::js::{self, pattern};
use serde_json::Value;
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{Error, ErrorKind, Read, Result};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};

pub const MAX_BYTES: u64 = 1024 * 1024;

/// Opened once, and without waiting for whoever writes to a pipe.
pub fn open(path: &str) -> Result<File> {
    OpenOptions::new().read(true).custom_flags(nix::fcntl::OFlag::O_NONBLOCK.bits()).open(path)
}
/// A regular file of at most `limit` bytes, and not more than it says that it has: files in /proc
/// say 0 bytes, and some never end.
pub fn read_open(mut file: &File, limit: u64) -> Result<String> {
    let no = |what: String| Err(Error::new(ErrorKind::InvalidData, what));
    let stat = file.metadata()?;
    if !stat.is_file() {
        return no("not a regular file".into());
    }
    if stat.len() > limit {
        return no(format!("larger than {limit} bytes"));
    }
    let mut bytes = Vec::with_capacity(stat.len() as usize + 1);
    Read::by_ref(&mut file).take(stat.len() + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > stat.len() {
        return no("holds more than its size says".into());
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}
pub fn read(path: &str) -> Result<String> {
    read_open(&open(path)?, MAX_BYTES)
}

const MAX_PARENTS: usize = 32;
/// How many folders one call may look in. After that the answer is "could not read".
pub const MAX_LOOKUPS: usize = 2000;
/// The name in a package.json, nothing if there is none, or an error if nobody can read it.
type Name = std::result::Result<Option<String>, ()>;
#[derive(Default)]
pub struct Packages(HashMap<String, Name>);

pattern!(OURS, r"(?i-u)^(?:@consent-layer/|consent-layer$)");
pattern!(OWN_PLACE, r"^(?:$|(?:(?i-u:packages|apps)[\\/][^\\/]+[\\/])?(?i-u:dist)(?:[\\/]|$))");

impl Packages {
    pub fn name(&mut self, folder: &str) -> Name {
        if let Some(known) = self.0.get(folder) {
            return known.clone();
        }
        if self.0.len() >= MAX_LOOKUPS {
            return Err(());
        }
        let name = match read(&format!("{folder}/package.json")) {
            Ok(text) => match serde_json::from_str(text.trim_start_matches('\u{feff}')) {
                Ok(Value::Object(it)) => match it.get("name") {
                    None => Ok(None),
                    Some(Value::String(name)) => Ok(Some(name.clone())),
                    Some(_) => Err(()),
                },
                _ => Err(()),
            },
            Err(err) => match err.raw_os_error().map(nix::errno::Errno::from_raw) {
                Some(
                    nix::errno::Errno::ENOENT | nix::errno::Errno::ENOTDIR | nix::errno::Errno::ENAMETOOLONG,
                ) => Ok(None),
                _ => Err(()),
            },
        };
        self.0.insert(folder.to_owned(), name.clone());
        name
    }

    /// Whether a path is Consent Layer's own code, wherever it is installed. Nothing: we cannot tell.
    pub fn is_own_code(&mut self, path: &str) -> Option<bool> {
        let (mut unread, mut named) = (false, false);
        let mut folder = path;
        for _ in 0..=MAX_PARENTS {
            let in_place = js::below(path, folder).is_some_and(|it| OWN_PLACE.is_match(it));
            match self.name(folder) {
                Ok(Some(name)) => {
                    if in_place && OURS.is_match(&name) {
                        return Some(true);
                    }
                    named = true;
                }
                Ok(None) => {}
                Err(()) => unread |= !named || in_place,
            }
            let parent = js::dirname(folder);
            if parent == folder {
                return if unread { None } else { Some(false) };
            }
            folder = parent;
        }
        if unread || !named { None } else { Some(false) }
    }
}

/// Replaces a file as a whole. Only you can read it.
pub fn replace(path: &str, text: &str) -> Result<()> {
    use std::io::Write;
    let dir = js::dirname(path);
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    let next = format!(
        "{dir}/.{}.{}.{}.tmp",
        js::basename(path),
        std::process::id(),
        js::hex(crate::api::random::<6>())
    );
    let write = || {
        let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&next)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        std::fs::rename(&next, path)
    };
    write().inspect_err(|_| {
        let _ = std::fs::remove_file(&next);
    })
}
