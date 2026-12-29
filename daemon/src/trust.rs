//! Learned trust: which calls are the same kind as one that the user approved
//! (packages/core/src/trust.ts and summary.ts). What nobody can read has no kind.
use crate::js::{self, Object, pattern};
use crate::keys::{derived, hmac};
use crate::name::tokenize;
use crate::policy::values_of;
use serde_json::{Value, json};

pattern!(
    RECIPIENTS,
    r"^(?:to|cc|bcc|(?:to|cc|bcc)?recipients?|(?:added)?attendee(?:s|emails)|invitees|guests)$"
);
pattern!(CHANNEL, r"^(?:channel|conversation|chat)(?:id)?$");
pattern!(REPOSITORY, r"^repo(?:sitory)?(?:name)?$");
pattern!(OWNER, r"^(?:repo)?owner$");
pattern!(
    OTHER,
    r"^(?:user|member|contact|person|people|customer|assignee|reviewer|phone|email|mail|address|destination|target|receiver|group|team|webhook|endpoint|host|domain|account|gist|project|board|workspace)(?:s|es|id|ids|name|names|number|numbers|address|addresses|url)?$"
);
pattern!(
    TEXT,
    r"^(?:subject|body|text|message|content|title|description|html|(?:html|text)body|body(?:html|text)|comment|notes?|caption|markdown)$"
);
pattern!(LINE, r"^(?:subject|title|caption)$");
pattern!(BREAK, r"[\p{Cc}\p{Zl}\p{Zp}]");
pattern!(MAILBOX, r"^(?i-u)[0-9A-Za-z_.!#$%&'*+/=?^`{|}~-]{1,64}@[a-z0-9.-]{1,253}$");
pattern!(PLAIN, r"^[\x21-\x7e]{1,200}$");
pattern!(NAME, r"^[\x20-\x7e]{1,200}$");
pattern!(PARAMETER, r"^[0-9A-Za-z_-]{1,64}$");
pattern!(ADDRESS, format!(r"^[^{}@]+@[\p{{L}}\p{{N}}\p{{M}}.-]+$", js::SPACE));
pattern!(DRAFT_ID, r"^draftid$");
pattern!(EVENT_ID, r"^eventid$");
pattern!(MESSAGE_ID, r"^messageid$");
pattern!(REPLY_ALL, r"^replyall$");
const MAX_RECIPIENTS: usize = 100_000;
const MAX_TARGETS: usize = 20;
const MAX_DEPTH: usize = 8;
const MAX_PARAMETERS: usize = 100;

fn plain_name(name: &str) -> String {
    name.to_lowercase().replace(['_', '-'], "")
}
/// The params with a name that `names` matches: at the top, or one level down.
fn values_named<'a>(params: &'a Object, names: &regex::Regex) -> Vec<&'a Value> {
    let named = |object: &'a Object| {
        object.iter().filter(|(name, _)| names.is_match(&plain_name(name))).map(|(_, value)| value)
    };
    let mut out: Vec<_> = named(params).collect();
    params.values().filter_map(Value::as_object).for_each(|it| out.extend(named(it)));
    out
}

struct Recipients {
    addresses: Vec<String>,
    unread: bool,
}
fn recipients_of(params: &Object) -> Recipients {
    let mut addresses = js::Notes::default();
    let mut unread = false;
    for value in values_named(params, &RECIPIENTS) {
        if js::len(&js::json(value)) > MAX_RECIPIENTS {
            unread = true;
            continue;
        }
        for item in values_of(Some(value)) {
            match item.filter(|it| ADDRESS.is_match(it)) {
                Some(address) => addresses.add(address),
                None => unread = true,
            }
        }
    }
    Recipients { addresses: addresses.0, unread }
}

/// `lengthOf(value) !== 0` of summary.ts
fn is_set(value: &Value) -> bool {
    match value {
        Value::Array(items) => !items.is_empty(),
        Value::Object(object) => !object.is_empty(),
        Value::String(text) => !text.is_empty(),
        Value::Number(n) => js::as_f64(n) != 0.0,
        Value::Bool(it) => *it,
        Value::Null => false,
    }
}
fn has(params: &Object, names: &regex::Regex) -> bool {
    values_named(params, names).into_iter().any(is_set)
}

