//! Which calls an email, a page or a file may have caused (packages/gateway/src/provenance.ts).
//! Everything that a tool server returned is untrusted. A heuristic, not a guarantee.
use crate::config::Taint;
use crate::decide::Provenance;
use crate::js::{self, Object, SPACE, is_space, pattern, trim};
use crate::web::{HOST_NAME, bare_host, decodings, host_of, hosts_in, visible};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::Arc;

/// Names a value without quoting it: enough to tell two apart, not to read one.
fn fingerprint(value: &str) -> String {
    let start: String = value.chars().take(3).collect();
    format!("{start}…, {} chars, #{}", value.chars().count(), &js::hex(Sha256::digest(value))[..6])
}

/// Params with so many characters in a row of what the agent read count as copied.
const SHINGLE: usize = 21;
const BASE: u32 = 257;
const MAX_ADDRESSES: usize = 50_000;
/// Of one result, or of one call's params: more is not read, and then nothing is ruled out.
const MAX_CHARS: usize = 2_000_000;
const MAX_PARAM_STRINGS: usize = 10_000;
const MAX_PARAM_DEPTH: usize = 32;
const MAX_RESULT: usize = 32_000;
const MAX_SESSION: usize = 256_000;

fn normalize(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in visible(text).to_lowercase().chars() {
        if !is_space(c) {
            out.push(c);
        } else if !out.ends_with(' ') {
            out.push(' ');
        }
    }
    out
}
/// The text as the model reads it, and also decoded.
fn readings(text: &str) -> Vec<String> {
    decodings(text).iter().map(|it| normalize(it)).collect()
}

