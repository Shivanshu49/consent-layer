//! What JavaScript does with texts, numbers, JSON and paths. The TypeScript gateway is the model:
//! both programs must give the same answer for the same call.
use serde_json::{Map, Number, Value};
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

pub type Object = Map<String, Value>;

/// `\s` in JavaScript, for a character class. Rust's has U+0085 and not U+FEFF.
pub const SPACE: &str =
    r"\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";
pub fn is_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}'
        | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}
/// `\w`
pub fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}
pub fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}
pub fn words(text: &str) -> impl Iterator<Item = &str> {
    text.split(is_space).filter(|word| !word.is_empty())
}

/// `text.length`
pub fn len(text: &str) -> usize {
    if text.is_ascii() { text.len() } else { text.chars().map(char::len_utf16).sum() }
}
/// `text.slice(0, n)`. Half of a character becomes U+FFFD, as in the JSON that leaves Node.js.
pub fn head(text: &str, n: usize) -> String {
    let mut out = String::new();
    let mut left = n;
    for c in text.chars() {
        if left < c.len_utf16() {
            if left > 0 {
                out.push('\u{fffd}');
            }
            break;
        }
        left -= c.len_utf16();
        out.push(c);
    }
    out
}

/// `String(n)`
pub fn number(n: f64) -> String {
    if n == 0.0 {
        return "0".into();
    }
    ryu_js::Buffer::new().format(n).to_owned()
}
pub fn as_f64(n: &Number) -> f64 {
    n.as_f64().unwrap_or(f64::NAN)
}

/// A value as `JSON.parse` gives it: every number is a double, and keys that are numbers come first.
/// What is checked, sent and run is this value, never the text that came in.
pub fn parsed(value: Value) -> Value {
    match value {
        Value::Number(n) => {
            let n = as_f64(&n);
            if n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_992.0 {
                Value::from(n as i64)
            } else {
                Value::from(n)
            }
        }
        Value::Array(items) => Value::Array(items.into_iter().map(parsed).collect()),
        Value::Object(object) => {
            let (mut first, rest): (Vec<_>, Vec<_>) =
                object.into_iter().partition(|(key, _)| index(key).is_some());
            first.sort_by_key(|(key, _)| index(key));
            Value::Object(first.into_iter().chain(rest).map(|(k, v)| (k, parsed(v))).collect())
        }
        other => other,
    }
}
fn index(key: &str) -> Option<u32> {
    let n: u32 = key.parse().ok()?;
    (n != u32::MAX && n.to_string() == key).then_some(n)
}

/// `JSON.stringify(value)`
pub fn json(value: &Value) -> String {
    let mut out = String::new();
    write_json(value, false, &mut out);
    out
}
/// RFC 8785, as `canonicalJson()` in packages/core: keys in the order of their UTF-16 units.
pub fn canonical(value: &Value) -> String {
    let mut out = String::new();
    write_json(value, true, &mut out);
    out
}
fn write_json(value: &Value, sorted: bool, out: &mut String) {
    match value {
        Value::Number(n) => out.push_str(&number(as_f64(n))),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_json(item, sorted, out);
            }
            out.push(']');
        }
        Value::Object(object) => {
            let mut entries: Vec<_> = object.iter().collect();
            if sorted {
                entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            }
            out.push('{');
            for (i, (key, item)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&quote(key));
                out.push(':');
                write_json(item, sorted, out);
            }
            out.push('}');
        }
        Value::String(text) => out.push_str(&quote(text)),
        other => out.push_str(&other.to_string()),
    }
}
/// `JSON.stringify(text)`
pub fn quote(text: &str) -> String {
    Value::from(text).to_string()
}

pub fn regex(pattern: &str) -> regex::Regex {
    regex::Regex::new(pattern).expect("a pattern of ours")
}
macro_rules! pattern {
    ($name:ident, $pattern:expr) => {
        static $name: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| $crate::js::regex(&$pattern));
        // Each pattern has a test: one that the library refuses would end what uses it.
        #[cfg(test)]
        #[allow(non_snake_case)]
        mod $name {
            #[test]
            fn is_a_pattern() {
                std::sync::LazyLock::force(&super::$name);
            }
        }
    };
}
pub(crate) use pattern;

/// Combining marks, and the two letters that NFKC turns into one. No real text has 30 in a row.
static LONG_RUN: LazyLock<regex::Regex> = LazyLock::new(|| regex(r"[\p{M}\x{ff9e}\x{ff9f}]{30}"));
pub fn has_long_run(text: &str) -> bool {
    !text.is_ascii() && LONG_RUN.is_match(text)
}
/// Core `nfkc()`: a run of marks is cut after each 30.
pub fn nfkc(text: &str) -> String {
    if text.is_ascii() {
        return text.to_owned();
    }
    LONG_RUN.replace_all(text, "$0\u{34f}").nfkc().collect()
}
/// `text.normalize("NFKC")`
pub fn plain_nfkc(text: &str) -> String {
    if text.is_ascii() { text.to_owned() } else { text.nfkc().collect() }
}

