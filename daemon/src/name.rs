//! What the name of a tool says about its risk (packages/core/src/tool-name.ts, spec section 5).

/// Lowercase words of `snake_case`, `kebab-case` and `camelCase`. `HTMLParser` is html, parser.
pub fn tokenize(name: &str) -> Vec<String> {
    let chars: Vec<char> = name.chars().collect();
    let is = |i: usize, test: fn(&char) -> bool| chars.get(i).is_some_and(test);
    let mut out = String::new();
    for (i, c) in chars.iter().enumerate() {
        out.push(*c);
        let upper = char::is_ascii_uppercase;
        if is(i + 1, upper)
            && (c.is_ascii_lowercase()
                || c.is_ascii_digit()
                || (upper(c) && is(i + 2, char::is_ascii_lowercase)))
        {
            out.push(' ');
        }
    }
    out.to_lowercase()
        .split(|c: char| !c.is_ascii_lowercase() && !c.is_ascii_digit())
        .filter(|word| !word.is_empty())
        .map(str::to_owned)
        .collect()
}

const RISK_3_WORDS: &[&str] = &[
    "delete*",
    "remove*",
    "destroy*",
    "drop",
    "purge*",
    "wipe*",
    "erase*",
    "truncate*",
    "pay",
    "payment*",
    "payout*",
    "charge*",
    "refund*",
    "transfer*",
    "share*",
    "invite*",
    "grant*",
    "revoke*",
    "permission*",
    "merge*",
];
const READ_VERBS: &[&str] =
    &["get", "list", "read", "search", "find", "query", "describe", "view", "lookup", "count"];
const WRITE_VERBS: &[&str] = &[
    "send",
    "post",
    "reply",
    "forward",
    "publish",
    "submit",
    "upload",
    "push",
    "commit",
    "deploy",
    "create",
    "add",
    "insert",
    "append",
    "write",
    "save",
    "set",
    "put",
    "patch",
    "update",
    "upsert",
    "edit",
    "modify",
    "change",
    "replace",
    "rename",
    "move",
    "copy",
    "fork",
    "archive",
    "restore",
    "import",
    "sync",
    "apply",
    "run",
    "rerun",
    "execute",
    "exec",
    "trigger",
    "dispatch",
    "install",
    "start",
    "stop",
    "restart",
    "cancel",
    "reset",
    "enable",
    "disable",
    "approve",
    "reject",
    "accept",
    "decline",
    "assign",
    "close",
    "lock",
    "unlock",
    "mark",
    "schedule",
    "book",
    "order",
    "buy",
    "sign",
    "follow",
    "subscribe",
    "unsubscribe",
    "star",
    "unstar",
    "mute",
    "block",
    "ban",
];
const EXEC_WORDS: &[&str] = &[
    "exec*",
    "shell*",
    "bash",
    "zsh",
    "sh",
    "fish",
    "powershell",
    "pwsh",
    "cmd",
    "terminal*",
    "eval*",
    "subprocess*",
    "spawn*",
];
const RUN_VERBS: &[&str] = &["run", "invoke", "launch"];
const RUN_OBJECTS: &[&str] = &["command*", "cmd*", "script*", "code", "program*"];

fn has(tokens: &[String], words: &[&str]) -> bool {
    tokens.iter().any(|token| {
        words.iter().any(|word| match word.strip_suffix('*') {
            Some(stem) => token.starts_with(stem),
            None => token == word,
        })
    })
}

/// Whether the name of a tool, a server or an action says that it runs commands or code.
pub fn runs_commands(name: &str) -> bool {
    let tokens = tokenize(name);
    has(&tokens, EXEC_WORDS) || (has(&tokens, RUN_VERBS) && has(&tokens, RUN_OBJECTS))
}

pub fn infer_risk(tool: &str) -> u8 {
    let tokens = tokenize(tool);
    if runs_commands(tool) || has(&tokens, RISK_3_WORDS) {
        return 3;
    }
    let read_only = !tokens.is_empty() && has(&tokens[..1], READ_VERBS) && !has(&tokens[1..], WRITE_VERBS);
    if read_only { 0 } else { 2 }
}

/// Also counts the server: in one named "terminal" or "shell", each tool runs commands.
pub fn risk_by_name(server: &str, tool: &str) -> u8 {
    if runs_commands(server) { 3 } else { infer_risk(tool) }
}
