//! Core rule 1c: a net for commands that reach Consent Layer itself
//! (packages/core/src/protected-commands.ts, which explains each part). The rule is frozen: change
//! it there first.
use crate::checks::{CommandCheck, CommandHit, tick};
use crate::files::{MAX_LOOKUPS, Packages};
use crate::js::{self, Notes, Object, basename, is_space, is_word, pattern, trim, words};
use crate::name::{runs_commands, tokenize};
use crate::paths::{
    DISTINCTIVE_NAMES, List, Lookups, MAX_PATH_BYTES, ProtectedPath, ProtectedPaths, expand_home, holds,
    is_path_name,
};
use crate::shell::{
    self, BadPattern, Expanded, Glob, MAX_SCAN, RUNTIMES, blobs, command_of, expand_all, expand_words,
    has_pattern, unescape,
};
use serde_json::Value;
use std::os::unix::fs::PermissionsExt;

const MAX_DEPTH: usize = 4;
const MAX_STRINGS: usize = 200;
const MAX_PATH_TOKENS: usize = 200;
const MAX_TOTAL_SCAN: usize = 2 * 1024 * 1024;
const MAX_DIRS: usize = 16;
const COMMAND_PARAM: &[&str] = &[
    "command",
    "commands",
    "cmd",
    "cmds",
    "cmdline",
    "script",
    "scripts",
    "args",
    "argv",
    "argument",
    "arguments",
    "shell",
    "exec",
];
const ARGS_PARAM: &[&str] = &["args", "argv", "argument", "arguments"];
const COMMAND_LISTS: &[&str] = &["commands", "cmds", "scripts"];
const CWD_PARAM: &[&str] = &["cwd", "workdir", "workingdirectory"];
const CLI_NAMES: &[&str] =
    &["approve", "enroll", "passkeys", "consent-setup", "consent-migrate", "consent-layer"];
const API_FILES: &[&str] = &[
    "approve",
    "enroll",
    "passkeys",
    "consent-setup",
    "consent-migrate",
    "setup",
    "approve.js",
    "enroll.js",
    "passkeys.js",
    "consent-setup.js",
    "consent-migrate.js",
    "setup.js",
];
/// By package: its name, what its folder is called, and the files in its `dist`.
const CLI_PACKAGES: [(&str, &[&str], &[&str]); 2] = [
    ("@consent-layer/api", &["api"], API_FILES),
    ("consent-layer", &["consent-layer", "cli"], &["consent-layer.mjs"]),
];
const PLACES: &str = "apps/api/dist/(?:approve|enroll|passkeys|consent-setup|consent-migrate)";
pattern!(CLI_PLACE, format!(r"(?:^|/)(?:{PLACES}(?:\.js)?|consent-layer\.mjs)$"));
pattern!(CLI_IN_TEXT, format!(r"{PLACES}\.js|consent-layer\.mjs"));
const SEARCHES: &[&str] = &["grep", "egrep", "fgrep", "rg", "ag", "ack"];
const GIT_READS: &[&str] = &["log", "grep", "show", "diff", "blame", "commit", "status"];
const RUNS_LATER: &[&str] = &[
    ".gitconfig",
    "package.json",
    "makefile",
    "gnumakefile",
    ".bashrc",
    ".bash_profile",
    ".bash_login",
    ".bash_logout",
    ".profile",
    ".zshrc",
    ".zprofile",
    ".zshenv",
    ".zlogin",
    ".zlogout",
    ".kshrc",
    ".cshrc",
    ".tcshrc",
    "config.fish",
];
const READERS: &[&str] = &[
    "cat",
    "head",
    "tail",
    "less",
    "more",
    "bat",
    "batcat",
    "nl",
    "wc",
    "file",
    "stat",
    "ls",
    "diff",
    "cmp",
    "md5sum",
    "sha1sum",
    "sha256sum",
    "sha512sum",
    "od",
    "hexdump",
    "strings",
    "du",
];
pattern!(CLI_SCRIPT, r"consent:[a-z]");
pattern!(KEY_HELPERS, r"signservicetoken|approversecretfile|readkeyfile");
const RUNS_CLI: &str = "runs a Consent Layer command";
const KEYS_USED: &str = "uses Consent Layer's key helpers";
const CONFIG_USED: &str = "uses a Consent Layer config file";
const LOADS_OWN_CODE: &str = "loads Consent Layer's own code";
const TOO_MUCH: &str = "couldn't check every value (too much text)";
const BAD_PATTERN: &str = "has a pattern Consent Layer couldn't read";
const LONG_PATH: &str = "has a path longer than 4,096 bytes, so Consent Layer did not check it";
const UNREAD_PACKAGE: &str = "has a file whose package.json Consent Layer couldn't read";

