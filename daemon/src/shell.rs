//! What a command line says, as far as rule 1c reads it. Everything takes linear time.
use crate::checks::tick;
use crate::js::{self, SPACE, basename, is_space, is_word, pattern};

#[derive(Default)]
struct Frame {
    words: Vec<String>,
    word: String,
    in_word: bool,
    quoted: bool,
    until: Option<char>,
}
impl Frame {
    fn end_word(&mut self) {
        if self.in_word {
            self.words.push(std::mem::take(&mut self.word));
        }
        self.word.clear();
        self.in_word = false;
    }
    fn end_segment(&mut self, segments: &mut Vec<Vec<String>>) {
        self.end_word();
        if !self.words.is_empty() {
            segments.push(std::mem::take(&mut self.words));
        }
    }
}

/// The words of each command, without quotes. What stands in `$(...)` and backticks are commands
/// of their own.
pub fn segments(text: &str) -> Vec<Vec<String>> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut stack: Vec<Frame> = Vec::new();
    let mut f = Frame::default();
    let open = |f: &mut Frame, stack: &mut Vec<Frame>, until: char| {
        stack.push(std::mem::replace(f, Frame { until: Some(until), ..Frame::default() }));
    };
    let close = |f: &mut Frame, stack: &mut Vec<Frame>, out: &mut Vec<Vec<String>>| {
        f.end_segment(out);
        *f = stack.pop().unwrap_or_default();
        f.word.push_str("$(…)");
        f.in_word = true;
    };
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();
        i += 1;
        if f.quoted {
            match (c, next) {
                ('\\', Some(next)) => {
                    f.word.push(next);
                    i += 1;
                }
                ('"', _) => f.quoted = false,
                ('$', Some('(')) => {
                    i += 1;
                    open(&mut f, &mut stack, ')');
                }
                ('`', _) => open(&mut f, &mut stack, '`'),
                _ => f.word.push(c),
            }
            continue;
        }
        match (c, next) {
            ('\'', _) => {
                let end = chars[i..].iter().position(|it| *it == '\'').map_or(chars.len(), |n| i + n);
                f.word.extend(&chars[i..end]);
                f.in_word = true;
                i = end + 1;
            }
            ('"', _) => {
                f.quoted = true;
                f.in_word = true;
            }
            ('\\', Some(next)) => {
                f.word.push(next);
                f.in_word = true;
                i += 1;
            }
            ('$', Some('(')) => {
                i += 1;
                open(&mut f, &mut stack, ')');
            }
            ('`', _) if f.until == Some('`') => close(&mut f, &mut stack, &mut out),
            ('`', _) => open(&mut f, &mut stack, '`'),
            (')', _) if f.until == Some(')') => close(&mut f, &mut stack, &mut out),
            ('\n' | ';' | '&' | '|' | '(' | ')', _) => f.end_segment(&mut out),
            _ if is_space(c) => f.end_word(),
            _ => {
                f.word.push(c);
                f.in_word = true;
            }
        }
    }
    f.end_segment(&mut out);
    while !stack.is_empty() {
        close(&mut f, &mut stack, &mut out);
    }
    out
}

const PREFIXES: &[&str] = &[
    "sudo", "doas", "env", "nohup", "time", "exec", "command", "builtin", "nice", "xargs", "stdbuf",
    "timeout", "then", "do", "else", "if", "while", "until", "!",
];
const OPTIONS_WITH_VALUE: &[&str] = &["-u", "-g", "-n", "-c", "-C", "-D", "-s", "-k", "-t"];
pub const RUNTIMES: &[&str] = &["node", "nodejs", "tsx", "ts-node", "bun", "deno"];
const SHELLS: &[&str] = &["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish", "busybox"];
const RUNS_INPUT: &[&str] = &["source", ".", "eval", "script", "tee", "xargs"];
const SSH_OPTIONS: &[&str] = &[
    "-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-p", "-Q", "-R",
    "-S", "-W", "-w",
];

