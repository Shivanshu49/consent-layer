//! Finds the other computers that a text names (packages/core/src/web-address.ts). Everything here
//! takes linear time: an agent, a tool server or an attacker writes these texts.
use crate::js::{self, SPACE, is_space, pattern, trim};
use serde_json::Value;

/// `mail.example`, `203.0.113.9`
pub const HOST_NAME: &str =
    r"(?:(?:[\p{L}\p{N}\p{M}_-]+\.)+(?:xn--[a-z0-9-]+|\p{L}[\p{L}\p{M}]+)|[0-9]{1,3}(?:\.[0-9]{1,3}){3})";

fn stops(c: char) -> bool {
    is_space(c) || "<>\"'`()[]/\\?#@".contains(c)
}
// What programs read as an address: `https:/x`, `https:\\x`, `ssh://x`, `//x` and `\\x` too.
pattern!(BEFORE_HOST, r"(?i)(?:https?|wss?|ftp):[/\\]*|[a-z][a-z0-9+.-]{1,30}://|[/\\]{2}");
pattern!(
    BARE,
    format!(
        r#"(?i)^([{SPACE}]*([^{SPACE}<>"'`()\[\]/\\?#@]*@)?({HOST_NAME}|\[[0-9a-f:.]+\])\.?)(?:[{SPACE}]*$|[/\\:?#])"#
    )
);
pattern!(IGNORABLE, r"\p{Default_Ignorable_Code_Point}");

const FILE_ENDS: &str = " txt json jsonl yaml yml toml xml html htm css js mjs cjs ts mts cts tsx jsx csv tsv pdf doc docx xls xlsx ppt pptx odt png jpg jpeg gif svg webp wav log lock gz tar tgz xz java kt swift go rb php cpp hpp sql ipynb ini cfg conf env bak tmp db sqlite exe dll bat vue ";
const BOTH: &str = " md py sh rs pl cc zip mov so ps mk ";
fn listed(list: &str, word: &str) -> bool {
    !word.contains(' ') && list.contains(&format!(" {word} "))
}

/// Without the characters that nobody sees: a program that opens an address leaves them out.
pub fn visible(text: &str) -> String {
    if text.is_ascii() {
        return text.to_owned();
    }
    IGNORABLE.replace_all(&js::nfkc(text), "").replace('。', ".")
}

pattern!(PUNYCODE, r"(?i-u)(?:x|%[57]8)(?:n|%[46]e)(?:-|%2d){2}");
/// The host's name as a program connects to it. `authority` can have a user and a port.
pub fn host_of(authority: &str) -> Option<String> {
    known_host(authority).or_else(|| unknown_host(authority))
}
/// A name that this library refuses, but perhaps not the program that opens it: as text.
fn unknown_host(authority: &str) -> Option<String> {
    if authority.is_ascii() {
        return None;
    }
    let text = visible(authority).to_lowercase();
    let host = text.split(['/', '\\', '?', '#']).next()?;
    let host = host.rsplit('@').next()?;
    let host = PORT.replace(host, "");
    Some(host.strip_suffix('.').unwrap_or(&host).to_owned())
}
pattern!(PORT, r":[0-9]*$");
fn known_host(authority: &str) -> Option<String> {
    let parsed = |it: &str| {
        let host = url::Url::parse(&format!("http://{it}")).ok()?.host_str()?.to_owned();
        Some(host.strip_suffix('.').map(str::to_owned).unwrap_or(host))
    };
    parsed(authority).or_else(|| {
        // Other programs take `xn--9.example`, whatever follows the `xn--`. This library does not.
        let start = authority.find(|c| !matches!(c, '/' | '\\' | '\t' | '\r' | '\n'))?;
        let rest = &authority[start..];
        let rest = &rest[..rest.find(['/', '\\', '?', '#']).unwrap_or(rest.len())];
        let (user, host) = rest.split_at(rest.rfind('@').map_or(0, |at| at + 1));
        // Such a name with other letters in it is no name for them either.
        let host = parsed(&format!("{user}{}/", PUNYCODE.replace_all(host, "xn-_")))?;
        // ponytail: a name with both `xn--` and its own `xn-_` counts as one with `xn--` twice. That
        // only finds more. It would need a mark that is not in the name.
        (!host.contains("xn--")).then(|| host.replace("xn-_", "xn--"))
    })
}

