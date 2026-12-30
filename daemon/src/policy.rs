//! Deny and delay policies and limits (packages/core/src/policy.ts).
use crate::js::{self, Object, SPACE, is_space, pattern, trim};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Number, Value};

/// For an optional field: it can be absent, but not `null`.
pub fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Op {
    Equals,
    NotEquals,
    Contains,
    NotContains,
    StartsWith,
    NotStartsWith,
    EndsWith,
    NotEndsWith,
    Gt,
    Gte,
    Lt,
    Lte,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Bound {
    Text(String),
    Number(Number),
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Condition {
    pub param: String,
    pub op: Op,
    pub value: Bound,
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Effect {
    Deny,
    Delay,
    Ask,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    pub id: String,
    pub effect: Effect,
    pub action: String,
    #[serde(default)]
    pub when: Vec<Condition>,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// How many different people must approve. Without it, one.
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub people: Option<Number>,
}
impl Policy {
    /// Deny and ask policies only stop a call or ask about it.
    pub fn is_strict(&self) -> bool {
        self.effect != Effect::Delay
    }
    pub fn people(&self) -> u8 {
        self.people.as_ref().map_or(1, |it| js::as_f64(it) as u8)
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Window {
    Minute,
    Hour,
    Day,
}
impl Window {
    fn of(self) -> (f64, &'static str) {
        match self {
            Self::Minute => (60_000.0, "minute"),
            Self::Hour => (3_600_000.0, "hour"),
            Self::Day => (86_400_000.0, "day"),
        }
    }
    pub fn ms(self) -> f64 {
        self.of().0
    }
    pub fn word(self) -> &'static str {
        self.of().1
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Limit {
    pub id: String,
    pub action: String,
    pub max: Number,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub per: Option<Window>,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub sum: Option<String>,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub items: Option<Vec<String>>,
}

pub type Checked = Result<(), String>;
pub fn check(ok: bool, message: &str) -> Checked {
    if ok { Ok(()) } else { Err(message.into()) }
}
/// Between `min` and `max` characters.
pub fn sized(text: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&js::len(text))
}
pub fn is_whole(n: &Number, min: f64) -> bool {
    let n = js::as_f64(n);
    n.fract() == 0.0 && n >= min && n <= 9_007_199_254_740_991.0
}
pub fn unique_ids<'a>(ids: impl Iterator<Item = &'a str>) -> bool {
    let mut seen = std::collections::HashSet::new();
    ids.into_iter().all(|id| seen.insert(id))
}

pattern!(ID, r"^[a-z0-9][a-z0-9_-]{0,63}$");
pattern!(GLOB, r"^[a-z0-9_.*-]{1,128}$");
impl Policy {
    pub fn validate(&self) -> Checked {
        check(ID.is_match(&self.id), "id: use lowercase letters, digits, _ and -")?;
        check(GLOB.is_match(&self.action), "action: use an action id or glob like gmail.*")?;
        check(self.when.len() <= 10, "when: at most 10 conditions")?;
        if let Some(people) = &self.people {
            check(self.effect == Effect::Ask, "people: only a policy with \"effect\": \"ask\" can have it")?;
            check(
                is_whole(people, 2.0) && js::as_f64(people) <= 10.0,
                "people: a whole number from 2 to 10",
            )?;
        }
        for it in &self.when {
            check(sized(&it.param, 1, 64), "when.param: 1 to 64 characters")?;
            let numeric = matches!(it.op, Op::Gt | Op::Gte | Op::Lt | Op::Lte);
            check(
                match &it.value {
                    Bound::Text(text) => !numeric && sized(text, 1, 256),
                    Bound::Number(_) => numeric,
                },
                "when.value: a text for text operators, a number for gt, gte, lt and lte",
            )?;
        }
        check(self.reason.as_ref().is_none_or(|r| sized(r, 1, 200)), "reason: 1 to 200 characters")
    }
}
impl Limit {
    pub fn validate(&self) -> Checked {
        check(ID.is_match(&self.id), "id: use lowercase letters, digits, _ and -")?;
        check(GLOB.is_match(&self.action), "action: use an action id or glob like gmail.*")?;
        let param = |name: &String| sized(name, 1, 64);
        check(
            match (&self.per, &self.sum, &self.items) {
                (Some(_), None, None) => is_whole(&self.max, 1.0),
                (Some(_), Some(sum), None) => js::as_f64(&self.max) > 0.0 && param(sum),
                (None, None, Some(items)) => {
                    is_whole(&self.max, 1.0) && (1..=10).contains(&items.len()) && items.iter().all(param)
                }
                _ => false,
            },
            "needs max with per, with per and sum, or with items",
        )
    }
}

pub fn matches_action(glob: &str, action: &str) -> bool {
    let (glob, action) = (glob.as_bytes(), action.as_bytes());
    let (mut g, mut a, mut star, mut from) = (0, 0, None, 0);
    while a < action.len() {
        if glob.get(g) == Some(&b'*') {
            star = Some(g);
            g += 1;
            from = a;
        } else if glob.get(g) == Some(&action[a]) {
            g += 1;
            a += 1;
        } else if let Some(at) = star {
            g = at + 1;
            from += 1;
            a = from;
        } else {
            return false;
        }
    }
    glob[g..].iter().all(|c| *c == b'*')
}

pattern!(QUOTED_NAME, r#"^"[^"]*"$"#);
fn clean(text: &str) -> String {
    let text = js::nfkc(text).replace(['\u{200b}', '\u{200c}', '\u{200d}', '\u{2060}', '\u{feff}'], "");
    trim(&text).to_owned()
}
const SEPARATORS: [char; 4] = [',', ';', '\n', '\r'];

/// An @ with something on both sides, in a text without spaces.
fn has_address(text: &str) -> bool {
    text.match_indices('@').any(|(at, _)| at > 0 && at + 1 < text.len())
}
/// `x@y` in `Name <x@y>` or `"Name" <x@y>`
fn display_address(text: &str) -> Option<&str> {
    let open = text.rfind('<')?;
    let address = trim(text.strip_suffix('>')?.get(open + 1..)?);
    let name = text[..open].trim_end_matches(is_space);
    ((QUOTED_NAME.is_match(name) || !name.contains(['<', '>', '@', '"']))
        && !address.contains(|c| c == '<' || c == '>' || is_space(c))
        && has_address(address))
    .then_some(address)
}

/// Splits a list on `,`, `;` and line breaks, not inside a quoted name or `<...>`. If one of these
/// stays open, a trick to hide separators, it splits on every separator.
pub fn split_list(text: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut start = 0;
    let (mut quoted, mut bracketed) = (false, false);
    for (at, c) in text.char_indices() {
        match c {
            '"' if !bracketed => quoted = !quoted,
            '<' if !quoted => bracketed = true,
            '>' if !quoted => bracketed = false,
            c if SEPARATORS.contains(&c) && !quoted && !bracketed => {
                parts.push(&text[start..at]);
                start = at + 1;
            }
            _ => {}
        }
    }
    parts.push(&text[start..]);
    if quoted || bracketed {
        parts = text.split(SEPARATORS).collect();
    }
    let mut out: Vec<String> = Vec::new();
    for piece in parts {
        let piece = trim(piece);
        if piece.matches('@').count() >= 2 && display_address(&clean(piece)).is_none() {
            let found: Vec<_> = piece
                .split(|c| is_space(c) || ['<', '>', '"', '\'', ',', ';'].contains(&c))
                .filter(|it| has_address(it))
                .map(str::to_owned)
                .collect();
            if !found.is_empty() {
                out.extend(found);
                continue;
            }
        }
        if !piece.is_empty() {
            out.push(piece.to_owned());
        }
    }
    out
}

/// Text as conditions compare it: `Name <X@y.com>` and `mailto:x@y.com` are `x@y.com`.
pub fn normalize_text(text: &str) -> String {
    let value = clean(text);
    let mut it = display_address(&value).unwrap_or(&value);
    for quote in ['"', '\''] {
        if let Some(inner) = it.strip_prefix(quote).and_then(|rest| rest.strip_suffix(quote)) {
            it = inner;
            break;
        }
    }
    it = trim(it);
    if it.get(..7).is_some_and(|start| start.eq_ignore_ascii_case("mailto:")) {
        it = &it[7..];
    }
    it.to_lowercase()
}

fn address_leaves<'a>(value: &'a Value, depth: usize, out: &mut Vec<&'a str>) {
    match value {
        Value::String(text) if text.contains('@') => out.push(text),
        Value::Array(items) if depth < 5 => {
            items.iter().for_each(|it| address_leaves(it, depth + 1, out));
        }
        Value::Object(object) if depth < 5 => {
            object.values().for_each(|it| address_leaves(it, depth + 1, out));
        }
        _ => {}
    }
}

/// The values of a param as normalised texts. `None` is one that nobody can read as text.
pub fn values_of(value: Option<&Value>) -> Vec<Option<String>> {
    let texts = |text: &str, out: &mut Vec<Option<String>>| {
        for item in split_list(text) {
            if js::has_long_run(&item) {
                out.push(None);
            } else {
                out.extend(Some(normalize_text(&item)).filter(|it| !it.is_empty()).map(Some));
            }
        }
    };
    let mut out = Vec::new();
    for item in items_of(value) {
        match item {
            Value::String(text) => texts(text, &mut out),
            Value::Number(n) => out.push(Some(js::number(js::as_f64(n)))),
            other => {
                let mut leaves = Vec::new();
                address_leaves(other, 0, &mut leaves);
                if leaves.is_empty() {
                    out.push(None);
                }
                leaves.into_iter().for_each(|leaf| texts(leaf, &mut out));
            }
        }
    }
    out
}
fn items_of(value: Option<&Value>) -> &[Value] {
    match value {
        None | Some(Value::Null) => &[],
        Some(Value::Array(items)) => items,
        Some(one) => std::slice::from_ref(one),
    }
}

const CURRENCY: &str =
    "(?:[$€£¥₹₩₽¢]|(?i-u:usd|eur|gbp|jpy|inr|cny|cad|aud|chf|sek|nok|dkk|nzd|sgd|hkd|krw|brl|mxn|zar))?";
pattern!(AMOUNT, format!("^{CURRENCY}[{SPACE}]*([+-]?[0-9.,]+)[{SPACE}]*{CURRENCY}$"));
pattern!(PLAIN_NUMBER, r"^[+-]?(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.[0-9]+)?$");
/// A number from 1500, "1,500", "$1500" or "1500 USD". Nothing for "1.5k": that is never small.
pub fn parse_amount(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(n) => Some(js::as_f64(n)).filter(|n| n.is_finite()),
        Value::String(text) => {
            let text = clean(text);
            let digits = AMOUNT.captures(&text)?.get(1)?.as_str();
            PLAIN_NUMBER.is_match(digits).then(|| digits.replace(',', "").parse().ok())?
        }
        _ => None,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Match {
    Yes,
    No,
    Unknown,
}
#[derive(Debug, Serialize)]
pub struct Matched {
    pub result: Match,
    /// For "unknown", such as "couldn't read amount, needs your review".
    pub notes: Vec<String>,
}
pub fn needs_review(param: &str) -> String {
    format!("couldn't read {param}, needs your review")
}

/// A deny needs one value that matches (`any`), a delay needs all of them.
fn check_condition(it: &Condition, params: &Object, any: bool) -> Match {
    let raw = params.get(&it.param);
    let tests: Vec<Option<bool>> = match &it.value {
        Bound::Number(bound) => {
            let bound = js::as_f64(bound);
            items_of(raw)
                .iter()
                .map(|item| {
                    parse_amount(Some(item)).map(|n| match it.op {
                        Op::Gt => n > bound,
                        Op::Gte => n >= bound,
                        Op::Lt => n < bound,
                        _ => n <= bound,
                    })
                })
                .collect()
        }
        Bound::Text(needle) => {
            let needle = clean(needle).to_lowercase();
            values_of(raw)
                .into_iter()
                .map(|item| {
                    item.map(|item| match it.op {
                        Op::Equals => item == needle,
                        Op::NotEquals => item != needle,
                        Op::Contains => item.contains(&needle),
                        Op::NotContains => !item.contains(&needle),
                        Op::StartsWith => item.starts_with(&needle),
                        Op::NotStartsWith => !item.starts_with(&needle),
                        Op::EndsWith => item.ends_with(&needle),
                        _ => !item.ends_with(&needle),
                    })
                })
                .collect()
        }
    };
    if tests.is_empty() {
        Match::No
    } else if tests.contains(&Some(any)) {
        if any { Match::Yes } else { Match::No }
    } else if tests.contains(&None) {
        Match::Unknown
    } else if any {
        Match::No
    } else {
        Match::Yes
    }
}

/// All conditions must hold.
pub fn evaluate(policy: &Policy, action: &str, params: &Object) -> Matched {
    let no = Matched { result: Match::No, notes: vec![] };
    if !matches_action(&policy.action, action) {
        return no;
    }
    let mut notes = vec![];
    for it in &policy.when {
        match check_condition(it, params, policy.is_strict()) {
            Match::No => return no,
            Match::Unknown => notes.push(needs_review(&it.param)),
            Match::Yes => {}
        }
    }
    Matched { result: if notes.is_empty() { Match::Yes } else { Match::Unknown }, notes }
}