fn last_word(name: &str) -> String {
    tokenize(name).pop().unwrap_or_default()
}
fn is(word: &str, list: &[&str]) -> bool {
    list.contains(&word)
}
fn too_long(path: &str) -> bool {
    path.len() > MAX_PATH_BYTES
}

pattern!(OPERATOR, r"^[;&|<>]+$");
pattern!(OPTION, r"^-[A-Za-z0-9_-]+=");
/// One argument, as a shell needs it to be plain text.
fn quoted(arg: &str) -> String {
    let special = |c: char| is_space(c) || ";&|<>()\"'`\\$".contains(c);
    if js::len(arg) > MAX_SCAN || OPERATOR.is_match(arg) || !arg.contains(special) {
        return arg.to_owned();
    }
    let (option, rest) = arg.split_at(OPTION.find(arg).map_or(0, |it| it.end()));
    if !rest.contains('\'') {
        return format!("{option}'{rest}'");
    }
    let mut out = format!("{option}\"");
    let mut chars = rest.chars().peekable();
    while let Some(c) = chars.next() {
        let counts = c == '\\' && matches!(chars.peek(), None | Some('"' | '\\' | '$' | '`' | '\n'));
        if matches!(c, '"' | '$' | '`') || counts {
            out.push('\\');
        }
        out.push(c);
    }
    out + "\""
}

struct Part {
    param: String,
    words: Vec<String>,
    /// One text, and so a command line already.
    text: bool,
}
/// The line that a command and its arguments make. It ends once it is too long to read.
fn command_line(parts: &[&Part]) -> String {
    let mut line = String::new();
    let mut size = 0;
    for part in parts {
        for word in &part.words {
            let word = as_read(word);
            let word = if part.text { word } else { quoted(&word) };
            size += 1 + js::len(&word);
            line.push(' ');
            line.push_str(&word);
            if size > MAX_SCAN {
                return line;
            }
        }
    }
    trim(&line).to_owned()
}

#[derive(Default)]
struct Walk {
    /// The param at the top, the text, and whether it stands under a name for paths.
    values: Vec<(String, String, bool)>,
    capped: Notes,
    /// Commands, and the arguments beside them.
    lines: Vec<(Vec<Part>, Vec<Part>)>,
    cwds: Vec<(String, String)>,
}
impl Walk {
    fn visit(&mut self, value: &Value, depth: usize, param: &str, is_path: bool, words: &mut Vec<String>) {
        if !holds(value) {
            return;
        }
        if depth > MAX_DEPTH || self.values.len() >= MAX_STRINGS {
            return self.capped.add(param.to_owned());
        }
        match value {
            Value::String(text) => {
                self.values.push((param.to_owned(), text.clone(), is_path));
                words.push(text.clone());
            }
            Value::Array(items) => {
                items.iter().for_each(|it| self.visit(it, depth + 1, param, is_path, words));
            }
            Value::Object(object) => self.entries(object, depth + 1, Some(param)),
            _ => {}
        }
    }
    fn entries(&mut self, object: &Object, depth: usize, top: Option<&str>) {
        let (mut commands, mut args) = (vec![], vec![]);
        for (key, item) in object {
            let param = top.unwrap_or(key);
            if top.is_some() {
                self.visit(&Value::from(key.as_str()), depth, param, false, &mut vec![]);
            }
            let mut words = vec![];
            self.visit(item, depth, param, is_path_name(key), &mut words);
            words.retain(|it| !it.is_empty());
            if words.is_empty() {
                continue;
            }
            let part = Part { param: param.to_owned(), words, text: item.is_string() };
            let name = tokenize(key);
            let last = name.last().map_or("", String::as_str);
            if is(last, ARGS_PARAM) {
                args.push(part);
            } else if is(last, COMMAND_LISTS) && item.is_array() {
            } else if is(last, COMMAND_PARAM) {
                commands.push(part);
            } else if let Some(dir) = item.as_str().filter(|_| is(&name.concat(), CWD_PARAM)) {
                self.cwds.push((param.to_owned(), dir.to_owned()));
            }
        }
        if !commands.is_empty() || !args.is_empty() {
            self.lines.push((commands, args));
        }
    }
}