/// The end of `user@host` that starts at `from`: the last part between two `@` that is not empty.
fn authority_end(text: &str, from: usize) -> Option<usize> {
    let mut end = None;
    let mut at = from;
    loop {
        let rest = &text[at..];
        let run = rest.find(stops).unwrap_or(rest.len());
        if run > 0 {
            end = Some(at + run);
        } else if let Some(inner) = rest.strip_prefix('[') {
            let n =
                inner.find(|c: char| !c.is_ascii_hexdigit() && c != ':' && c != '.').unwrap_or(inner.len());
            if n > 0 && inner[n..].starts_with(']') {
                end = Some(at + n + 2);
            }
        }
        if !rest[run..].starts_with('@') {
            return end;
        }
        at += run + 1;
    }
}

/// The host of every address in a text that has a scheme or two slashes.
pub fn hosts_in(text: &str) -> Vec<String> {
    let text = visible(text);
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(found) = BEFORE_HOST.find_at(&text, from) {
        let slashes = found.as_str().starts_with(['/', '\\']);
        let alone = text[..found.start()]
            .chars()
            .next_back()
            .is_none_or(|c| !letter_or_number(c) && !(slashes && [':', '/', '\\'].contains(&c)));
        match authority_end(&text, found.end()).filter(|_| alone) {
            Some(end) => {
                out.extend(host_of(&text[found.end()..end]).filter(|host| !host.is_empty()));
                from = end;
            }
            None => {
                from = found.start() + text[found.start()..].chars().next().map_or(1, char::len_utf8);
            }
        }
    }
    out
}
pattern!(LETTER_OR_NUMBER, r"^[\p{L}\p{N}]$");
/// `[\p{L}\p{N}]`
fn letter_or_number(c: char) -> bool {
    if c.is_ascii() {
        c.is_ascii_alphanumeric()
    } else {
        LETTER_OR_NUMBER.is_match(c.encode_utf8(&mut [0; 4]))
    }
}

pub struct BareHost {
    pub host: String,
    pub rest: String,
    pub user: bool,
}
pattern!(PAGE, r"^(?::[0-9]+)?[/\\?]");
/// The host if a value is one, or starts with one (`x.example/page`), and is not a file's name.
pub fn bare_host(value: &str) -> Option<BareHost> {
    let text = visible(value);
    let found = BARE.captures(&text)?;
    let name = found.get(3)?.as_str();
    let rest = trim(&text[found.get(1)?.end()..]).to_owned();
    let lower = name.to_lowercase();
    let end = lower.rsplit('.').next().unwrap_or_default();
    if listed(FILE_ENDS, end) || (listed(BOTH, end) && lower.split('.').count() == 2 && !PAGE.is_match(&rest))
    {
        return None;
    }
    let host = host_of(name).filter(|host| !host.is_empty())?;
    Some(BareHost { host, rest, user: found.get(2).is_some() })
}