/// Whether the call also reaches people that it does not name.
fn open_targets(server: &str, tool: &str, params: &Object) -> bool {
    let words = tokenize(tool);
    let word = |it: &str| words.iter().any(|word| word == it);
    let slack = tokenize(&format!("{server} {tool}")).iter().any(|it| it == "slack");
    if !slack && word("send") && has(params, &DRAFT_ID) || has(params, &EVENT_ID) {
        return true;
    }
    let replaces = |name: &str| {
        params.get(name).is_some_and(|value| {
            let only = Object::from_iter([("to".to_owned(), value.clone())]);
            !recipients_of(&only).addresses.is_empty()
        })
    };
    let all = word("all") || has(params, &REPLY_ALL);
    word("reply") && has(params, &MESSAGE_ID) && !(replaces("to") && (!all || replaces("cc")))
}

fn is_nobody(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::String(text) => text.is_empty(),
        Value::Array(items) => items.is_empty(),
        _ => false,
    }
}
fn is_addresses(value: &Value) -> bool {
    let items = value.as_array().map_or(std::slice::from_ref(value), Vec::as_slice);
    items.iter().all(|it| {
        it.as_str().is_some_and(|it| it.split([',', ';']).all(|one| MAILBOX.is_match(js::trim(one))))
    })
}

/// Who or what gets it: nothing if there is nobody, or if we cannot tell who all are.
fn targets_of(params: &Object) -> Option<Vec<String>> {
    let named = |names| -> Vec<&Value> {
        values_named(params, names).into_iter().filter(|value| !is_nobody(value)).collect()
    };
    let recipients = named(&RECIPIENTS);
    if recipients.len() > 1 || !recipients.iter().all(|it| is_addresses(it)) || !named(&OTHER).is_empty() {
        return None;
    }
    let found = recipients_of(params);
    if found.unread {
        return None;
    }
    let mut targets = found.addresses;
    if !targets.iter().all(|it| PLAIN.is_match(it)) {
        return None;
    }
    for (word, names) in [("channel ", &CHANNEL), ("repository ", &REPOSITORY), ("owner ", &OWNER)] {
        match values_named(params, names)[..] {
            [] => {}
            [Value::String(value)] if PLAIN.is_match(value) => targets.push(format!("{word}{value}")),
            _ => return None,
        }
    }
    // All of it is ASCII, so this is JavaScript's order too.
    targets.sort();
    (1..=MAX_TARGETS).contains(&targets.len()).then_some(targets)
}

/// Each parameter that is set, with its value, but a target and text for people without it.
fn parameters_of(params: &Object) -> Option<Vec<String>> {
    fn add(out: &mut Vec<String>, it: String) -> bool {
        out.push(it);
        out.len() <= MAX_PARAMETERS
    }
    fn walk(value: &Value, path: &str, names: &[String], out: &mut Vec<String>) -> bool {
        if names.len() > MAX_DEPTH {
            return false;
        }
        let with = |name: String| [names, &[name]].concat();
        match value {
            Value::Array(items) if !items.is_empty() => {
                return items.len() <= MAX_PARAMETERS
                    && items
                        .iter()
                        .enumerate()
                        .all(|(i, it)| walk(it, &format!("{path}[{i}]"), &with(String::new()), out));
            }
            Value::Object(object) if !object.is_empty() => {
                return object.iter().all(|(name, it)| {
                    if !PARAMETER.is_match(name) {
                        return false;
                    }
                    let plain = plain_name(name);
                    let at = if path.is_empty() { name.clone() } else { format!("{path}.{name}") };
                    let is = |target: &regex::Regex| names.len() < 2 && target.is_match(&plain);
                    if is(&RECIPIENTS) && is_nobody(it) {
                        return true;
                    }
                    if is(&RECIPIENTS) || is(&CHANNEL) || is(&REPOSITORY) || is(&OWNER) {
                        add(out, at)
                    } else {
                        walk(it, &at, &with(plain), out)
                    }
                });
            }
            _ => {}
        }
        if !value.is_boolean() && names.iter().all(|it| it.is_empty() || TEXT.is_match(it)) {
            let broken = value
                .as_str()
                .is_some_and(|text| names.iter().any(|it| LINE.is_match(it)) && BREAK.is_match(text));
            return !broken && add(out, path.to_owned());
        }
        let shown = js::json(value);
        NAME.is_match(&shown) && add(out, format!("{path}: {shown}"))
    }
    let mut out = vec![];
    let all = walk(&Value::Object(params.clone()), "", &[], &mut out);
    out.sort();
    all.then_some(out)
}