pattern!(AROUND_AT, r#" ?"? ?@ ?"#);
pattern!(LOCAL, r"[\p{L}\p{N}\p{M}._%+-]+@");
pattern!(
    MAIL_HOST,
    format!(
        r"^(?:\[[^\]{SPACE}]{{1,64}}\]|(?:[\p{{L}}\p{{N}}\p{{M}}-]+\.)+(?:xn--[a-z0-9-]+|\p{{L}}[\p{{L}}\p{{M}}]+))"
    )
);
pattern!(LOCAL_CHAR, r"[\p{L}\p{N}\p{M}._%+-]$");
pattern!(NAME_RUN, r"[\p{L}\p{N}\p{M}._-]+");
pattern!(HOST, format!("^{HOST_NAME}"));
pattern!(PAGE_AFTER, r"^\.?(?::[0-9]{1,5})?[/\\?]");
// "notes.md" looks like a host. It counts only in a param with such a name.
pattern!(HOST_PARAM, r"(?i-u)ur[il]|host|domain|site|link|server|endpoint|webhook");

/// Whether the character before `at` is one that `class` ends with.
fn continues(text: &str, at: usize, class: &regex::Regex) -> bool {
    text[..at].chars().next_back().is_some_and(|c| class.is_match(c.encode_utf8(&mut [0; 4])))
}
/// Where the email addresses are in a normalised text. Each run of characters is read once.
fn emails(text: &str) -> Vec<(usize, usize)> {
    let mut found = Vec::new();
    let mut from = 0;
    while let Some(local) = LOCAL.find_at(text, from) {
        from = local.end();
        if continues(text, local.start(), &LOCAL_CHAR) {
            continue;
        }
        if let Some(host) = MAIL_HOST.find(&text[from..]) {
            from += host.end();
            found.push((local.start(), from));
        }
    }
    found
}
/// Where the hosts are, also without "https://" before them. A name starts where a run starts.
fn hosts(text: &str) -> impl Iterator<Item = (usize, &str)> {
    NAME_RUN.find_iter(text).filter_map(|run| Some((run.start(), HOST.find(run.as_str())?.as_str())))
}
/// Every address in a normalised text. A host with accents is written as programs write it.
fn emails_in(text: &str) -> Vec<String> {
    let text = AROUND_AT.replace_all(text, "@");
    let plain = |it: &str| it.bytes().all(|b| (0x20..=0x7e).contains(&b));
    emails(&text)
        .into_iter()
        .map(|(start, end)| {
            let it = &text[start..end];
            let at = it.rfind('@').map_or(0, |at| at + 1);
            if plain(it) {
                return it.to_owned();
            }
            format!("{}{}", &it[..at], host_of(&it[at..]).as_deref().unwrap_or(&it[at..]))
        })
        .collect()
}
/// What follows a host's name if it is an address: `/`, `:443/` or `?`.
fn page_after(text: &str, end: usize) -> &str {
    PAGE_AFTER.find(&text[end..]).map_or("", |it| it.as_str())
}
/// `me@x.example/page` is no email address: it stays.
fn without_emails(text: &str) -> String {
    let text = AROUND_AT.replace_all(text, "@");
    let mut out = String::new();
    let mut from = 0;
    for (start, end) in emails(&text) {
        if page_after(&text, end).is_empty() {
            out.push_str(&text[from..start]);
            out.push(' ');
            from = end;
        }
    }
    out + &text[from..]
}

/// Rabin-Karp hashes of every run of SHINGLE characters. Two texts with one hash only make more
/// calls ask.
fn shingles(text: &str, max: usize) -> Vec<u32> {
    let units: Vec<u16> = text.encode_utf16().take(max).collect();
    let power = (1..SHINGLE).fold(1u32, |it, _| it.wrapping_mul(BASE));
    let mut hash = 0u32;
    let mut out = Vec::with_capacity(units.len().saturating_sub(SHINGLE - 1));
    for (i, unit) in units.iter().enumerate() {
        if i >= SHINGLE {
            hash = hash.wrapping_sub(u32::from(units[i - SHINGLE]).wrapping_mul(power));
        }
        hash = hash.wrapping_mul(BASE).wrapping_add(u32::from(*unit));
        if i + 1 >= SHINGLE {
            out.push(hash);
        }
    }
    out
}

/// Every string in `value` and every key, until `each` says that it is enough.
fn walk(value: &Value, depth: usize, each: &mut dyn FnMut(&str) -> bool) -> bool {
    match value {
        Value::String(text) => each(text),
        Value::Array(_) | Value::Object(_) if depth > MAX_PARAM_DEPTH => false,
        Value::Array(items) => items.iter().all(|it| walk(it, depth + 1, each)),
        Value::Object(object) => object.iter().all(|(key, it)| each(key) && walk(it, depth + 1, each)),
        _ => true,
    }
}
/// What a result puts in front of the model: every string in it but pictures and other encoded
/// data. False if there is more than fits.
fn result_text(result: &Value) -> (String, bool) {
    let mut parts: Vec<String> = Vec::new();
    let mut left = MAX_CHARS as i64;
    let mut add = |text: &str| {
        let part = js::head(text, left.max(0) as usize);
        if !part.is_empty() {
            parts.push(part);
        }
        left -= js::len(text) as i64 + 1;
        left > 0
    };
    // Not the type, or the data of a picture or a sound. A file can be text.
    let mut strings = |item: &Value| {
        item.as_object().into_iter().flatten().all(|(key, value)| match (key.as_str(), value) {
            ("blob", Value::String(blob)) => add(&String::from_utf8_lossy(&js::from_base64(blob))),
            ("type" | "data" | "resource", _) => true,
            _ => walk(value, 0, &mut add),
        })
    };
    let all = result["content"]
        .as_array()
        .into_iter()
        .flatten()
        .all(|item| strings(item) && strings(&item["resource"]));
    let all = all && walk(&result["structuredContent"], 0, &mut add);
    (parts.join("\n"), all)
}

/// Addresses that the agent read, and where. The oldest go first.
#[derive(Default)]
struct Addresses {
    found: HashMap<Arc<str>, (u64, Arc<str>)>,
    by_age: BTreeMap<u64, Arc<str>>,
    next: u64,
}
impl Addresses {
    fn source(&self, address: &str) -> Option<&Arc<str>> {
        self.found.get(address).map(|it| &it.1)
    }
    /// False if an older one had to go.
    fn add(&mut self, address: &str, source: &Arc<str>) -> bool {
        let address: Arc<str> = address.into();
        self.next += 1;
        if let Some((before, _)) = self.found.insert(address.clone(), (self.next, source.clone())) {
            self.by_age.remove(&before);
        }
        self.by_age.insert(self.next, address);
        if self.found.len() <= MAX_ADDRESSES {
            return true;
        }
        if let Some((_, oldest)) = self.by_age.pop_first() {
            self.found.remove(&oldest);
        }
        false
    }
}

struct Read {
    id: u64,
    source: Arc<str>,
    chars: usize,
    shingles: Vec<u32>,
}
struct Tainted {
    source: Arc<str>,
    /// Nothing: until the user speaks again.
    remaining: Option<u32>,
    at: u64,
    turn: Option<String>,
}
/// One session: this gateway talks to one client.
pub struct Tracker {
    options: Taint,
    taint: Option<Tainted>,
    turn: Option<String>,
    results: VecDeque<Read>,
    /// The latest result with this run of characters.
    shingles: HashMap<u32, u64>,
    chars: usize,
    /// There was more than it can remember: an address that it does not know is not a new one.
    forgot: bool,
    emails: Addresses,
    hosts: Addresses,
    next: u64,
}

impl Tracker {
    pub fn new(options: Taint) -> Self {
        Self {
            options,
            taint: None,
            turn: None,
            results: VecDeque::new(),
            shingles: HashMap::new(),
            chars: 0,
            forgot: false,
            emails: Addresses::default(),
            hosts: Addresses::default(),
            next: 0,
        }
    }

    fn copied_from(&self, params: &Object) -> Option<String> {
        let mut found: Vec<(&str, String)> = Vec::new();
        let mut left = MAX_CHARS as i64;
        let all = params.iter().all(|(name, value)| {
            walk(value, 0, &mut |text| {
                found.push((name, text.to_owned()));
                left -= js::len(text) as i64;
                left > 0 && found.len() < MAX_PARAM_STRINGS
            })
        });
        if !all && !self.results.is_empty() {
            return Some(
                "it has too many values, or too long ones, to compare them with what the agent read".into(),
            );
        }
        let copied = |what: &str, name: &str, value: &str, known: &Addresses| {
            if let Some(source) = known.source(value) {
                return Some(format!(
                    "{what} in \"{name}\" ({}) appeared in the result of {source}",
                    fingerprint(value)
                ));
            }
            let what = what.split_once(' ').map_or(what, |it| it.1);
            self.forgot.then(|| {
                format!(
                    "the agent read too many addresses to know if the {what} in \"{name}\" is one of them"
                )
            })
        };
        for (name, raw) in &found {
            for text in readings(raw) {
                for email in emails_in(&text) {
                    if let Some(detail) = copied("an email address", name, &email, &self.emails) {
                        return Some(detail);
                    }
                }
                // Programs leave line breaks and tabs in an address out.
                let mut named = hosts_in(&raw.replace(['\t', '\r', '\n'], ""));
                named.extend(hosts_in(&text));
                // Also in a sentence. An address after an "@" was compared above, as a whole.
                let rest = without_emails(&text);
                for (at, it) in hosts(&rest) {
                    // `evil.sh/x` is an address, `evil.sh` can be a file.
                    let page = page_after(&rest, at + it.len());
                    named.extend(bare_host(&format!("{it}{page}")).map(|it| it.host));
                }
                if HOST_PARAM.is_match(name) {
                    named.extend(host_of(trim(&text)));
                }
                for host in named.iter().filter(|it| !it.is_empty()) {
                    if let Some(detail) = copied("a web address", name, host, &self.hosts) {
                        return Some(detail);
                    }
                }
                let run = shingles(&text, usize::MAX).into_iter().find_map(|it| self.shingles.get(&it));
                if let Some(read) = run.and_then(|id| self.results.iter().find(|it| it.id == *id)) {
                    return Some(format!("text in \"{name}\" was copied from the result of {}", read.source));
                }
            }
        }
        None
    }

    /// Where a call comes from that is about to be decided, and why. It counts the call.
    pub fn check(&mut self, params: &Object, turn: Option<&str>, now: u64) -> (Provenance, Option<String>) {
        if let Some(turn) = turn {
            // Only if both turns are known.
            if self.taint.as_ref().is_some_and(|it| it.turn.as_ref().is_some_and(|before| before != turn)) {
                self.taint = None;
            }
            self.turn = Some(turn.to_owned());
        }
        if let (Some(taint), Some(minutes)) = (&self.taint, self.options.taint_minutes)
            && now.saturating_sub(taint.at) > u64::from(minutes) * 60_000
        {
            self.taint = None;
        }
        let copied = self.copied_from(params);
        let mut tainted = None;
        if let Some(taint) = &mut self.taint {
            tainted = Some(format!("it came after the agent read the result of {}", taint.source));
            if let Some(remaining) = &mut taint.remaining {
                *remaining -= 1;
                if *remaining == 0 {
                    self.taint = None;
                }
            }
        }
        match copied.or(tainted) {
            Some(detail) => (Provenance::UntrustedContent, Some(detail)),
            None => (Provenance::Agent, None),
        }
    }

    /// Remembers what a tool returned (an MCP result as JSON).
    pub fn record(&mut self, source: &str, result: &Value, turn: Option<&str>, now: u64) {
        let (read, all) = result_text(result);
        let text = normalize(&read);
        // A picture has no text that we could compare, but the model reads it too.
        let other = result["content"].as_array().is_some_and(|all| all.iter().any(|it| it["type"] != "text"));
        if trim(&text).is_empty() && !other {
            return;
        }
        let source: Arc<str> = source.into();
        if self.options.taint_calls != Some(0) {
            self.taint = Some(Tainted {
                source: source.clone(),
                remaining: self.options.taint_calls,
                at: now,
                turn: turn.map(str::to_owned).or_else(|| self.turn.clone()),
            });
        }
        if !all {
            self.forgot = true;
        }
        let seen = readings(&read).join("\n");
        for email in emails_in(&seen) {
            self.forgot |= !self.emails.add(&email, &source);
        }
        let named = hosts(&seen).filter_map(|(_, it)| host_of(it));
        for host in hosts_in(&seen).into_iter().chain(named).filter(|it| !it.is_empty()) {
            self.forgot |= !self.hosts.add(&host, &source);
        }
        self.next += 1;
        let read = Read {
            id: self.next,
            source,
            chars: js::len(&text).min(MAX_RESULT),
            shingles: shingles(&text, MAX_RESULT),
        };
        self.shingles.extend(read.shingles.iter().map(|it| (*it, read.id)));
        self.chars += read.chars;
        self.results.push_back(read);
        while self.chars > MAX_SESSION && self.results.len() > 1 {
            let Some(oldest) = self.results.pop_front() else { break };
            self.chars -= oldest.chars;
            for it in &oldest.shingles {
                if self.shingles.get(it) == Some(&oldest.id) {
                    self.shingles.remove(it);
                }
            }
        }
    }
}