pattern!(FORMAT, r"\p{Cf}");
fn clean(text: &str) -> String {
    if text.is_ascii() {
        return text.to_owned();
    }
    FORMAT.replace_all(&js::plain_nfkc(text), "").into_owned()
}
fn join_lines(text: &str) -> String {
    text.replace("\\\r\n", "").replace("\\\n", "")
}
fn as_read(text: &str) -> String {
    if js::len(text) > MAX_SCAN { text.to_owned() } else { join_lines(&clean(text)) }
}
fn with_home(text: &str, home: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = rest.find('$') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let plain = rest.strip_prefix("$HOME").filter(|it| !it.starts_with(is_word));
        match rest.strip_prefix("${HOME}").or(plain) {
            Some(after) => {
                out.push_str(home);
                rest = after;
            }
            None => {
                out.push('$');
                rest = &rest[1..];
            }
        }
    }
    out + rest
}
/// Escapes decoded, no quotes, and `$HOME`, `~` and `~name` as the folders that they are.
fn decoded(text: &str, home: Option<&str>) -> String {
    let text = unescape(text).replace(['\'', '"', '`'], "");
    let Some(home) = home else { return text };
    let mut text = with_home(&text, home);
    // First `~name`, then `~`.
    for named in [true, false] {
        let mut out = String::with_capacity(text.len());
        let mut from = 0;
        for (at, _) in text.match_indices('~') {
            let before = text[..at].chars().next_back();
            if at < from || !before.is_none_or(|c| is_space(c) || "=:;|&(>".contains(c)) {
                continue;
            }
            let rest = &text[at + 1..];
            let starts = rest.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_');
            let len = match named {
                true if starts => {
                    rest.find(|c: char| !is_word(c) && c != '.' && c != '-').unwrap_or(rest.len())
                }
                true => continue,
                false => 0,
            };
            if !rest[len..].chars().next().is_none_or(|c| c == '/' || is_space(c)) {
                continue;
            }
            let word = &text[at..at + 1 + len];
            out.push_str(&text[from..at]);
            match named {
                true => out.push_str(expand_home(word, home).get(1).map_or(word, String::as_str)),
                false => out.push_str(home),
            }
            from = at + 1 + len;
        }
        out.push_str(&text[from..]);
        text = out;
    }
    text
}

fn is_path_like(token: &str) -> bool {
    token.contains(['/', '\\']) || token.starts_with(['~', '.'])
}
/// Whether a pattern matches `target`, or something in it.
fn glob_reaches(segments: &[&str], target: &str) -> Result<bool, BadPattern> {
    let k = target.split('/').count();
    Ok(k <= segments.len() && Glob::new(&segments[..k].join("/"))?.matches(target))
}
fn segment_is(segment: &str, name: &str) -> Result<bool, BadPattern> {
    let segment = segment.to_lowercase();
    if has_pattern(&segment) { Ok(Glob::new(&segment)?.matches(name)) } else { Ok(segment == name) }
}
/// The folders that these segments name. Nothing if there are too many.
fn folders_at(segments: &[&str]) -> Result<Option<Vec<String>>, BadPattern> {
    let mut found = vec![segments.first().map_or(String::new(), |it| (*it).to_owned())];
    for segment in segments.iter().skip(1) {
        if !has_pattern(segment) {
            found.iter_mut().for_each(|folder| {
                folder.push('/');
                folder.push_str(segment);
            });
            continue;
        }
        let pattern = Glob::new(&segment.to_lowercase())?;
        let mut next = vec![];
        for folder in &found {
            for entry in std::fs::read_dir(format!("{folder}/")).into_iter().flatten().flatten() {
                tick();
                let name = entry.file_name().to_string_lossy().into_owned();
                if pattern.matches(&name.to_lowercase()) {
                    next.push(format!("{folder}/{name}"));
                }
            }
            if next.len() > MAX_LOOKUPS {
                return Ok(None);
            }
        }
        found = next;
    }
    Ok(Some(found))
}
/// Whether a path, which can hold patterns, is the file of one of our commands. Nothing: a
/// package.json that decides it cannot be read.
fn is_cli_file(absolute: &str, packages: &mut Packages) -> Result<Option<bool>, BadPattern> {
    let path = absolute.replace('\\', "/");
    if CLI_PLACE.is_match(&path.to_lowercase()) {
        return Ok(Some(true));
    }
    let segments: Vec<_> = path.split('/').collect();
    let (before, end) = segments.split_at(segments.len().saturating_sub(3));
    let at = |i: usize| end.get(i).copied().unwrap_or_default();
    let (folder, dist, file) = (at(0), at(1), at(2));
    if !segment_is(dist, "dist")? {
        return Ok(Some(false));
    }
    let mut unread = false;
    for (package, folders, files) in CLI_PACKAGES {
        let mut named = false;
        for name in files {
            if segment_is(file, name)? {
                named = true;
                break;
            }
        }
        if !named {
            continue;
        }
        let mut places = vec![];
        if has_pattern(folder) {
            for name in folders {
                if segment_is(folder, name)? {
                    places.push(*name);
                }
            }
        } else {
            places.push(folder);
        }
        if places.is_empty() {
            continue;
        }
        let parents = folders_at(before)?;
        unread |= parents.is_none();
        for parent in parents.into_iter().flatten() {
            for name in &places {
                tick();
                match packages.name(&format!("{parent}/{name}")) {
                    Ok(Some(found)) if found == package => return Ok(Some(true)),
                    Err(()) => unread = true,
                    _ => {}
                }
            }
        }
    }
    Ok(if unread { None } else { Some(false) })
}
/// Not `approve.js.map`, and not `my-apps/api/...`.
fn has_cli_place(text: &str) -> bool {
    let mut from = 0;
    while let Some(found) = CLI_IN_TEXT.find_at(text, from) {
        let before = text[..found.start()].chars().next_back();
        let mut after = text[found.end()..].chars();
        let next = after.next();
        if !before.is_some_and(|c| is_word(c) || c == '.' || c == '-')
            && !next.is_some_and(|c| is_word(c) || c == '-')
            && !(next == Some('.') && after.next().is_some_and(is_word))
        {
            return true;
        }
        from = found.start() + 1;
    }
    false
}