pub struct Command<'a> {
    pub name: &'a str,
    pub raw: &'a str,
    pub args: &'a [String],
}
pattern!(ASSIGNMENT, r"^[A-Za-z_][A-Za-z0-9_]*=");
/// The command itself, after `sudo -u x` and the like.
pub fn command_of(words: &[String]) -> Option<Command<'_>> {
    let mut i = 0;
    while let Some(raw) = words.get(i) {
        i += 1;
        if ASSIGNMENT.is_match(raw) {
            continue;
        }
        let name = basename(raw);
        if !PREFIXES.contains(&name) {
            return Some(Command { name, raw, args: &words[i..] });
        }
        while let Some(option) = words.get(i).filter(|it| it.starts_with('-')) {
            i += if OPTIONS_WITH_VALUE.contains(&option.as_str()) { 2 } else { 1 };
        }
        if name == "timeout" && words.get(i).is_some_and(|it| it.starts_with(|c: char| c.is_ascii_digit())) {
            i += 1;
        }
    }
    None
}

pattern!(HOME_COMMAND, r"^\$\{?HOME\}?(?:/|$)");
pattern!(RANGE, r"(?i-u)[a-z0-9]-[a-z0-9]");
pattern!(DECODE, r"(?i-u)^-[a-z]*d");
/// The tool that makes a text which nobody can check.
pub fn obfuscation_of(words: &[String]) -> Option<&'static str> {
    let Command { name, raw, args } = command_of(words)?;
    if raw.starts_with("${!") {
        return Some("${!var}");
    }
    if raw.starts_with('$') && !HOME_COMMAND.is_match(raw) {
        return Some("a command name built at run time");
    }
    let any = |test: &dyn Fn(&str) -> bool| args.iter().any(|it| test(it));
    let (what, is) = match name {
        "base64" => ("base64 -d", any(&|it| it == "--decode" || DECODE.is_match(it))),
        "openssl" => ("openssl -d", any(&|it| it == "-d")),
        "xxd" => ("xxd -r", any(&|it| it.starts_with("-r"))),
        "rev" => ("rev", true),
        "tr" => ("tr with ranges", any(&|it| !it.starts_with('-') && RANGE.is_match(it))),
        "eval" => ("eval", true),
        "printf" => ("printf %b", any(&|it| it.contains("%b"))),
        _ => return None,
    };
    is.then_some(what)
}

pattern!(LETTERS, r"(?i-u)^-[a-z]+$");
/// The scripts that a command hands on: `sh -c '...'`, `eval ...`, `ssh host '...'`.
pub fn scripts_of(words: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < words.len() {
        let name = basename(&words[i]);
        let options = |from: usize| words[from..].iter().take_while(|it| it.starts_with('-'));
        if SHELLS.contains(&name) || name == "script" || name == "su" {
            let at = options(i + 1)
                .position(|it| it == "--command" || (LETTERS.is_match(it) && it.contains(['c', 'C'])));
            if let Some(n) = at {
                i += n + 2;
                out.extend(words.get(i).cloned());
            }
        } else if name == "eval" {
            out.push(words[i + 1..].join(" "));
            break;
        } else if name == "ssh" {
            let mut j = i + 1;
            while let Some(option) = words.get(j).filter(|it| it.starts_with('-')) {
                j += if SSH_OPTIONS.contains(&option.as_str()) { 2 } else { 1 };
            }
            if j + 1 < words.len() {
                out.push(words[j + 1..].join(" "));
            }
            break;
        }
        i += 1;
    }
    out
}

/// Whether a command can run what one of its readers shows: `cat x | node`.
pub fn runs_what_it_reads(text: &str) -> bool {
    segments(text).iter().any(|words| {
        command_of(words).is_some_and(|it| {
            RUNTIMES.contains(&it.name)
                || SHELLS.contains(&it.name)
                || RUNS_INPUT.contains(&it.name)
                || it.raw.contains('/')
        })
    })
}

