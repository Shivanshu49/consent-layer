//! Core rule 1b: what no agent may read or change through a tool, whatever the policies say
//! (packages/core/src/protected-paths.ts).
use crate::checks::tick;
use crate::js::{self, pattern, trim};
use crate::name::tokenize;
use crate::policy::{Checked, check, present, sized};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::LazyLock;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProtectedPath {
    pub path: String,
    pub label: String,
    /// Not even a directory that holds it can be read.
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub secret: Option<bool>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProtectedPaths {
    pub base_dir: String,
    pub home_dir: String,
    pub paths: Vec<ProtectedPath>,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub cli_files: Option<Vec<String>>,
}
impl ProtectedPaths {
    pub fn validate(&self) -> Checked {
        let path = |it: &str| sized(it, 1, 4096);
        check(
            path(&self.base_dir)
                && path(&self.home_dir)
                && self.paths.len() <= 50
                && self.paths.iter().all(|it| path(&it.path) && sized(&it.label, 1, 100))
                && self.cli_files.iter().flatten().count() <= 20
                && self.cli_files.iter().flatten().all(|it| path(it)),
            "protected paths: a path is too long, or there are too many",
        )
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Hit {
    pub param: String,
    pub what: String,
    /// Why it could not check every path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unchecked: Option<String>,
    /// A write with a path that it could not check: the user decides.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub review: bool,
}

const PATH_WORDS: &[&str] = &[
    "path",
    "paths",
    "file",
    "files",
    "filename",
    "filenames",
    "filepath",
    "filepaths",
    "dir",
    "dirs",
    "directory",
    "directories",
    "folder",
    "folders",
    "cwd",
    "root",
    "source",
    "sources",
    "src",
    "destination",
    "destinations",
    "dest",
    "dst",
    "target",
    "targets",
    "location",
];
const CONTEXT_WORDS: &[&str] =
    &["repo", "repos", "repository", "repositories", "cwd", "workdir", "working", "workspace", "project"];
const CONTENT_JOINED: &[&str] =
    &["edits", "oldtext", "newtext", "oldstring", "newstring", "oldstr", "newstr", "patch", "diff"];
pub const DISTINCTIVE_NAMES: &[&str] = &["approver.key", "approver.pub", "audit-checkpoints.log"];
pub const MAX_PATH_BYTES: usize = 4096;
const MAX_DEPTH: usize = 32;
const MAX_VALUES: usize = 1000;
const MAX_LINK_HOPS: usize = 40;

fn has_word(name: &str, words: &[&str]) -> bool {
    tokenize(name).iter().any(|it| words.contains(&it.as_str()))
}
pub fn is_path_name(name: &str) -> bool {
    has_word(name, PATH_WORDS)
}
/// A key whose value a write puts on a disk.
pub fn is_content_key(name: &str) -> bool {
    let tokens = tokenize(name);
    tokens.last().is_some_and(|it| it == "content" || it == "contents")
        || CONTENT_JOINED.contains(&tokens.concat().as_str())
}
fn is_config_name(name: &str) -> bool {
    name == "consent.config.json" || name == ".consent.config.json.save"
}
fn is_mcp_settings(path: &str) -> bool {
    path.ends_with("/.cursor/mcp.json") || path.ends_with("/claude_desktop_config.json")
}
pub fn holds(value: &Value) -> bool {
    match value {
        Value::String(_) => true,
        Value::Array(items) => !items.is_empty(),
        Value::Object(object) => !object.is_empty(),
        _ => false,
    }
}
fn is_invisible(c: char) -> bool {
    matches!(c, '\u{ad}' | '\u{200b}'..='\u{200f}' | '\u{2060}'..='\u{2064}' | '\u{feff}')
}
fn is_file_url(text: &str) -> bool {
    text.get(..5).is_some_and(|it| it.eq_ignore_ascii_case("file:"))
}

pattern!(SCHEME, r"(?i-u)^[a-z][a-z0-9+.-]*://");
pattern!(PATH_START, r"(?i-u)^(?:/|~(?:[/\\]|$)|\.{1,2}[/\\]|[a-z]:[/\\])");
pattern!(TILDE_USER, r"^~([A-Za-z_][A-Za-z0-9_.-]*\$?)(?:[/\\]|$)");
fn looks_like_path(value: &str, names: &[String]) -> bool {
    let value = value.replace(is_invisible, "");
    let value = trim(&value);
    if is_file_url(value) {
        return true;
    }
    if SCHEME.is_match(value) {
        return false;
    }
    if PATH_START.is_match(value) || TILDE_USER.is_match(value) {
        return true;
    }
    let normalized = js::plain_nfkc(&value.replace('\\', "/")).to_lowercase();
    if is_mcp_settings(&format!("/{normalized}")) {
        return true;
    }
    let name = js::basename(&normalized);
    name.starts_with(".env") || is_config_name(name) || names.iter().any(|it| it == name)
}

struct Values<'a> {
    names: &'a [String],
    found: Vec<(&'a str, &'a str)>,
    capped: Option<&'a str>,
}
impl<'a> Values<'a> {
    fn walk(&mut self, value: &'a Value, depth: usize, param: Option<&'a str>, top: &'a str) {
        let name = param.unwrap_or(top);
        if self.capped.is_some() {
            return;
        }
        if depth > MAX_DEPTH {
            if holds(value) {
                self.capped = Some(name);
            }
            return;
        }
        match value {
            Value::String(text) => {
                if param.is_none() && !looks_like_path(text, self.names) {
                } else if self.found.len() >= MAX_VALUES {
                    self.capped = Some(name);
                } else {
                    self.found.push((name, text));
                }
            }
            Value::Array(items) => items.iter().for_each(|it| self.walk(it, depth + 1, param, top)),
            Value::Object(object) => {
                for (key, item) in object.iter().filter(|(key, _)| !is_content_key(key)) {
                    let param = if is_path_name(key) { Some(key.as_str()) } else { param };
                    self.walk(item, depth + 1, param, top);
                }
            }
            _ => {}
        }
    }
}

/// One Unicode form, no invisible characters, `/` between the parts, small letters.
fn fold(path: &str) -> String {
    js::plain_nfkc(path)
        .replace(is_invisible, "")
        .replace('\\', "/")
        .to_lowercase()
        .split('/')
        // Windows leaves dots and spaces at the end out.
        .map(|part| if part.bytes().all(|b| b == b'.') { part } else { part.trim_end_matches(['.', ' ']) })
        .collect::<Vec<_>>()
        .join("/")
}

static HOMES: LazyLock<HashMap<String, String>> = LazyLock::new(|| {
    let text = crate::files::open("/etc/passwd")
        .and_then(|file| crate::files::read_open(&file, 16 * 1024 * 1024))
        .unwrap_or_default();
    text.lines()
        .filter_map(|line| {
            let fields: Vec<_> = line.split(':').collect();
            let (user, home) = (fields[0], *fields.get(5)?);
            (!user.is_empty() && !home.is_empty()).then(|| (user.to_owned(), home.to_owned()))
        })
        .collect()
});
static USER: LazyLock<Option<String>> =
    LazyLock::new(|| Some(nix::unistd::User::from_uid(nix::unistd::getuid()).ok()??.name));

/// What `~` or `~name` can stand for: as written, yours if it is you, that user's home, and a
/// folder beside yours.
pub fn expand_home(path: &str, home: &str) -> Vec<String> {
    if path == "~" || path.starts_with("~/") || path.starts_with("~\\") {
        return vec![format!("{home}{}", &path[1..])];
    }
    let Some(user) = TILDE_USER.captures(path).and_then(|it| it.get(1)) else {
        return vec![path.to_owned()];
    };
    let rest = &path[user.end()..];
    let user = user.as_str();
    let mut homes = js::Notes::default();
    if USER.as_deref() == Some(user) {
        homes.add(home.to_owned());
    }
    if let Some(known) = HOMES.get(user) {
        homes.add(known.clone());
    }
    homes.add(js::resolve(&[js::dirname(&js::resolve(&[home])), user]));
    std::iter::once(path.to_owned()).chain(homes.0.iter().map(|it| format!("{it}{rest}"))).collect()
}

struct Target {
    path: String,
    label: String,
    secret: bool,
}
#[derive(Clone)]
enum Reachable {
    Paths(Vec<String>, Option<&'static str>),
    Refuse(&'static str),
}
/// Protected paths of one check. The number says which list it is, for what is remembered about it.
#[derive(Clone, Copy)]
pub struct List<'a> {
    pub id: u8,
    pub paths: &'a [ProtectedPath],
}
/// What one check found out, so that it asks the disk once for each folder.
#[derive(Default)]
pub struct Lookups {
    targets: HashMap<(u8, String), Rc<Vec<Target>>>,
    /// Where a link goes, "" if it is no link, nothing if it is not there.
    links: HashMap<String, Option<String>>,
    reachable: HashMap<(String, String), Reachable>,
}

pattern!(PROCESS_RELATIVE, r"^/proc/[^/]+(?:/task/[^/]+)?/(?:cwd|root|fd|map_files)(?:/|$)");
impl Lookups {
    /// Where the kernel goes: each link is followed before a `..` after it counts.
    fn real(&mut self, path: &str) -> Result<String, &'static str> {
        let mut pending: Vec<String> = path.split('/').rev().map(str::to_owned).collect();
        let mut out: Vec<String> = Vec::new(); // `/a`, `/a/b`, ...
        let mut missing = usize::MAX;
        let mut hops = 0;
        while let Some(part) = pending.pop() {
            tick();
            if part.is_empty() || part == "." {
                continue;
            }
            if part == ".." {
                out.pop();
                if out.len() <= missing {
                    missing = usize::MAX;
                }
                continue;
            }
            let here = format!("{}/{part}", out.last().map_or("", String::as_str));
            out.push(here.clone());
            if here.starts_with("/proc/") && PROCESS_RELATIVE.is_match(&here) {
                return Err("a /proc path that depends on the process");
            }
            if missing != usize::MAX && out.len() - 1 > missing {
                continue;
            }
            let link = self.links.entry(here).or_insert_with_key(|here| {
                let stat = std::fs::symlink_metadata(here).ok()?;
                if stat.is_symlink() {
                    Some(std::fs::read_link(here).ok()?.to_string_lossy().into_owned())
                } else {
                    Some(String::new())
                }
            });
            match link.as_deref() {
                None => missing = out.len() - 1,
                Some("") => {}
                Some(link) => {
                    hops += 1;
                    if hops > MAX_LINK_HOPS {
                        return Err("more than 40 symbolic links");
                    }
                    if link.starts_with('/') {
                        out.clear();
                    } else {
                        out.pop();
                    }
                    pending.extend(link.split('/').rev().map(str::to_owned));
                }
            }
        }
        Ok(out.pop().unwrap_or_else(|| "/".into()))
    }

    fn reachable(&mut self, value: &str, base: &str, home: &str) -> Reachable {
        let key = (base.to_owned(), value.to_owned());
        if let Some(known) = self.reachable.get(&key) {
            return known.clone();
        }
        let found = self.work_out(value, base, home);
        self.reachable.insert(key, found.clone());
        found
    }
    fn work_out(&mut self, value: &str, base: &str, home: &str) -> Reachable {
        let raw = value.replace(is_invisible, "");
        let mut forms = js::Notes::default();
        for form in [raw.clone(), trim(&raw).to_owned(), raw.replace('\\', "/")] {
            forms.add(form);
        }
        let mut out = js::Notes::default();
        let mut unresolved = None;
        for mut form in forms.0 {
            if is_file_url(trim(&form)) {
                match file_url_path(trim(&form)) {
                    Some(path) => form = path,
                    None => {
                        return Reachable::Refuse(
                            "a file: URL with a host or an encoded separator, or one that cannot be read",
                        );
                    }
                }
            }
            for expanded in expand_home(&form, home) {
                let lexical = js::resolve(&[base, &expanded]);
                out.add(lexical.clone());
                let written = if expanded.starts_with('/') { expanded } else { format!("{base}/{expanded}") };
                let mut starts = vec![lexical];
                if starts[0] != written {
                    starts.push(written);
                }
                for start in starts {
                    match self.real(&start) {
                        Ok(path) => out.add(path),
                        Err(why) => unresolved = unresolved.or(Some(why)),
                    }
                }
            }
        }
        Reachable::Paths(out.0, unresolved)
    }

    /// Each absolute path that a value can lead to.
    pub fn forms(&mut self, value: &str, base: &str, home: &str) -> Vec<String> {
        match self.reachable(value, base, home) {
            Reachable::Paths(paths, _) => paths,
            Reachable::Refuse(_) => vec![],
        }
    }

    fn targets(&mut self, list: List, base: &str) -> Rc<Vec<Target>> {
        let key = (list.id, base.to_owned());
        if let Some(known) = self.targets.get(&key) {
            return known.clone();
        }
        let mut targets = vec![];
        for it in list.paths {
            let absolute = js::resolve(&[base, &it.path]);
            let real = self.real(&absolute).unwrap_or_else(|_| absolute.clone());
            let mut both = js::Notes::default();
            both.add(absolute);
            both.add(real);
            targets.extend(both.0.iter().map(|path| Target {
                path: fold(path),
                label: it.label.clone(),
                secret: it.secret == Some(true),
            }));
        }
        let targets = Rc::new(targets);
        self.targets.insert(key, targets.clone());
        targets
    }

    /// Where one value leads.
    pub fn reach(&mut self, value: &str, base: &str, home: &str, list: List) -> Reach {
        let (paths, unresolved) = match self.reachable(value, base, home) {
            Reachable::Refuse(why) => return Reach { refuse: Some(why), ..Reach::default() },
            Reachable::Paths(paths, unresolved) => (paths, unresolved),
        };
        let inside = |what: &str| Reach { inside: Some(what.to_owned()), ..Reach::default() };
        let within = |path: &str, dir: &str| js::below(path, dir).is_some();
        let targets = self.targets(list, base);
        let mut holds: Option<(String, bool)> = None;
        for path in paths {
            tick();
            let folded = fold(&path);
            if folded.split('/').any(|part| part.starts_with(".env")) {
                return inside("a .env file");
            }
            if is_config_name(folded.rsplit('/').next().unwrap_or_default()) {
                return inside("a Consent Layer config file");
            }
            if is_mcp_settings(&folded) {
                return inside("an MCP client settings file");
            }
            for target in targets.iter() {
                if within(&folded, &target.path) {
                    return inside(&target.label);
                }
                let better = holds.as_ref().is_none_or(|(_, secret)| target.secret && !secret);
                if better && within(&target.path, &folded) {
                    holds = Some((format!("a directory that holds {}", target.label), target.secret));
                }
            }
        }
        Reach { holds, unresolved, ..Reach::default() }
    }
}
#[derive(Clone, Default)]
pub struct Reach {
    /// It is a protected path, or it is in one.
    pub inside: Option<String>,
    /// It is a directory that holds one, and whether that one is secret.
    pub holds: Option<(String, bool)>,
    pub refuse: Option<&'static str>,
    pub unresolved: Option<&'static str>,
}

fn file_url_path(value: &str) -> Option<String> {
    let rest = value.get(5..)?;
    let lower = value.to_ascii_lowercase();
    if !(rest.starts_with("///") || (rest.starts_with('/') && !rest.starts_with("//")))
        || lower.contains("%2f")
        || lower.contains("%5c")
    {
        return None;
    }
    let url = url::Url::parse(value).ok()?;
    if url.scheme() != "file" || url.host_str().is_some_and(|it| !it.is_empty()) {
        return None;
    }
    js::percent_decode(url.path())
}

/// The first path that is protected. What it could not check comes last.
pub fn find_protected(params: &Value, spec: &ProtectedPaths, risk: u8, lookups: &mut Lookups) -> Option<Hit> {
    let names: Vec<String> = spec
        .paths
        .iter()
        .map(|it| js::basename(&it.path).to_lowercase())
        .filter(|name| !js::extname(name).is_empty())
        .collect();
    let mut values = Values { names: &names, found: vec![], capped: None };
    match params {
        Value::Object(object) => {
            for (key, item) in object.iter().filter(|(key, _)| !is_content_key(key)) {
                values.walk(item, 1, is_path_name(key).then_some(key), key);
            }
        }
        other => values.walk(other, 0, None, "(params)"),
    }
    let hit = |param: &str, what: &str, unchecked: Option<&str>, review: bool| {
        Some(Hit { param: param.into(), what: what.into(), unchecked: unchecked.map(Into::into), review })
    };
    let list = List { id: 0, paths: &spec.paths };
    let mut unchecked: Option<(&str, &str)> = None;
    let mut seen: HashMap<&str, Reach> = HashMap::new();
    for (param, value) in values.found {
        if value.len() > MAX_PATH_BYTES {
            unchecked = unchecked.or(Some((param, "one is longer than 4,096 bytes")));
            continue;
        }
        let bare = value.replace(is_invisible, "");
        let bare = trim(&bare).to_lowercase();
        if DISTINCTIVE_NAMES.contains(&bare.as_str())
            && let Some(named) = spec.paths.iter().find(|it| js::basename(&it.path).to_lowercase() == bare)
        {
            return hit(param, &named.label, None, false);
        }
        let reach =
            seen.entry(value).or_insert_with(|| lookups.reach(value, &spec.base_dir, &spec.home_dir, list));
        if let Some(why) = reach.refuse {
            return hit(param, "", Some(why), false);
        }
        if let Some(what) = &reach.inside {
            return hit(param, what, None, false);
        }
        if let Some((what, secret)) = &reach.holds
            && (*secret || (risk >= 1 && !has_word(param, CONTEXT_WORDS)))
        {
            return hit(param, what, None, false);
        }
        unchecked = unchecked.or(reach.unresolved.map(|why| (param, why)));
    }
    if let Some(param) = values.capped {
        return hit(param, "", Some("more than 1,000, or nested deeper than 32"), false);
    }
    unchecked.and_then(|(param, why)| hit(param, "", Some(why), risk >= 1))
}