/// `grep ...`, `git log ...`: it names something, and does not run it.
fn is_mention(words: &[&str]) -> bool {
    let command = basename(words.first().copied().unwrap_or_default());
    if is(command, SEARCHES) {
        return !words.iter().any(|it| it.starts_with("--pre") || it.starts_with("--pager"));
    }
    command == "git" && words.get(1).is_some_and(|it| is(it, GIT_READS))
}
/// `node approve.js`, `bun run approve`, also with flags between them.
fn runs_cli_by_name<T: AsRef<str>>(words: &[T]) -> bool {
    words.iter().enumerate().any(|(i, word)| {
        is(basename(word.as_ref()), RUNTIMES)
            && words[i + 1..]
                .iter()
                .map(AsRef::as_ref)
                .find(|it| !it.starts_with('-') && *it != "run")
                .is_some_and(|it| is(js::without_ext(basename(it)), CLI_NAMES))
    })
}

pattern!(HOOK, r"/\.git/hooks/[^/]+$");
struct Context<'a> {
    spec: Option<&'a ProtectedPaths>,
    home: &'a str,
    needles: Vec<(String, String)>,
    protected: Vec<(String, &'a str)>,
    cli: Vec<ProtectedPath>,
    cli_absolute: Vec<String>,
    keys: Vec<ProtectedPath>,
    start: String,
    install_roots: Vec<String>,
    bare_names: Vec<String>,
    path_tokens: usize,
    scanned: usize,
    lookups: Lookups,
    packages: Packages,
}
impl<'a> Context<'a> {
    fn new(spec: Option<&'a ProtectedPaths>) -> Self {
        let mut it = Self {
            spec,
            home: "",
            needles: vec![],
            protected: vec![],
            cli: vec![],
            cli_absolute: vec![],
            keys: vec![],
            start: "/".into(),
            install_roots: vec![],
            bare_names: vec![],
            path_tokens: 0,
            scanned: 0,
            lookups: Lookups::default(),
            packages: Packages::default(),
        };
        let Some(spec) = spec else { return it };
        it.home = &spec.home_dir;
        let home = js::resolve(&[&spec.home_dir]).to_lowercase();
        it.start = js::resolve(&[&spec.base_dir]);
        for ProtectedPath { path, label, .. } in &spec.paths {
            let absolute = js::resolve(&[&spec.base_dir, path]);
            if js::below(&absolute, &it.start).is_none() {
                it.keys.push(ProtectedPath { path: path.clone(), label: label.clone(), secret: None });
            }
            let path = absolute.to_lowercase();
            let name = basename(&path).to_owned();
            let mut needle = |text: String| it.needles.push((text, format!("uses {label}")));
            needle(path.clone());
            if let Some(rest) = path.strip_prefix(&home).filter(|rest| rest.starts_with('/')) {
                needle(rest.to_owned());
            }
            if !js::extname(&path).is_empty() {
                needle(format!("{}/{name}", basename(js::dirname(&path))));
                if is(&name, DISTINCTIVE_NAMES) {
                    needle(name.clone());
                }
            }
            it.bare_names.push(name);
            it.protected.push((path, label));
        }
        let mut roots = Notes::default();
        for file in spec.cli_files.iter().flatten() {
            let path = js::resolve(&[&spec.base_dir, file]);
            roots.add(js::resolve(&[&path, "../../../.."]).to_lowercase());
            let short = path[..path.len() - js::extname(&path).len()].to_owned();
            for path in [path, short] {
                it.bare_names.push(basename(&path).to_lowercase());
                it.cli_absolute.push(path.to_lowercase());
                it.cli.push(ProtectedPath { path, label: RUNS_CLI.into(), secret: None });
            }
        }
        it.install_roots = roots.0;
        it.bare_names.retain(|name| !name.is_empty());
        it
    }