pattern!(
    ESCAPES,
    r"(?i-u)\\(?:u([0-9a-f]{4})|([nrtbf])|([!-/:-@\[-`{-~])|x([0-9a-f]{2}))|&#(?:x0*([0-9a-f]{1,6})|0*([0-9]{1,7}));?|&(commat|period|colon|sol|amp);|((?:%[0-9a-f]{2})+)"
);
/// A text, and what it says after one, two or three steps of decoding: JSON, HTML and `%40`.
pub fn decodings(text: &str) -> Vec<String> {
    let mut all = vec![text.to_owned()];
    while all.len() < 4 {
        let last = all.last().expect("the text itself");
        // JSON writes an emoji as two halves, so they are put together as UTF-16.
        let mut next: Vec<u16> = Vec::new();
        let mut from = 0;
        for found in ESCAPES.captures_iter(last) {
            let whole = found.get(0).expect("the match");
            next.extend(last[from..whole.start()].encode_utf16());
            from = whole.end();
            let group = |i| found.get(i).map(|it: regex::Match| it.as_str());
            let mut push = |code: u32| {
                if code <= 0xffff {
                    next.push(code as u16);
                } else {
                    next.extend(char::from_u32(code).unwrap_or(' ').encode_utf16(&mut [0; 2]).iter());
                }
            };
            if group(2).is_some() {
                push(32);
            } else if let Some(same) = group(3) {
                push(same.chars().next().map_or(32, u32::from));
            } else if let Some(entity) = group(7) {
                push(u32::from(match entity.to_ascii_lowercase().as_str() {
                    "commat" => '@',
                    "period" => '.',
                    "colon" => ':',
                    "sol" => '/',
                    _ => '&',
                }));
            } else if let Some(code) = group(1).or(group(4)).or(group(5)) {
                push(u32::from_str_radix(code, 16).unwrap_or(32));
            } else if let Some(code) = group(6) {
                push(code.parse().unwrap_or(32));
            } else {
                next.extend(percent(whole.as_str()).encode_utf16());
            }
        }
        next.extend(last[from..].encode_utf16());
        let next = String::from_utf16_lossy(&next);
        if next == *last {
            break;
        }
        all.push(next);
    }
    all
}
/// `%40` and the like. If the bytes are no text, only the ASCII ones.
fn percent(text: &str) -> String {
    js::percent_decode(text).unwrap_or_else(|| {
        text.split('%')
            .skip(1)
            .map(|hex| match u8::from_str_radix(hex, 16) {
                Ok(b) if b < 0x80 => (b as char).to_string(),
                _ => format!("%{hex}"),
            })
            .collect()
    })
}

const ADDRESS_WORDS: &str =
    " url urls uri uris href link links webhook endpoint domain domains host hostname site website ";
/// These often stand for something else (`address: "12 Main St"`): only a host's name counts.
const HOST_WORDS: &str = " server address target origin destination ";
#[derive(Clone, Copy, PartialEq)]
pub enum Named {
    No,
    Address,
    Host,
}
pattern!(HTTP, r"(?i-u)https?:");
fn has_address(text: &str) -> bool {
    HTTP.is_match(text) || !hosts_in(text).is_empty()
}

/// Whether a value is, or can be, the address of another computer. `named`: what it stands under
/// says so.
pub fn names_address(value: &Value, named: Named) -> bool {
    match value {
        Value::String(text) => {
            let start = text.trim_start_matches(is_space);
            if start.is_empty() {
                return false;
            }
            let file = start.get(..5).is_some_and(|it| it.eq_ignore_ascii_case("file:"));
            if named == Named::Address && !file {
                return true;
            }
            // A program that reads an address leaves these out.
            let text = text.replace(['\t', '\r', '\n'], "");
            has_address(&text)
                || bare_host(&text).is_some_and(|it| {
                    let number = it.host.bytes().all(|b| b.is_ascii_digit() || b == b'.');
                    !it.rest.is_empty()
                        // An email address reaches nobody in a read.
                        || (!it.user
                            && (named == Named::Host || (!number && it.host.split('.').count() > 2)))
                })
        }
        Value::Array(items) => items.iter().any(|it| names_address(it, named)),
        Value::Object(object) => object.iter().any(|(key, item)| {
            has_address(key) || {
                let words = crate::name::tokenize(key);
                let named = if words.iter().any(|word| listed(ADDRESS_WORDS, word)) {
                    Named::Address
                } else if named == Named::No && words.iter().any(|word| listed(HOST_WORDS, word)) {
                    Named::Host
                } else {
                    named
                };
                names_address(item, named)
            }
        }),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_that_the_library_refuses_is_still_a_host() {
        for host in ["\u{875}a.ev.il", "\u{5d0}a.ev.il"] {
            assert!(url::Url::parse(&format!("https://{host}")).is_err());
            assert_eq!(hosts_in(&format!("See https://me@{host}:8/x?y now")), [host]);
            assert_eq!(bare_host(&format!("{host}/x")).map(|it| it.host).as_deref(), Some(host));
        }
        assert_eq!(host_of("a b"), None);
    }
}