const PUBLIC_MAIL: &str = r"^(?:(?:google|g|rediff|fast|proton|hot|t-online|zoho|tuta|laposte|han|kpn|fox)?mail|outlook|live|msn|yahoo|ymail|rocketmail|icloud|me|mac|aol|gmx|web|proton|pm|hey|duck|zoho|yandex|ya|rambler|bk|inbox|list|qq|163|126|yeah|sina|sohu|naver|daum|nate|tutanota|tuta|posteo|mailbox|comcast|verizon|att|sbcglobal|bellsouth|cox|charter|shaw|rogers|btinternet|sky|bigpond|optusnet|orange|wanadoo|free|sfr|laposte|libero|virgilio|tiscali|alice|t-online|freenet|arcor|bluewin|telenet|skynet|ziggo|xs4all|uol|bol|terra|seznam|wp|o2|interia|onet)\.[a-z.]{2,6}$";
pattern!(PUBLIC, PUBLIC_MAIL);

/// The same call to anybody in the same domains, if all of them are the user's own.
fn anybody(targets: &[String], my_domains: &[String]) -> Option<Vec<String>> {
    let mut out = targets
        .iter()
        .map(|target| {
            let (name, domain) = target.split_once('@')?;
            let plain = |it: &str| !it.is_empty() && !it.contains([' ', '@']);
            let mine = my_domains.iter().any(|mine| {
                domain.strip_suffix(mine.as_str()).is_some_and(|it| it.is_empty() || it.ends_with('.'))
            });
            (plain(name) && !name.contains(['%', '!']) && plain(domain) && mine && !PUBLIC.is_match(domain))
                .then(|| format!("anybody at {domain}"))
        })
        .collect::<Option<Vec<_>>>()?;
    out.sort();
    out.dedup();
    Some(out)
}

pub struct Call<'a> {
    pub agent: &'a str,
    pub server: &'a str,
    pub tool: &'a str,
    pub tool_hash: Option<&'a str>,
    pub params: &'a Object,
}
/// The keys that can let this call wait and not ask: its own kind, and anybody in your domains.
pub fn trust_keys(secret: &[u8], call: &Call, my_domains: &[String]) -> Vec<String> {
    let Call { agent, server, tool, params, .. } = *call;
    let subject = || {
        let hash = call.tool_hash.filter(|it| !it.is_empty())?;
        if open_targets(server, tool, params) || ![agent, server, tool].iter().all(|it| NAME.is_match(it)) {
            return None;
        }
        let targets = targets_of(params)?;
        Some((hash, targets, parameters_of(params)?))
    };
    let Some((tool_hash, targets, parameters)) = subject() else { return vec![] };
    let key = derived(secret, "trust/v1");
    let wide = anybody(&targets, my_domains);
    [Some(targets), wide]
        .into_iter()
        .flatten()
        .map(|targets| {
            let message = json!({
                "purpose": "consent-layer/trust/v1", "agent": agent, "server": server, "tool": tool,
                "tool_hash": tool_hash, "targets": targets, "parameters": parameters,
            });
            js::base64url(&hmac(&key, js::canonical(&message).as_bytes()))
        })
        .collect()
}