    /// What a written file runs later as: a git hook, a shell's settings, a script.
    fn runs_later(&mut self, raw: &str) -> Option<String> {
        let path = trim(&clean(raw)).replace('\\', "/");
        let forms = match self.spec {
            Some(spec) => self.lookups.forms(&path, &spec.base_dir, self.home),
            None => vec![js::resolve(&["/", &path])],
        };
        for absolute in forms {
            let folded = absolute.to_lowercase();
            let name = basename(&folded);
            if HOOK.is_match(&folded) {
                return Some(format!(".git/hooks/{name}"));
            }
            if folded.ends_with("/.git/config") {
                return Some(".git/config".into());
            }
            if is(name, RUNS_LATER) {
                return Some(name.to_owned());
            }
            if self.spec.is_some()
                && name.ends_with(".sh")
                && std::fs::metadata(&absolute).is_ok_and(|it| it.permissions().mode() & 0o111 != 0)
            {
                return Some(basename(&absolute).to_owned());
            }
        }
        None
    }
}

/// Says what the user has to look at, for one param.
struct Judge<'n> {
    name: &'n str,
    notes: &'n mut Notes,
}
impl Judge<'_> {
    fn note(&mut self, what: &str) {
        self.notes.add(format!("{} {what}, needs your review", self.name));
    }

    fn directories(&mut self, form: &str, ctx: &Context) -> Vec<String> {
        let mut dirs = Notes::default();
        dirs.add(ctx.start.clone());
        for segment in form.split(SEPARATORS) {
            let mut parts = words(segment).map(|it| it.replace(['\'', '"'], ""));
            if !parts.next().is_some_and(|it| it == "cd" || it == "pushd") {
                continue;
            }
            let to = parts.next().unwrap_or_else(|| "~".into());
            if to == "-" {
                continue;
            }
            for dir in dirs.0.clone() {
                for form in expand_home(&to, ctx.home) {
                    dirs.add(js::resolve(&[&dir, &form]));
                    if dirs.0.len() > MAX_DIRS {
                        self.note("couldn't follow every cd");
                        dirs.0.truncate(MAX_DIRS);
                        return dirs.0;
                    }
                }
            }
        }
        dirs.0
    }

    /// The tools that make texts which nobody can check, and whether it runs one of our commands.
    fn obfuscations(
        &mut self,
        text: &str,
        ctx: &mut Context,
        depth: usize,
        found: &mut Vec<&'static str>,
    ) -> bool {
        for words in shell::segments(text) {
            tick();
            let lower: Vec<_> = words.iter().map(|it| it.to_lowercase()).collect();
            if runs_cli_by_name(&lower) {
                found.push(RUNS_CLI);
            }
            found.extend(shell::obfuscation_of(&words));
            if depth >= 3 {
                continue;
            }
            for script in shell::scripts_of(&words) {
                ctx.scanned += js::len(&script);
                if ctx.scanned > MAX_TOTAL_SCAN {
                    self.note(TOO_MUCH);
                    return false;
                }
                // TypeScript goes on after a script that was too much, and notes the same again.
                self.obfuscations(&script, ctx, depth + 1, found);
            }
        }
        true
    }

    /// One text of a call that runs commands, or (`joined`) a line made of several.
    fn command(&mut self, text: &str, ctx: &mut Context, joined: bool) -> Option<String> {
        if js::len(text) > MAX_SCAN {
            self.note("is longer than 64 KB, so Consent Layer did not read it");
            return None;
        }
        let kept = if joined { text.to_owned() } else { as_read(text) };
        let plain = decoded(&kept, ctx.spec.map(|_| ctx.home));
        let Expanded { variants, capped } = if joined { expand_words(&plain) } else { expand_all(&plain) };
        if capped {
            self.note("couldn't expand every {…}");
        }
        let forms = [vec![kept.clone()], variants].concat();
        ctx.scanned += forms.iter().map(|it| js::len(it)).sum::<usize>();
        if ctx.scanned > MAX_TOTAL_SCAN {
            self.note(TOO_MUCH);
            return None;
        }
        let mut tools = vec![];
        self.obfuscations(&kept, ctx, 0, &mut tools);
        if tools.contains(&RUNS_CLI) {
            return Some(RUNS_CLI.into());
        }
        for tool in tools {
            self.note(&format!("uses {tool}, so Consent Layer can't read what it runs"));
        }
        for form in &forms {
            let dirs = if ctx.spec.is_some() { self.directories(form, ctx) } else { vec!["/".into()] };
            let runs_input = shell::runs_what_it_reads(form);
            for segment in form.split(SEPARATORS).filter(|it| !it.is_empty()) {
                tick();
                let hit = self.segment(segment, ctx, &dirs, runs_input, joined, *form == kept);
                if hit.is_some() {
                    return hit;
                }
            }
            let lower = form.to_lowercase();
            if lower.split(|c| is_space(c) || ";&|()`".contains(c)).any(|it| is(basename(it), RUNTIMES)) {
                let hit = self.loaded(form, ctx, &dirs);
                if hit.is_some() {
                    return hit;
                }
            }
            if lower.contains("consent-layer") {
                self.note("mentions consent-layer (Consent Layer itself)");
            }
        }
        None
    }

    fn segment(
        &mut self,
        segment: &str,
        ctx: &mut Context,
        dirs: &[String],
        runs_input: bool,
        joined: bool,
        as_written: bool,
    ) -> Option<String> {
        let lower = segment.to_lowercase();
        let parts: Vec<&str> = words(&lower).collect();
        let mention = is_mention(&parts);
        let owned: Vec<String> = parts.iter().map(|it| (*it).to_owned()).collect();
        // `cat apps/api/dist/approve.js` shows the command, `cat ... | node` runs it.
        let reads = !runs_input
            && !segment.contains('>')
            && command_of(&owned).is_some_and(|it| is(it.name, READERS));
        let deny = |judge: &mut Self, what: &str, mentioned: &str| {
            if !mention {
                return Some(what.to_owned());
            }
            judge.note(mentioned);
            None
        };
        const MENTIONED: &str = "mentions a Consent Layer command";
        let cli_file = |judge: &mut Self| if reads { None } else { deny(judge, RUNS_CLI, MENTIONED) };
        let is_cli = |judge: &mut Self, packages: &mut Packages, absolute: &str| {
            !reads
                && match is_cli_file(absolute, packages) {
                    Ok(Some(it)) => it,
                    Ok(None) => {
                        judge.note(UNREAD_PACKAGE);
                        false
                    }
                    Err(BadPattern) => {
                        judge.note(BAD_PATTERN);
                        false
                    }
                }
        };
        macro_rules! stop {
            ($hit:expr) => {
                if let Some(hit) = $hit {
                    return Some(hit);
                }
            };
        }
        if CLI_SCRIPT.is_match(&lower) {
            stop!(deny(self, RUNS_CLI, MENTIONED));
        }
        if KEY_HELPERS.is_match(&lower) {
            stop!(deny(self, KEYS_USED, "mentions Consent Layer's key helpers"));
        }
        if runs_cli_by_name(&parts) {
            return Some(RUNS_CLI.into());
        }
        let spaced = |file: &String| file.strip_suffix(".js").is_some_and(|it| it.contains(' '));
        if has_cli_place(&lower.replace('\\', "/"))
            || ctx.cli_absolute.iter().any(|it| spaced(it) && lower.contains(it.as_str()))
        {
            stop!(cli_file(self));
        }
        if let Some((_, what)) = ctx.needles.iter().find(|(needle, _)| lower.contains(needle.as_str())) {
            return Some(what.clone());
        }
        if lower.contains("consent.config.json") {
            return Some(CONFIG_USED.into());
        }
        for target in shell::written(segment) {
            if let Some(later) = ctx.runs_later(target) {
                self.note(&format!("writes {later}, which runs commands later"));
            }
        }
        ctx.spec?;
        let plain: Vec<String> = words(segment).map(|it| it.replace(['\'', '"'], "")).collect();
        // A bare name, once the command is in its folder: `cd dist && cp approve.js /tmp`.
        for word in &plain {
            if is_path_like(word) || !ctx.bare_names.contains(&word.to_lowercase()) {
                continue;
            }
            for dir in dirs {
                let absolute = js::resolve(&[dir, word]);
                let folded = absolute.to_lowercase();
                if let Some((_, label)) = ctx.protected.iter().find(|(path, _)| *path == folded) {
                    return Some(format!("uses {label}"));
                }
                if ctx.cli_absolute.contains(&folded) || is_cli(self, &mut ctx.packages, &absolute) {
                    stop!(cli_file(self));
                }
            }
        }
        // A pattern without a slash, and a path in quotes with a space in it.
        let mut others = Notes::default();
        plain.iter().filter(|it| has_pattern(it) && !is_path_like(it)).for_each(|it| others.add(it.clone()));
        if as_written && segment.contains(['"', '\'', '\\']) {
            let spaced = shell::segments(segment).into_iter().flatten();
            spaced.filter(|it| it.contains(is_space)).for_each(|it| others.add(it));
        }
        for word in others.0.iter().filter(|it| !too_long(it)) {
            if dirs.iter().any(|dir| is_cli(self, &mut ctx.packages, &js::resolve(&[dir, word]))) {
                stop!(cli_file(self));
            }
        }
        for token in segment.split(|c| is_space(c) || "=,<>".contains(c)) {
            if !is_path_like(token) || (joined && token.bytes().all(|b| b == b'\\')) {
                continue;
            }
            if too_long(token) {
                self.note(LONG_PATH);
                continue;
            }
            if ctx.path_tokens + dirs.len() > MAX_PATH_TOKENS {
                self.note("couldn't check every path (too many)");
                break;
            }
            ctx.path_tokens += dirs.len();
            for dir in dirs {
                let protected = List { id: 0, paths: ctx.spec.map_or(&[], |it| &it.paths) };
                let reach = ctx.lookups.reach(token, dir, ctx.home, protected);
                if let Some(what) = reach.inside {
                    return Some(format!("uses {what}"));
                }
                if let Some(why) = reach.refuse.or(reach.unresolved) {
                    self.note(&format!("has a path Consent Layer couldn't resolve ({why})"));
                }
                let ours = self.is_ours(token, dir, ctx)
                    || ctx
                        .lookups
                        .forms(token, dir, ctx.home)
                        .iter()
                        .any(|it| is_cli(self, &mut ctx.packages, it));
                if ours {
                    stop!(cli_file(self));
                }
                let keys = List { id: 2, paths: &ctx.keys };
                if !ctx.keys.is_empty()
                    && let Some((what, _)) = ctx.lookups.reach(token, dir, ctx.home, keys).holds
                {
                    self.note(&format!("points at {what}"));
                }
                if !has_pattern(token) {
                    continue;
                }
                let mut reached = None;
                let mut runs_cli = false;
                for form in expand_home(token, ctx.home) {
                    let path = js::resolve(&[dir, &form]).to_lowercase();
                    let segments: Vec<_> = path.split('/').collect();
                    let mut look = || -> Result<(), BadPattern> {
                        if reached.is_none() {
                            for (target, label) in &ctx.protected {
                                if glob_reaches(&segments, target)? {
                                    reached = Some(format!("uses {label}"));
                                    break;
                                }
                            }
                        }
                        for file in &ctx.cli_absolute {
                            if runs_cli || glob_reaches(&segments, file)? {
                                runs_cli = true;
                                break;
                            }
                        }
                        Ok(())
                    };
                    if look().is_err() {
                        self.note(BAD_PATTERN);
                    }
                }
                stop!(reached);
                if runs_cli {
                    stop!(cli_file(self));
                }
            }
        }
        None
    }

    fn is_ours(&self, path: &str, dir: &str, ctx: &mut Context) -> bool {
        let list = List { id: 1, paths: &ctx.cli };
        !ctx.cli.is_empty() && ctx.lookups.reach(path, dir, ctx.home, list).inside.is_some()
    }

    /// `node -e "import('./approve.js')"`, and any other code of ours that a runtime loads.
    fn loaded(&mut self, form: &str, ctx: &mut Context, dirs: &[String]) -> Option<String> {
        for name in shell::imports(form) {
            tick();
            if too_long(&name) {
                self.note(LONG_PATH);
                continue;
            }
            let plain = name.to_ascii_lowercase();
            let plain = plain.strip_prefix('@').unwrap_or(&plain);
            if plain.strip_prefix("consent-layer").is_some_and(|it| it.is_empty() || it.starts_with('/')) {
                return Some(LOADS_OWN_CODE.into());
            }
            if ctx.spec.is_none() {
                continue;
            }
            for dir in dirs {
                if self.is_ours(&name, dir, ctx) {
                    return Some(RUNS_CLI.into());
                }
                for absolute in ctx.lookups.forms(&name, dir, ctx.home) {
                    let lower = absolute.to_lowercase();
                    let mut inside = ctx.install_roots.iter().filter_map(|root| js::below(&lower, root));
                    if inside.any(|it| INSTALLED.is_match(it)) {
                        return Some(LOADS_OWN_CODE.into());
                    }
                    match ctx.packages.is_own_code(&absolute) {
                        Some(true) => return Some(LOADS_OWN_CODE.into()),
                        Some(false) => {}
                        None => self.note(UNREAD_PACKAGE),
                    }
                }
            }
        }
        None
    }
}
const SEPARATORS: [char; 7] = [';', '&', '|', '(', ')', '`', '\n'];
pattern!(INSTALLED, r"^(?:(?:packages|apps)/[^/]+/dist|node_modules/@consent-layer)(?:/|$)");