/// What a shell, printf or `$'...'` makes of `\x41` and the like. Any other `\c` is `c`.
pub fn unescape(text: &str) -> String {
    if !text.contains('\\') {
        return text.to_owned();
    }
    let chars: Vec<char> = text.chars().collect();
    let digits = |from: usize, max: usize, radix: u32| {
        chars[from.min(chars.len())..].iter().take(max).take_while(|c| c.is_digit(radix)).count()
    };
    // Two halves of one character can come from two escapes.
    let mut out: Vec<u16> = Vec::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let Some(next) = chars.get(i + 1).copied().filter(|_| c == '\\') else {
            out.extend(c.encode_utf16(&mut [0; 2]).iter());
            i += 1;
            continue;
        };
        i += 2;
        let (from, count, end) = match next {
            'x' => (i, digits(i, 2, 16), 0),
            'u' if chars.get(i) == Some(&'{') => {
                let n = digits(i + 1, 6, 16);
                (i + 1, if chars.get(i + 1 + n) == Some(&'}') { n } else { 0 }, 1)
            }
            'u' => (i, if digits(i, 4, 16) == 4 { 4 } else { 0 }, 0),
            'U' => (i, if digits(i, 8, 16) == 8 { 8 } else { 0 }, 0),
            '0'..='7' => (i - 1, digits(i - 1, 3, 8), 0),
            _ => (i, 0, 0),
        };
        if count == 0 {
            out.extend(next.encode_utf16(&mut [0; 2]).iter());
            continue;
        }
        let code: String = chars[from..from + count].iter().collect();
        let radix = if next.is_ascii_digit() { 8 } else { 16 };
        match u32::from_str_radix(&code, radix).unwrap_or(u32::MAX) {
            n @ 0..=0xffff => out.push(n as u16),
            n => out.extend(char::from_u32(n).into_iter().flat_map(|c| {
                let mut both = [0; 2];
                c.encode_utf16(&mut both);
                both
            })),
        }
        i = from + count + end;
    }
    String::from_utf16_lossy(&out)
}

const MAX_BRACE_VARIANTS: usize = 64;
const MAX_BRACE_TEXT: usize = 8 * 1024;
pub const MAX_SCAN: usize = 64 * 1024;
pattern!(BRACES, r"\{([^{},]*,[^{}]*)\}");
pub struct Expanded {
    pub variants: Vec<String>,
    pub capped: bool,
}
/// `a{b,c}d` as `abd` and `acd`.
fn expand_braces(text: &str) -> Expanded {
    let mut variants = vec![text.to_owned()];
    for _ in 0..8 {
        let mut next = Vec::new();
        let mut changed = false;
        for it in &variants {
            tick();
            let Some(found) = BRACES.captures(it) else {
                next.push(it.clone());
                continue;
            };
            changed = true;
            let (whole, inner) = (found.get(0).expect("the match"), found.get(1).expect("the words"));
            for word in inner.as_str().split(',') {
                next.push([&it[..whole.start()], word, &it[whole.end()..]].concat());
            }
            if next.len() > MAX_BRACE_VARIANTS {
                return Expanded { variants, capped: true };
            }
        }
        if !changed {
            return Expanded { variants, capped: false };
        }
        variants = next;
    }
    let capped = variants.iter().any(|it| BRACES.is_match(it));
    Expanded { variants, capped }
}
/// The braces of one text, every combination.
pub fn expand_all(text: &str) -> Expanded {
    if js::len(text) <= MAX_BRACE_TEXT {
        return expand_braces(text);
    }
    Expanded { variants: vec![text.to_owned()], capped: BRACES.is_match(text) }
}
/// The braces of a line that is made of several values: word by word, as a shell does it.
pub fn expand_words(line: &str) -> Expanded {
    let mut capped = false;
    let mut size = 0;
    let mut out = String::with_capacity(line.len());
    for piece in line.split_inclusive(is_space) {
        let word = piece.trim_end_matches(is_space);
        if !word.contains('{') {
            out.push_str(piece);
            continue;
        }
        if js::len(word) > MAX_BRACE_TEXT || size > MAX_SCAN {
            capped = true;
            out.push_str(piece);
            continue;
        }
        let words = expand_braces(word);
        capped |= words.capped;
        let text = words.variants.join(" ");
        size += js::len(&text);
        out.push_str(&text);
        out.push_str(&piece[word.len()..]);
    }
    let rest = expand_all(&out);
    Expanded { capped: capped || rest.capped, ..rest }
}