/// `resolve(...parts)` of node:path
pub fn resolve(parts: &[&str]) -> String {
    let from = parts.iter().rposition(|part| part.starts_with('/'));
    let here = match from {
        Some(_) => String::new(),
        None => std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default(),
    };
    let mut out: Vec<&str> = Vec::new();
    for part in std::iter::once(here.as_str()).chain(parts[from.unwrap_or(0)..].iter().copied()) {
        for segment in part.split('/') {
            match segment {
                "" | "." => {}
                ".." => {
                    out.pop();
                }
                name => out.push(name),
            }
        }
    }
    format!("/{}", out.join("/"))
}
pub fn basename(path: &str) -> &str {
    let path = path.trim_end_matches('/');
    path.rfind('/').map_or(path, |at| &path[at + 1..])
}
/// Of a path that `resolve()` made.
pub fn dirname(path: &str) -> &str {
    match path.rfind('/') {
        None | Some(0) => "/",
        Some(at) => &path[..at],
    }
}
/// `.js` of `a.js`, and nothing of `.bashrc`
pub fn extname(path: &str) -> &str {
    let name = basename(path);
    match name.rfind('.') {
        None | Some(0) => "",
        _ if name == ".." => "",
        Some(at) => &name[at..],
    }
}
pub fn without_ext(name: &str) -> &str {
    &name[..name.len() - extname(name).len()]
}
/// What `path` is below `dir` (empty for itself). Both are resolved.
pub fn below<'a>(path: &'a str, dir: &str) -> Option<&'a str> {
    let rest = path.strip_prefix(dir)?;
    if rest.is_empty() || dir.ends_with('/') { Some(rest) } else { rest.strip_prefix('/') }
}

/// `decodeURIComponent()`: nothing for a `%` that is no byte, or bytes that are no text.
pub fn percent_decode(text: &str) -> Option<String> {
    let mut out = Vec::new();
    let mut bytes = text.bytes();
    while let Some(b) = bytes.next() {
        if b != b'%' {
            out.push(b);
            continue;
        }
        let mut digit = || (bytes.next()? as char).to_digit(16);
        out.push((digit()? * 16 + digit()?) as u8);
    }
    String::from_utf8(out).ok()
}

/// `Buffer.from(text, "base64")`, also base64url
pub fn from_base64(text: &str) -> Vec<u8> {
    let mut out = Vec::new();
    let (mut bits, mut have) = (0u32, 0);
    for c in text.bytes() {
        let six = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        bits = bits << 6 | u32::from(six);
        have += 6;
        if have >= 8 {
            have -= 8;
            out.push((bits >> have) as u8);
        }
    }
    out
}
pub fn base64url(bytes: &[u8]) -> String {
    const LETTERS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().fold(0u32, |n, b| n << 8 | u32::from(*b)) << (8 * (3 - chunk.len()));
        for i in 0..=chunk.len() {
            out.push(LETTERS[(n >> (18 - 6 * i) & 63) as usize] as char);
        }
    }
    out
}
pub fn hex(bytes: impl AsRef<[u8]>) -> String {
    bytes.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

/// Notes in their order, each once.
#[derive(Default)]
pub struct Notes(pub Vec<String>);
impl Notes {
    pub fn add(&mut self, note: String) {
        if !self.0.contains(&note) {
            self.0.push(note);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_json_as_javascript_does() {
        let value = parsed(
            serde_json::from_str(r#"{"b":1.0,"10":1e21,"2":12345678901234567890,"01":-0.0}"#).unwrap(),
        );
        assert_eq!(json(&value), r#"{"2":12345678901234567000,"10":1e+21,"b":1,"01":0}"#);
        assert_eq!(
            canonical(&json!({"\u{ff5e}": 1, "\u{1f600}": 2, "a": [1.5, "\u{7f}\n"]})),
            "{\"a\":[1.5,\"\u{7f}\\n\"],\"\u{1f600}\":2,\"\u{ff5e}\":1}"
        );
    }

    #[test]
    fn cuts_and_counts_as_javascript_does() {
        assert_eq!((len("a\u{1f600}"), head("a\u{1f600}b", 2)), (3, "a\u{fffd}".into()));
        assert_eq!(trim("\u{feff} a\u{85}\n"), "a\u{85}");
    }

    #[test]
    fn knows_paths() {
        assert_eq!(resolve(&["/a/b", "../c/./d/"]), "/a/c/d");
        assert_eq!(resolve(&["/a", "/", ".."]), "/");
        assert_eq!(
            (extname("a.tar.gz"), extname(".bashrc"), extname("a."), extname("..")),
            (".gz", "", ".", "")
        );
        assert_eq!((below("/a/b", "/a"), below("/ab", "/a"), below("/a", "/")), (Some("b"), None, Some("a")));
    }

    #[test]
    fn knows_base64() {
        assert_eq!(base64url(b"\xfb\xff a"), "-_8gYQ");
        assert_eq!(from_base64("-_8gYQ=="), b"\xfb\xff a");
    }
}