/// A text that a write puts in a file: only what it names, because it does not run now.
fn judge_content(text: &str, ctx: &Context) -> Option<String> {
    let kept = join_lines(&clean(text));
    for form in [unescape(&kept), kept].iter().rev() {
        tick();
        let lower = form.to_lowercase();
        if CLI_SCRIPT.is_match(&lower) {
            return Some(RUNS_CLI.into());
        }
        if KEY_HELPERS.is_match(&lower) {
            return Some(KEYS_USED.into());
        }
        if lower.split('\n').any(|line| runs_cli_by_name(&words(line).collect::<Vec<_>>())) {
            return Some(RUNS_CLI.into());
        }
        if let Some((_, what)) = ctx.needles.iter().find(|(needle, _)| lower.contains(needle.as_str())) {
            return Some(what.clone());
        }
        if lower.contains("consent.config.json") {
            return Some(CONFIG_USED.into());
        }
        if has_cli_place(&lower) || ctx.cli_absolute.iter().any(|it| lower.contains(it.as_str())) {
            return Some(RUNS_CLI.into());
        }
    }
    None
}

pub fn check_command(action: &str, params: &Object, spec: Option<&ProtectedPaths>, risk: u8) -> CommandCheck {
    let command = runs_commands(action) || params.keys().any(|it| is(&last_word(it), COMMAND_PARAM));
    if !command && !(risk >= 1 && params.keys().any(|it| is_path_name(it))) {
        return CommandCheck::default();
    }
    let mut walk = Walk::default();
    walk.entries(params, 0, None);
    let mut notes = Notes::default();
    let mut ctx = Context::new(spec);
    let named = |param: &str| format!("\"{}\"", js::head(param, 64));
    for param in &walk.capped.0 {
        let name = named(param);
        notes.add(format!(
            "couldn't check every value in {name} (too many, or nested too deep), needs your review"
        ));
    }
    let (read, long): (Vec<_>, Vec<_>) =
        walk.values.iter().partition(|(_, value, _)| js::len(value) <= MAX_SCAN);
    for (param, ..) in long {
        let name = named(param);
        notes
            .add(format!("{name} is longer than 64 KB, so Consent Layer did not read it, needs your review"));
    }
    let hit = |param: &str, what: String| CommandCheck {
        hit: Some(CommandHit { param: param.to_owned(), what }),
        review: None,
    };
    let done = |notes: Notes| CommandCheck { hit: None, review: Some(notes.0).filter(|it| !it.is_empty()) };
    if !command {
        for (param, value, is_path) in read {
            tick();
            let name = named(param);
            if *is_path {
                if let Some(later) = ctx.runs_later(value) {
                    notes.add(format!("{name} writes {later}, which runs commands later, needs your review"));
                }
            } else if let Some(what) = judge_content(value, &ctx) {
                notes.add(format!("{name} writes text that {what}, needs your review"));
            }
        }
        return done(notes);
    }
    let mut starts = Notes::default();
    starts.add(ctx.start.clone());
    for (param, dir) in walk.cwds.iter().filter(|_| spec.is_some()) {
        let name = named(param);
        if too_long(dir) {
            notes.add(format!("{name} {LONG_PATH}, needs your review"));
            continue;
        }
        for form in expand_home(&with_home(dir, ctx.home), ctx.home) {
            starts.add(js::resolve(&[&ctx.start, &form]));
        }
        if starts.0.len() > MAX_DIRS {
            notes.add(format!("{name} couldn't follow every cd, needs your review"));
            break;
        }
    }
    let mut lines: Option<Vec<(String, String)>> = None;
    for start in starts.0 {
        ctx.start = start;
        ctx.path_tokens = 0;
        ctx.scanned = 0;
        for (param, value, _) in &read {
            let name = named(param);
            if let Some(what) = (Judge { name: &name, notes: &mut notes }).command(value, &mut ctx, false) {
                return hit(param, what);
            }
            for blob in blobs(&clean(value)) {
                notes.add(format!("couldn't read an encoded value in {name}, needs your review"));
                let inside = String::from_utf8_lossy(&js::from_base64(blob)).into_owned();
                let mut judge = Judge { name: &name, notes: &mut notes };
                if let Some(what) = judge.command(&inside, &mut ctx, false) {
                    return hit(param, what);
                }
            }
        }
        // The same words again, each command with its arguments as the one line that they make.
        let lines = lines.get_or_insert_with(|| {
            let line = |(commands, args): &(Vec<Part>, Vec<Part>)| {
                let args: Vec<_> = args.iter().collect();
                let own = commands.iter().map(|it| [&[it], &args[..]].concat());
                let parts = if commands.is_empty() { vec![args.clone()] } else { own.collect() };
                parts
                    .into_iter()
                    .filter(|it| it.len() > 1 || it[0].words.len() > 1)
                    .map(|it| (it[0].param.clone(), command_line(&it)))
                    .collect::<Vec<_>>()
            };
            walk.lines.iter().flat_map(line).collect()
        });
        for (param, line) in lines.iter() {
            let name = format!("{} with its arguments", named(param));
            let mut more = Notes::default();
            ctx.path_tokens = 0;
            if let Some(what) = (Judge { name: &name, notes: &mut more }).command(line, &mut ctx, true) {
                return hit(param, what);
            }
            for note in more.0 {
                let what = note.strip_prefix(&name).unwrap_or(&note);
                if !notes.0.iter().any(|it| it.ends_with(what)) {
                    notes.add(note);
                }
            }
        }
    }
    done(notes)
}