/// Whether a text is made of words, as names are (`UserProfileCard2Widget`).
fn is_identifier(text: &str) -> bool {
    let b = text.as_bytes();
    let run = |from: usize, test: fn(&u8) -> bool| b[from..].iter().take_while(|c| test(c)).count();
    let mut i = 0;
    while i < b.len() {
        let upper = run(i, u8::is_ascii_uppercase);
        let lower = run(i + upper, u8::is_ascii_lowercase);
        i += match (upper, lower) {
            (2.., 1..) => upper - 1,
            (2.., 0) => upper,
            (_, 2..) => upper + lower,
            _ => match run(i, u8::is_ascii_digit) {
                0 => return false,
                n => n,
            },
        };
    }
    true
}
pattern!(ENCODED, r"[A-Za-z0-9+/]{20,}={0,2}");
/// What looks like base64, and not like a path or a name.
pub fn blobs(text: &str) -> Vec<&str> {
    ENCODED
        .find_iter(text)
        .map(|it| it.as_str())
        .filter(|run| {
            let has = |test: fn(&u8) -> bool| run.as_bytes().iter().any(test);
            has(u8::is_ascii_uppercase)
                && has(u8::is_ascii_lowercase)
                && has(u8::is_ascii_digit)
                && run.trim_end_matches('=').split('/').any(|it| it.len() >= 16 && !is_identifier(it))
        })
        .collect()
}

/// A shell's pattern. `*` and `?` never match `/`, and a `[` that stays open is a plain character.
pub struct Glob(Vec<Part>);
enum Part {
    Star,
    One(Vec<(char, char)>, bool),
}
/// `[z-a]`
#[derive(Debug)]
pub struct BadPattern;
pub fn has_pattern(text: &str) -> bool {
    text.contains(['*', '?', '['])
}
impl Glob {
    pub fn new(glob: &str) -> Result<Self, BadPattern> {
        let glob: Vec<char> = glob.chars().collect();
        let mut parts = Vec::new();
        let mut i = 0;
        while i < glob.len() {
            let c = glob[i];
            let negated = c == '[' && matches!(glob.get(i + 1), Some('!' | '^'));
            let from = i + if negated { 2 } else { 1 };
            let start = if glob.get(from) == Some(&']') { from + 1 } else { from };
            let end = glob
                .get(start..)
                .filter(|_| c == '[')
                .and_then(|rest| rest.iter().position(|it| *it == ']'))
                .map(|n| start + n);
            i += 1;
            match (c, end) {
                ('*', _) if matches!(parts.last(), Some(Part::Star)) => {}
                ('*', _) => parts.push(Part::Star),
                ('?', _) => parts.push(Part::One(vec![('/', '/')], true)),
                (_, Some(end)) => {
                    // JavaScript reads `[!-x]` as "not from / to x" here.
                    let mut set: Vec<char> = if negated { vec!['/'] } else { vec![] };
                    set.extend(&glob[from..end]);
                    let mut ranges = Vec::new();
                    let mut n = 0;
                    while n < set.len() {
                        let to = if set.get(n + 1) == Some(&'-') { set.get(n + 2) } else { None };
                        let low = set[n];
                        n += if to.is_some() { 3 } else { 1 };
                        let high = *to.unwrap_or(&low);
                        if low > high {
                            return Err(BadPattern);
                        }
                        ranges.push((low, high));
                    }
                    parts.push(Part::One(ranges, negated));
                    i = end + 1;
                }
                _ => parts.push(Part::One(vec![(c, c)], false)),
            }
        }
        Ok(Self(parts))
    }

    /// The whole text. It follows every way to match side by side.
    pub fn matches(&self, text: &str) -> bool {
        let parts = &self.0;
        let last = parts.len();
        let is_star = |n: usize| matches!(parts.get(n), Some(Part::Star));
        let mut at = vec![false; last + 1];
        at[0] = true;
        for c in text.chars() {
            tick();
            let mut next = vec![false; last + 1];
            for n in (0..=last).filter(|n| at[*n]) {
                let after = if is_star(n) { n + 1 } else { n };
                next[n] |= is_star(n) && c != '/';
                if let Some(Part::One(ranges, negated)) = parts.get(after)
                    && ranges.iter().any(|(low, high)| (*low..=*high).contains(&c)) != *negated
                {
                    next[after + 1] = true;
                }
            }
            if !next.contains(&true) {
                return false;
            }
            at = next;
        }
        at[last] || (last > 0 && is_star(last - 1) && at[last - 1])
    }
}

/// What a runtime is asked to load: `import('./x.js')`, `from "x"`, `-r x`.
pub fn imports(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let at = |i: usize| chars.get(i).copied();
    let is = |i: usize, word: &str| {
        chars.get(i..i + word.len()).is_some_and(|it| it.iter().copied().eq(word.chars()))
    };
    let space = |i: usize| at(i).is_some_and(is_space);
    let after_space = |mut i: usize| {
        while space(i) {
            i += 1;
        }
        i
    };
    let is_quote = |c: Option<char>| matches!(c, Some('\'' | '"' | '`'));
    let text_of = |from: usize, to: usize| chars[from..to].iter().collect::<String>();
    // The name after it, and where that ends.
    let tail = |i: usize| -> Option<(usize, String)> {
        let start = after_space(i);
        let mut open = start;
        while at(open) == Some('\\') {
            open += 1;
        }
        if is_quote(at(open)) {
            let mut end = open + 1;
            while end < chars.len() && !is_quote(at(end)) {
                end += 1;
            }
            if end > open + 1 && at(end) == at(open) {
                return Some((end + 1, text_of(open + 1, end)));
            }
        }
        let from = start + usize::from(is_quote(at(start)));
        let mut end = from;
        while at(end).is_some_and(|c| !is_space(c) && !"'\"`);,".contains(c)) {
            end += 1;
        }
        (end > from).then(|| (end, text_of(from, end)))
    };
    let call = |i: usize| Some(after_space(i)).filter(|n| at(*n) == Some('(')).and_then(|n| tail(n + 1));
    let spaced = |i: usize| if space(i) { tail(i) } else { None };
    let found = |i: usize| {
        let word = i == 0 || !is_word(chars[i - 1]);
        let (import, require, from) =
            (word && is(i, "import"), word && is(i, "require"), word && is(i, "from"));
        None.or_else(|| if import { call(i + 6) } else { None })
            .or_else(|| if require { call(i + 7) } else { None })
            .or_else(|| if from { spaced(i + 4) } else { None })
            .or_else(|| if import { spaced(i + 6) } else { None })
            .or_else(|| {
                ["--import=", "--require=", "--loader=", "--experimental-loader="]
                    .iter()
                    .find(|it| is(i, it))
                    .and_then(|it| tail(i + it.len()))
            })
            .or_else(|| if is(i, "--require") { spaced(i + 9) } else { None })
            .or_else(|| if i == 0 && is(i, "-r") { spaced(i + 2) } else { None })
            .or_else(|| if space(i) && is(i + 1, "-r") { spaced(i + 3) } else { None })
    };
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        match found(i) {
            Some((end, name)) => {
                out.push(name);
                i = end;
            }
            None => i += 1,
        }
    }
    out
}

pattern!(REDIRECT, format!(r"(?:>{{1,2}}[{SPACE}]*)([^{SPACE};&|<>]+)"));
pattern!(TEE, format!(r"(?-u:\b)tee[{SPACE}]+(?:-a[{SPACE}]+)?([^{SPACE};&|<>]+)"));
/// The files that a command writes with `>`, `>>` or `tee`.
pub fn written(segment: &str) -> Vec<&str> {
    REDIRECT
        .captures_iter(segment)
        .chain(TEE.captures_iter(segment))
        .filter_map(|it| it.get(1).map(|it| it.as_str()))
        .collect()
}
