import { readdirSync, statSync } from "node:fs";
import { basename, dirname, extname, relative, resolve } from "node:path";
import { runsCommands, tokenize } from "./manifest.js";
import {
  MAX_LOOKUPS,
  type PackageNames,
  isOwnCode,
  packageName,
} from "./own-package.js";
import {
  DISTINCTIVE_NAMES,
  MAX_PATH_BYTES,
  type ProtectedPaths,
  type TargetCache,
  expandHome,
  isPathName,
  newTargetCache,
  pathForms,
  pathReach,
} from "./protected-paths.js";

export interface ProtectedCommandCheck {
  /** The call reaches Consent Layer itself: DENY. */
  hit?: { param: string; what: string };
  /** What needs the user's review (ASK, `needs_review`), one note each, naming the param. */
  review?: string[];
}

const MAX_DEPTH = 4;
const MAX_STRINGS = 200;
const MAX_PATH_TOKENS = 200;
const MAX_BRACE_VARIANTS = 64;
/** A string longer than this is asked about without being read. */
const MAX_SCAN = 64 * 1024;
/** Braces are expanded only in strings up to this long (64 variants of each). */
const MAX_BRACE_TEXT = 8 * 1024;
/** All the text one call may make rule 1c read; past it, the rest is asked about. */
const MAX_TOTAL_SCAN = 2 * 1024 * 1024;
/** A param is a command by its last word (`shell_command`, `run_args`), never a prefix (`scriptId`). */
const COMMAND_PARAM = new Set([
  "command", "commands", "cmd", "cmds", "cmdline", "script", "scripts", "args", "argv",
  "argument", "arguments", "shell", "exec",
]); // prettier-ignore
/** What holds a command's arguments, given apart from it (`command: "node", args: ["-e", …]`). */
const ARGS_PARAM = new Set(["args", "argv", "argument", "arguments"]);
/** In a list under one of these, each item is a command of its own, not a word of one. */
const COMMAND_LISTS = new Set(["commands", "cmds", "scripts"]);
/** The directory a call runs in, by the whole name: `cwd`, `workdir`, `working_directory`. */
const CWD_PARAM = new Set(["cwd", "workdir", "workingdirectory"]);
const API_CLIS = [
  "approve",
  "enroll",
  "passkeys",
  "consent-setup",
  "consent-migrate",
];
/** By name: what `node`, `tsx`, ... is given first. `consent-layer` is the npm package's command. */
const CLI_NAMES = new Set([...API_CLIS, "consent-layer"]);
/**
 * By place, in any folder: an installed gateway does not know where a checkout is. Another project
 * with exactly `apps/api/dist/approve.js` is denied too (accepted, docs/policies.md).
 */
const CLI_PLACES = `apps/api/dist/(?:${API_CLIS.join("|")})`;
const CLI_PLACE = new RegExp(
  `(?:^|/)(?:${CLI_PLACES}(?:\\.js)?|consent-layer\\.mjs)$`,
);
/** The same in any text, such as a list in a script; not `approve.js.map` or `my-apps/api/...`. */
const CLI_IN_TEXT = new RegExp(
  `(?<![\\w.-])(?:${CLI_PLACES}\\.js|consent-layer\\.mjs)(?![\\w-]|\\.\\w)`,
);
/** By package: the files in its `dist`, and what its folder is called in a checkout or by npm. */
const CLI_PACKAGES = [
  {
    name: "@consent-layer/api",
    folders: ["api"],
    // consent-setup.js's old name: too common to go by its place.
    files: [...API_CLIS, "setup"].flatMap((name) => [name, `${name}.js`]),
  },
  {
    name: "consent-layer",
    folders: ["consent-layer", "cli"],
    files: ["consent-layer.mjs"],
  },
];
const RUNTIMES = new Set(["node", "nodejs", "tsx", "ts-node", "bun", "deno"]);
/** A segment that only searches or reads history mentions a CLI name; it does not run it. */
const SEARCHES = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);
const GIT_READS = new Set([
  "log",
  "grep",
  "show",
  "diff",
  "blame",
  "commit",
  "status",
]);
/** Files whose content runs later: a write to one is asked about. */
const RUNS_LATER = new Set([
  ".gitconfig", "package.json", "makefile", "gnumakefile", ".bashrc", ".bash_profile", ".bash_login",
  ".bash_logout", ".profile", ".zshrc", ".zprofile", ".zshenv", ".zlogin", ".zlogout", ".kshrc",
  ".cshrc", ".tcshrc", "config.fish",
]); // prettier-ignore
/** Commands that only show a file: reading a CLI entry file is fine, running or copying it is not. */
const READERS = new Set([
  "cat", "head", "tail", "less", "more", "bat", "batcat", "nl", "wc", "file", "stat", "ls", "diff",
  "cmp", "md5sum", "sha1sum", "sha256sum", "sha512sum", "od", "hexdump", "strings", "du",
]); // prettier-ignore
/** Commands that, anywhere in a command, can run or copy what a reader shows: `cat x | node`. */
const RUNS_INPUT = new Set(["source", ".", "eval", "script", "tee", "xargs"]);
/** Words before the command itself: `sudo -u x eval ...` runs `eval`. */
const PREFIXES = new Set([
  "sudo", "doas", "env", "nohup", "time", "exec", "command", "builtin", "nice", "xargs",
  "stdbuf", "timeout", "then", "do", "else", "if", "while", "until", "!",
]); // prettier-ignore
/** Options of those prefixes that take a value (`sudo -u user`, `nice -n 10`, `env -u NAME`). */
const OPTS_WITH_VALUE = new Set([
  "-u",
  "-g",
  "-n",
  "-c",
  "-C",
  "-D",
  "-s",
  "-k",
  "-t",
]);
const CLI_SCRIPT = /consent:[a-z]/;
const KEY_HELPERS = /signservicetoken|approversecretfile|readkeyfile/;
const RUNS_CLI = "runs a Consent Layer command";

const isCommandParam = (name: string) =>
  COMMAND_PARAM.has(tokenize(name).at(-1) ?? "");

interface Value {
  /** The top-level param, named in reasons. */
  param: string;
  value: string;
  /** Under a path-like key (`path`, `files[].path`): a path, not content. */
  isPath: boolean;
}

/**
 * An argument as one word of a command line, quoted as a shell needs it: all of it is plain text.
 * In single quotes as it is, or, with one of those in it, in double quotes with `"`, `$`, a backtick
 * and a backslash that would count escaped (not the one in `d\x69st`, which the program may read).
 * An option stays outside the quotes (`--import='/a b/x.js'`), and an operator as it is: a tool may
 * hand the whole line to a shell.
 */
const quoted = (arg: string) => {
  if (
    arg.length > MAX_SCAN ||
    /^[;&|<>]+$/.test(arg) ||
    !/[\s;&|<>()"'`\\$]/.test(arg)
  )
    return arg;
  const option = /^-[\w-]+=/.exec(arg)?.[0] ?? "";
  const rest = arg.slice(option.length);
  return rest.includes("'")
    ? `${option}"${rest.replace(/["$`]|\\(?=["\\$`\n]|$)/g, "\\$&")}"`
    : `${option}'${rest}'`;
};

/** A param's strings as part of a command line: `text` is one already, the rest are its words. */
interface Part {
  param: string;
  words: string[];
  text: boolean;
}

/** The one line that a command and its arguments make; no more once it is too long to read. */
function commandLine(parts: Part[]): string {
  let line = "";
  for (const { words, text } of parts)
    for (const word of words) {
      // Quoted last: NFKC makes a quote of `＇`, and a joined line can take an escape apart.
      line += ` ${text ? asRead(word) : quoted(asRead(word))}`;
      if (line.length > MAX_SCAN) return line;
    }
  return line.trim();
}

/**
 * Every string at any depth; params where a cap stopped the walk are returned too (fail closed).
 * Also each command with the args beside it (`lines`, to join only once no string on its own is a
 * DENY: reading them takes time), and the directories calls run in.
 */
function walk(params: Record<string, unknown>) {
  const values: Value[] = [];
  const capped = new Set<string>();
  const lines: { param: string; parts: Part[] }[] = [];
  const cwds: { param: string; dir: string }[] = [];
  /** Adds to `words` the strings of `value` itself, not those of an object in it. */
  const visit = (
    value: unknown,
    depth: number,
    param: string,
    isPath: boolean,
    words: string[] = [],
  ) => {
    const holds =
      typeof value === "string" ||
      (Array.isArray(value)
        ? value.length > 0
        : !!value &&
          typeof value === "object" &&
          Object.keys(value).length > 0);
    if (!holds) return words;
    if (depth > MAX_DEPTH || values.length >= MAX_STRINGS) {
      capped.add(param);
      return words;
    }
    if (typeof value === "string") {
      values.push({ param, value, isPath });
      words.push(value);
    } else if (Array.isArray(value))
      for (const item of value) visit(item, depth + 1, param, isPath, words);
    else visitEntries(value as object, depth + 1, param);
    return words;
  };
  const visitEntries = (object: object, depth: number, top?: string) => {
    const commands: Part[] = [];
    const args: Part[] = [];
    for (const [key, item] of Object.entries(object)) {
      const param = top ?? key;
      // A key is a string too: `{ args: { "pnpm consent:approve": "" } }`.
      if (top !== undefined) visit(key, depth, param, false);
      const words = visit(item, depth, param, isPathName(key)).filter(Boolean);
      if (!words.length) continue;
      const part = { param, words, text: typeof item === "string" };
      const name = tokenize(key);
      const last = name.at(-1) ?? "";
      if (ARGS_PARAM.has(last)) args.push(part);
      else if (COMMAND_LISTS.has(last) && Array.isArray(item)) continue;
      else if (COMMAND_PARAM.has(last)) commands.push(part);
      else if (typeof item === "string" && CWD_PARAM.has(name.join("")))
        cwds.push({ param, dir: item });
    }
    // No command beside them: the first arg is the command (`argv: ["node", …]`).
    for (const command of commands.length ? commands : args.slice(0, 1)) {
      const parts = commands.length ? [command, ...args] : args;
      // One string is judged already.
      if (parts.length > 1 || command.words.length > 1)
        lines.push({ param: command.param, parts });
    }
  };
  visitEntries(params, 0);
  return { values, capped, lines, cwds };
}

const codePoint = (hex: string, radix = 16) => {
  const n = Number.parseInt(hex, radix);
  return n <= 0x10ffff ? String.fromCodePoint(n) : "";
};

/** What a shell, printf or `$'...'` would make of backslash escapes; any other `\c` is `c`. */
const unescape = (s: string) =>
  s.replace(
    /\\(?:x([0-9a-fA-F]{1,2})|u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([0-7]{1,3})|([\s\S]))/g,
    (_, x?: string, braced?: string, u4?: string, u8?: string, oct?: string, other?: string) =>
      other ?? codePoint((x ?? braced ?? u4 ?? u8 ?? oct)!, oct ? 8 : 16),
  ); // prettier-ignore

/** One Unicode form, no format characters (zero-width, bidi), case kept. */
const clean = (s: string) => s.normalize("NFKC").replace(/\p{Cf}/gu, "");

/** A backslash before a line break joins the lines, as a shell reads it (`consent\<LF>:approve`). */
const joinLines = (s: string) => s.replace(/\\\r?\n/g, "");

/** A string as every check reads it, before anything in it is decoded. */
const asRead = (s: string) => (s.length > MAX_SCAN ? s : joinLines(clean(s)));

const HOME_VAR = /\$\{HOME\}|\$HOME\b/g;

/**
 * Escapes decoded, quotes dropped, `$HOME`, `${HOME}`, a leading `~` and `~name` (that user's
 * home, most likely first) expanded.
 */
const decoded = (s: string, spec: ProtectedPaths | undefined) => {
  const out = unescape(s).replace(/['"`]/g, "");
  return spec === undefined
    ? out
    : out
        .replace(HOME_VAR, spec.home_dir)
        .replace(
          /(^|[\s=:;|&(>])(~[A-Za-z_][A-Za-z0-9_.-]*)(?=\/|\s|$)/g,
          (_, before: string, word: string) =>
            `${before}${expandHome(word, spec)[1] ?? word}`,
        )
        .replace(/(^|[\s=:;|&(>])~(?=\/|\s|$)/g, `$1${spec.home_dir}`);
};

/** Braces with no others in them. Only what follows the first comma may hold one, so it is linear. */
const BRACES = /\{([^{},]*,[^{}]*)\}/;

/** `a{b,c}d` as `abd` and `acd`, innermost first; `capped` when there are too many to check. */
function expandBraces(s: string): { variants: string[]; capped: boolean } {
  let variants = [s];
  for (let round = 0; round < 8; round++) {
    const next: string[] = [];
    let changed = false;
    for (const v of variants) {
      const m = BRACES.exec(v);
      if (!m) {
        next.push(v);
        continue;
      }
      changed = true;
      for (const alt of m[1]!.split(","))
        next.push(v.slice(0, m.index) + alt + v.slice(m.index + m[0].length));
      if (next.length > MAX_BRACE_VARIANTS) return { variants, capped: true };
    }
    if (!changed) return { variants, capped: false };
    variants = next;
  }
  return {
    variants,
    capped: variants.some((v) => BRACES.test(v)),
  };
}

/** One string's braces, every combination: what splits it into words may be lost already. */
const expandAll = (text: string) =>
  text.length <= MAX_BRACE_TEXT
    ? expandBraces(text)
    : { variants: [text], capped: BRACES.test(text) };

/**
 * A command line with its braces expanded as a shell does it: every word of its own, side by side
 * (`a{b,c} d` is `ab ac d`). The combinations of several words are not lines a shell can make.
 */
function expandWords(line: string): { variants: string[]; capped: boolean } {
  let capped = false;
  let size = 0;
  const out = line.replace(/\S+/g, (word) => {
    if (!word.includes("{")) return word;
    if (word.length > MAX_BRACE_TEXT || size > MAX_SCAN) {
      capped = true;
      return word;
    }
    const words = expandBraces(word);
    capped ||= words.capped;
    const text = words.variants.join(" ");
    size += text.length;
    return text;
  });
  // What is left has a space in it: quoted, as in JavaScript (`const {a, b} = x`).
  const rest = expandAll(out);
  return { variants: rest.variants, capped: capped || rest.capped };
}

/**
 * A piece made of words, as identifiers and file names are (`UserProfileCard2Widget`,
 * `HTTPServer42`, `AddOAuth2Login`): words of two or more letters (`User`, `HTTP`, `card`), an
 * acronym right before a word (`O` in `OAuth`, `XML` in `XMLHttp`) and numbers. Base64 of anything
 * almost always has a lone lowercase letter or a `+` within 16 characters.
 */
const IDENTIFIER_PART =
  /[A-Z]+(?=[A-Z][a-z])|[A-Z]{2,}(?![a-z])|[A-Z]?[a-z]{2,}|[0-9]+/g;
const isIdentifier = (piece: string) =>
  piece.replace(IDENTIFIER_PART, "") === "";

/**
 * Base64-looking runs: 20+ characters with upper and lower case and a digit, and a piece without
 * `/` of 16+ characters that is not made of words (so `/home/u/Projects/MyApp2/src` is a path and
 * `src/components/UserProfileCard2Widget` a file name, not a blob).
 */
const blobs = (s: string) =>
  (s.match(/[A-Za-z0-9+/]{20,}={0,2}/g) ?? []).filter(
    (run) =>
      /[A-Z]/.test(run) &&
      /[a-z]/.test(run) &&
      /[0-9]/.test(run) &&
      run
        .replace(/=+$/, "")
        .split("/")
        .some((piece) => piece.length >= 16 && !isIdentifier(piece)),
  );

const isPathLike = (token: string) =>
  /[/\\]/.test(token) || /^[~.]/.test(token);

/**
 * A shell glob, to test a whole path or name against: `*` and `?` never match `/`, and an unclosed
 * `[` is a literal. It follows every way to match side by side, one character at a time. As a regex,
 * which tries them one after the other, a pattern of 45 characters took 21 s. Can throw (`[z-a]`):
 * callers catch it.
 */
function globOf(glob: string): { test: (text: string) => boolean } {
  /** A `*`, or what takes one character. */
  const parts: ("*" | ((c: string) => boolean))[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    // `[!x]` and `[^x]` negate; a `]` right after the opening is part of the set.
    const negated = c === "[" && /[!^]/.test(glob[i + 1] ?? "");
    const from = i + (negated ? 2 : 1);
    const end =
      c === "[" ? glob.indexOf("]", glob[from] === "]" ? from + 1 : from) : -1;
    if (c === "*") {
      if (parts.at(-1) !== "*") parts.push("*");
    } else if (c === "?") parts.push((x) => x !== "/");
    else if (end >= 0) {
      const set = glob.slice(from, end).replace(/[\\[\]^]/g, "\\$&");
      const re = new RegExp(negated ? `[^/${set}]` : `[${set}]`);
      parts.push((x) => re.test(x));
      i = end;
    } else parts.push((x) => x === c);
  }
  return {
    test: (text) => {
      let at = new Set([0]);
      for (let i = 0; i < text.length && at.size; i++) {
        const c = text[i]!;
        const next = new Set<number>();
        for (const n of at) {
          const star = parts[n] === "*";
          if (star && c !== "/") next.add(n);
          const after = star ? n + 1 : n;
          const takes = parts[after];
          if (typeof takes === "function" && takes(c)) next.add(after + 1);
        }
        at = next;
      }
      const last = parts.length;
      return at.has(last) || (parts.at(-1) === "*" && at.has(last - 1));
    },
  };
}

/**
 * Whether a glob (resolved, lowercased) matches `target` or something inside it: its prefix of
 * as many segments as `target` has (a segment never matches `/`) matches `target`.
 */
const globReaches = (segments: string[], target: string) => {
  const k = target.split("/").length;
  return (
    k <= segments.length && globOf(segments.slice(0, k).join("/")).test(target)
  );
};

const GLOB = /[*?[]/;
/** Whether a path segment, which may be a pattern, is `name` (lowercase). Can throw: globOf(). */
const segmentIs = (segment: string, name: string) =>
  GLOB.test(segment)
    ? globOf(segment.toLowerCase()).test(name)
    : segment.toLowerCase() === name;

/** The folders these segments name, patterns looked up on disk; undefined past MAX_LOOKUPS. */
function foldersAt(segments: string[]): string[] | undefined {
  let found = [segments[0] ?? ""];
  for (const segment of segments.slice(1)) {
    if (!GLOB.test(segment)) {
      found = found.map((folder) => `${folder}/${segment}`);
      continue;
    }
    const pattern = globOf(segment.toLowerCase());
    const next: string[] = [];
    for (const folder of found) {
      let names: string[] = [];
      try {
        names = readdirSync(`${folder}/`);
      } catch {
        // not a folder, or one a shell could not list either
      }
      for (const name of names)
        if (pattern.test(name.toLowerCase())) next.push(`${folder}/${name}`);
      if (next.length > MAX_LOOKUPS) return undefined;
    }
    found = next;
  }
  return found;
}

/**
 * Whether an absolute path, which may hold patterns, is a CLI's entry file: by its place, or
 * because the package it is in the `dist` of is ours. A pattern counts by the package only:
 * `apps/api/dist/*.js` is any project's build. null: a package.json that decides it can't be read.
 */
function isCliFile(absolute: string, names: PackageNames): boolean | null {
  const path = absolute.replace(/\\/g, "/");
  if (CLI_PLACE.test(path.toLowerCase())) return true;
  const segments = path.split("/");
  const [folder = "", dist = "", file = ""] = segments.slice(-3);
  if (!segmentIs(dist, "dist")) return false;
  let unread = false;
  for (const cli of CLI_PACKAGES) {
    if (!cli.files.some((name) => segmentIs(file, name))) continue;
    const folders = GLOB.test(folder)
      ? cli.folders.filter((name) => segmentIs(folder, name))
      : [folder];
    if (!folders.length) continue;
    const parents = foldersAt(segments.slice(0, -3));
    if (!parents) unread = true;
    for (const parent of parents ?? [])
      for (const name of folders) {
        const found = packageName(`${parent}/${name}`, names);
        if (found === cli.name) return true;
        if (found === null) unread = true;
      }
  }
  return unread ? null : false;
}

/** `a.sh` -> `.sh`, but `.bashrc` has none. */
const withoutExt = (name: string) =>
  extname(name) ? name.slice(0, -extname(name).length) : name;

/** Text with no meaning to a shell, outside quotes and inside double ones: read in one step. */
const PLAIN = /[^\s;&|()'"`\\$]+/y;
const PLAIN_QUOTED = /[^"`\\$]+/y;
const runAt = (run: RegExp, text: string, at: number) => {
  run.lastIndex = at;
  return run.exec(text)?.[0] ?? text[at]!;
};

/**
 * A small shell reader: the words of each command segment, quotes removed. Splits at unquoted
 * `;`, `&`, `|`, `(`, `)` and line breaks; `$(...)` and backticks, also inside double quotes, are
 * segments of their own. Linear in the length of the text.
 */
export function shellSegments(text: string): string[][] {
  interface Frame {
    words: string[];
    word: string;
    inWord: boolean;
    dq: boolean;
    until: ")" | "`" | "";
  }
  const segments: string[][] = [];
  const stack: Frame[] = [];
  const frame = (until: Frame["until"]): Frame => ({
    words: [],
    word: "",
    inWord: false,
    dq: false,
    until,
  });
  let f = frame("");
  const endWord = () => {
    if (f.inWord) f.words.push(f.word);
    f.word = "";
    f.inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (f.words.length) segments.push(f.words);
    f.words = [];
  };
  const open = (until: Frame["until"]) => {
    stack.push(f);
    f = frame(until);
  };
  const close = () => {
    endSegment();
    f = stack.pop() ?? frame("");
    // The word the substitution was part of: `$(printf rev) x` runs a name built at run time.
    f.word += "$(…)";
    f.inWord = true;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (f.dq) {
      if (c === "\\" && i + 1 < text.length) f.word += text[++i];
      else if (c === '"') f.dq = false;
      else if (c === "$" && text[i + 1] === "(") {
        i++;
        open(")");
      } else if (c === "`") open("`");
      else {
        const run = runAt(PLAIN_QUOTED, text, i);
        f.word += run;
        i += run.length - 1;
      }
      continue;
    }
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      f.word += text.slice(i + 1, end < 0 ? text.length : end);
      f.inWord = true;
      i = end < 0 ? text.length : end;
    } else if (c === '"') {
      f.dq = true;
      f.inWord = true;
    } else if (c === "\\" && i + 1 < text.length) {
      f.word += text[++i];
      f.inWord = true;
    } else if (c === "$" && text[i + 1] === "(") {
      i++;
      open(")");
    } else if (c === "`") {
      if (f.until === "`") close();
      else open("`");
    } else if (c === ")" && f.until === ")") close();
    else if (c === "\n" || ";&|()".includes(c)) endSegment();
    else if (/\s/.test(c)) endWord();
    else {
      const run = runAt(PLAIN, text, i);
      f.word += run;
      i += run.length - 1;
      f.inWord = true;
    }
  }
  endSegment();
  while (stack.length) close();
  return segments;
}

/** The command a segment runs, past assignments and prefixes such as `sudo -u x` or `env`. */
function commandOf(
  words: string[],
): { cmd: string; raw: string; args: string[] } | undefined {
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      i++;
      continue;
    }
    const name = basename(w);
    if (!PREFIXES.has(name))
      return { cmd: name, raw: w, args: words.slice(i + 1) };
    i++;
    while (i < words.length && words[i]!.startsWith("-"))
      i += OPTS_WITH_VALUE.has(words[i]!) ? 2 : 1;
    if (name === "timeout" && /^\d/.test(words[i] ?? "")) i++;
  }
  return undefined;
}

/** The tool a segment uses to build text a literal check cannot read, in command position only. */
function obfuscationOf(words: string[]): string | undefined {
  const c = commandOf(words);
  if (!c) return undefined;
  const { cmd, raw, args } = c;
  if (raw.startsWith("${!")) return "${!var}";
  if (raw.startsWith("$") && !/^\$\{?HOME\}?(?:\/|$)/.test(raw))
    return "a command name built at run time";
  switch (cmd) {
    case "base64":
      return args.some((a) => a === "--decode" || /^-[a-z]*d/i.test(a))
        ? "base64 -d"
        : undefined;
    case "openssl":
      return args.includes("-d") ? "openssl -d" : undefined;
    case "xxd":
      return args.some((a) => a.startsWith("-r")) ? "xxd -r" : undefined;
    case "rev":
      return "rev";
    case "tr":
      return args.some(
        (a) => !a.startsWith("-") && /[a-z0-9]-[a-z0-9]/i.test(a),
      )
        ? "tr with ranges"
        : undefined;
    case "eval":
      return "eval";
    case "printf":
      return args.some((a) => a.includes("%b")) ? "printf %b" : undefined;
    default:
      return undefined;
  }
}

const SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "mksh",
  "ash",
  "fish",
  "busybox",
]);
/** ssh options that take a value: the host is the first word after them. */
const SSH_OPTS = new Set(["-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w"]); // prettier-ignore

/**
 * Scripts a segment hands to something that runs them: `sh -c '...'` (also inside `sudo`,
 * `docker exec`, `find -exec`), `script -qc`, `su -c`, `eval ...`, `ssh host '...'`. Each word is
 * in at most one script: `eval` and `ssh` hand on the rest of the segment, built once (runners
 * after them are in it), so the scripts of a segment are never longer than the segment.
 */
function scriptsOf(words: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const name = basename(words[i]!);
    if (SHELLS.has(name) || name === "script" || name === "su") {
      for (let j = i + 1; j < words.length && words[j]!.startsWith("-"); j++) {
        const opt = words[j]!;
        if (opt === "--command" || (/^-[a-z]+$/i.test(opt) && /c/i.test(opt))) {
          if (words[j + 1] !== undefined) out.push(words[j + 1]!);
          i = j + 1;
          break;
        }
      }
    } else if (name === "eval") {
      out.push(words.slice(i + 1).join(" "));
      break;
    } else if (name === "ssh") {
      let j = i + 1;
      while (j < words.length && words[j]!.startsWith("-"))
        j += SSH_OPTS.has(words[j]!) ? 2 : 1;
      if (j + 1 < words.length) out.push(words.slice(j + 1).join(" "));
      break;
    }
  }
  return out;
}

/**
 * Every obfuscation tool a text runs, and RUNS_CLI if it runs a Consent Layer CLI by name,
 * including in the scripts it hands on (three levels). Each
 * script re-read counts against the call's MAX_TOTAL_SCAN; past it, `note` says so and it stops.
 */
function obfuscationsIn(
  text: string,
  ctx: Context,
  note: (what: string) => void,
  depth = 0,
): string[] {
  const found: string[] = [];
  for (const words of shellSegments(text)) {
    // Quotes read as the shell does: `node "/a b/approve.js"` is two words, not three.
    if (runsCliByName(words.map((w) => w.toLowerCase()))) found.push(RUNS_CLI);
    const tool = obfuscationOf(words);
    if (tool) found.push(tool);
    if (depth >= 3) continue;
    for (const script of scriptsOf(words)) {
      ctx.scanned += script.length;
      if (ctx.scanned > MAX_TOTAL_SCAN) {
        note("couldn't check every value (too much text)");
        return found;
      }
      found.push(...obfuscationsIn(script, ctx, note, depth + 1));
    }
  }
  return found;
}

interface Context {
  spec?: ProtectedPaths;
  /** Substrings that name a protected path: absolute, from home, `dir/file`, a distinctive name. */
  needles: [string, string][];
  protectedAbsolute: { path: string; label: string }[];
  /** The CLI entry files (with and without extension), to resolve tokens against. */
  cli?: ProtectedPaths;
  cliAbsolute: string[];
  /** The directory the call is judged from: the workspace, then each `cwd` it names. */
  start: string;
  /** Where Consent Layer is installed (from the CLI entry files): its code must not be loaded. */
  installRoots: string[];
  /** Protected paths outside the workspace (the keys): a path that holds one is asked about. */
  keys?: ProtectedPaths;
  /** File names that, once a command has `cd`'d, may be a protected file or a CLI entry file. */
  bareNames: Set<string>;
  pathTokens: number;
  /** Characters read so far in this call (MAX_TOTAL_SCAN). */
  scanned: number;
  /** Protected paths resolved once for this call, per list and directory. */
  targets: TargetCache;
  /** The package names read for this call, by folder. */
  packages: PackageNames;
}

function context(spec?: ProtectedPaths): Context {
  if (!spec)
    return {
      needles: [],
      protectedAbsolute: [],
      cliAbsolute: [],
      start: "/",
      installRoots: [],
      bareNames: new Set(),
      pathTokens: 0,
      scanned: 0,
      targets: newTargetCache(),
      packages: new Map(),
    };
  const home = resolve(spec.home_dir).toLowerCase();
  const base = resolve(spec.base_dir);
  const protectedAbsolute = spec.paths.map(({ path, label }) => ({
    path: resolve(spec.base_dir, path).toLowerCase(),
    label,
  }));
  const needles = protectedAbsolute.flatMap(({ path, label }) => {
    const what = `uses ${label}`;
    const name = basename(path);
    const out: [string, string][] = [[path, what]];
    if (path.startsWith(`${home}/`)) out.push([path.slice(home.length), what]);
    if (extname(path)) {
      out.push([`${basename(dirname(path))}/${name}`, what]);
      if (DISTINCTIVE_NAMES.has(name)) out.push([name, what]);
    }
    return out;
  });
  const cliFiles = (spec.cli_files ?? []).flatMap((f) => {
    const file = resolve(spec.base_dir, f);
    return [file, file.slice(0, file.length - extname(file).length)];
  });
  const outside = spec.paths.filter((p) => {
    const abs = resolve(spec.base_dir, p.path);
    return abs !== base && !abs.startsWith(`${base}/`);
  });
  return {
    spec,
    needles,
    protectedAbsolute,
    cli: cliFiles.length
      ? { ...spec, paths: cliFiles.map((path) => ({ path, label: RUNS_CLI })) }
      : undefined,
    cliAbsolute: cliFiles.map((f) => f.toLowerCase()),
    start: base,
    // `<root>/apps/api/dist/approve.js`
    installRoots: [
      ...new Set(
        (spec.cli_files ?? []).map((f) =>
          resolve(spec.base_dir, f, "../../../..").toLowerCase(),
        ),
      ),
    ],
    keys: outside.length ? { ...spec, paths: outside } : undefined,
    bareNames: new Set(
      [
        ...protectedAbsolute.map((p) => p.path),
        ...cliFiles.map((f) => f.toLowerCase()),
      ]
        .map((p) => basename(p))
        .filter((name) => name !== ""),
    ),
    pathTokens: 0,
    scanned: 0,
    targets: newTargetCache(),
    packages: new Map(),
  };
}

/** `grep ...`, `rg ...` (without a preprocessor), `git log|grep|show|diff|blame|commit ...`. */
function isMention(words: string[]): boolean {
  const cmd = basename(words[0] ?? "");
  // A preprocessor or pager runs a program: `rg --pre x`, `ack --pager x` is not a mention.
  if (SEARCHES.has(cmd))
    return !words.some((w) => w.startsWith("--pre") || w.startsWith("--pager"));
  return cmd === "git" && GIT_READS.has(words[1] ?? "");
}

/** `node approve.js`, `tsx x/approve.ts`, `bun run approve`, flags between allowed. */
function runsCliByName(words: string[]): boolean {
  for (let i = 0; i < words.length; i++) {
    if (!RUNTIMES.has(basename(words[i]!))) continue;
    // Its first argument; the scan stops at the next word that is one, so it stays linear.
    let j = i + 1;
    while (
      j < words.length &&
      (words[j]!.startsWith("-") || words[j] === "run")
    )
      j++;
    if (j < words.length && CLI_NAMES.has(withoutExt(basename(words[j]!))))
      return true;
  }
  return false;
}

/**
 * What a file a write reaches runs later as, e.g. `.git/hooks/pre-commit`, `.git/config`
 * (`core.fsmonitor`, `core.hooksPath`), or undefined. Checked where the path leads too: a write
 * through `notes -> .git/hooks/pre-commit` writes the hook.
 */
function runsLater(
  raw: string,
  spec: ProtectedPaths | undefined,
  cache: TargetCache,
): string | undefined {
  const path = clean(raw).trim().replace(/\\/g, "/");
  const forms = spec ? pathForms(path, spec, cache) : [resolve("/", path)];
  for (const absolute of forms) {
    const folded = absolute.toLowerCase();
    const name = basename(folded);
    if (/\/\.git\/hooks\/[^/]+$/.test(folded)) return `.git/hooks/${name}`;
    if (/\/\.git\/config$/.test(folded)) return ".git/config";
    if (RUNS_LATER.has(name)) return name;
    if (spec && name.endsWith(".sh")) {
      try {
        if (statSync(absolute).mode & 0o111) return basename(absolute);
      } catch {
        // not there yet: not executable
      }
    }
  }
  return undefined;
}

/** Most directories a command is followed into; past it, the call is asked about. */
const MAX_DIRS = 16;

/**
 * Every directory a command's relative paths may be resolved from: the one it starts in, and each
 * `cd` or `pushd` target taken from every directory so far (a cd may fail, run in a subshell or not
 * run at all, so none replaces another). Capped at MAX_DIRS, with a note.
 */
function directoriesOf(
  form: string,
  spec: ProtectedPaths,
  start: string,
  note: (what: string) => void,
): string[] {
  const dirs = new Set([start]);
  const tooMany = () => {
    if (dirs.size <= MAX_DIRS) return undefined;
    note("couldn't follow every cd");
    return [...dirs].slice(0, MAX_DIRS);
  };
  for (const segment of form.split(/[;&|()`\n]+/)) {
    const words = segment
      .trim()
      .split(/\s+/)
      .map((w) => w.replace(/['"]/g, ""));
    if (words[0] !== "cd" && words[0] !== "pushd") continue;
    const to = words[1] ?? "~";
    if (to === "-") continue;
    for (const dir of [...dirs])
      for (const form of expandHome(to, spec)) {
        dirs.add(resolve(dir, form));
        const cut = tooMany();
        if (cut) return cut;
      }
  }
  return [...dirs];
}

/**
 * Specifiers a runtime is asked to load: `import('./x.js')`, `require("x")`, `from 'x'`, and
 * `--import`, `--require`, `-r`, `--loader` options. A quoted one (`\"` inside a quoted script)
 * ends at its closing quote: its path may have a space in it. Only one part of it reads the
 * whitespace: two in a row (`\s+\s*`) took 17 s for 65,000 spaces.
 */
const IMPORTS =
  /(?:\bimport\s*\(|\brequire\s*\(|\bfrom(?=\s)|\bimport(?=\s)|--(?:import|require|loader|experimental-loader)=|--require(?=\s)|(?:^|\s)-r(?=\s))\s*(?:\\*(['"`])([^'"`]+)\1|['"`]?([^'"`)\s;,]+))/g;
const LOADS_OWN_CODE = "loads Consent Layer's own code";
const LONG_PATH =
  "has a path longer than 4,096 bytes, so Consent Layer did not check it";
const UNREAD_PACKAGE =
  "has a file whose package.json Consent Layer couldn't read";

/**
 * Judges one string of a command-running call, or (`joined`) a line walk() made of several: a DENY
 * (returned), or notes for review (added). Checked per command segment (`;`, `&`, `|`, `(`,
 * backticks), as written and normalised, with relative paths resolved from where the command has
 * `cd`'d to.
 */
function judgeCommand(
  text: string,
  name: string,
  ctx: Context,
  notes: Set<string>,
  joined = false,
): string | undefined {
  const note = (what: string) =>
    notes.add(`${name} ${what}, needs your review`);
  if (text.length > MAX_SCAN) {
    note("is longer than 64 KB, so Consent Layer did not read it");
    return undefined;
  }
  const { spec } = ctx;
  const kept = joined ? text : asRead(text);
  const plain = decoded(kept, spec);
  const expanded = joined ? expandWords(plain) : expandAll(plain);
  if (expanded.capped) note("couldn't expand every {…}");
  const forms = [kept, ...expanded.variants];
  ctx.scanned += forms.reduce((n, f) => n + f.length, 0);
  if (ctx.scanned > MAX_TOTAL_SCAN) {
    note("couldn't check every value (too much text)");
    return undefined;
  }
  const tools = obfuscationsIn(kept, ctx, note);
  if (tools.includes(RUNS_CLI)) return RUNS_CLI;
  for (const tool of tools)
    note(`uses ${tool}, so Consent Layer can't read what it runs`);
  for (const form of forms) {
    const lower = form.toLowerCase();
    const dirs = spec ? directoriesOf(form, spec, ctx.start, note) : ["/"];
    const runsInput = runsWhatItReads(form);
    for (const segment of form.split(/[;&|()`\n]+/)) {
      const seg = segment.toLowerCase();
      const words = seg.trim().split(/\s+/).filter(Boolean);
      const mention = isMention(words);
      // `cat apps/api/dist/approve.js` shows the CLI; `cat ... | node`, `cat ... > x.js` do not.
      const reads =
        !runsInput &&
        !segment.includes(">") &&
        READERS.has(commandOf(words)?.cmd ?? "");
      const cliFile = () => {
        if (reads) return undefined;
        if (!mention) return RUNS_CLI;
        note("mentions a Consent Layer command");
        return undefined;
      };
      const isCli = (absolute: string) => {
        if (reads) return false;
        try {
          const is = isCliFile(absolute, ctx.packages);
          if (is === null) note(UNREAD_PACKAGE);
          return !!is;
        } catch {
          note("has a pattern Consent Layer couldn't read");
          return false;
        }
      };
      if (CLI_SCRIPT.test(seg)) {
        if (!mention) return RUNS_CLI;
        note("mentions a Consent Layer command");
      }
      if (KEY_HELPERS.test(seg)) {
        if (!mention) return "uses Consent Layer's key helpers";
        note("mentions Consent Layer's key helpers");
      }
      if (runsCliByName(words)) return RUNS_CLI;
      // A full path with a space in it is more than one word to the checks below.
      if (
        CLI_IN_TEXT.test(seg.replace(/\\/g, "/")) ||
        ctx.cliAbsolute.some((f) => / .*\.js$/.test(f) && seg.includes(f))
      ) {
        const deny = cliFile();
        if (deny) return deny;
      }
      for (const [needle, what] of ctx.needles)
        if (seg.includes(needle)) return what;
      if (seg.includes("consent.config.json"))
        return "uses a Consent Layer config file";
      for (const target of [
        ...segment.matchAll(/>{1,2}\s*([^\s;&|<>]+)/g),
        ...segment.matchAll(/\btee\s+(?:-a\s+)?([^\s;&|<>]+)/g),
      ]) {
        const later = runsLater(target[1]!, spec, ctx.targets);
        if (later) note(`writes ${later}, which runs commands later`);
      }
      if (!spec) continue;
      const plainWords = segment
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((w) => w.replace(/['"]/g, ""));
      // A bare name, once the command is in its directory: `cd ~/.config/consent-layer && cat
      // service.key`, `cd apps/api/dist && cp approve.js /tmp`.
      for (const word of plainWords) {
        if (isPathLike(word) || !ctx.bareNames.has(word.toLowerCase()))
          continue;
        for (const dir of dirs) {
          const absolute = resolve(dir, word).toLowerCase();
          const file = ctx.protectedAbsolute.find((p) => p.path === absolute);
          if (file) return `uses ${file.label}`;
          if (ctx.cliAbsolute.includes(absolute) || isCli(resolve(dir, word))) {
            const deny = cliFile();
            if (deny) return deny;
          }
        }
      }
      // A pattern without a slash (`cd dist && node *.js`), and a quoted path with a space in it.
      for (const word of new Set([
        ...plainWords.filter((w) => GLOB.test(w) && !isPathLike(w)),
        // Only the text as written still has its quotes.
        ...(form === kept && /["'\\]/.test(segment)
          ? shellSegments(segment)
              .flat()
              .filter((w) => /\s/.test(w))
          : []),
      ])) {
        if (Buffer.byteLength(word) > MAX_PATH_BYTES) continue;
        if (dirs.some((dir) => isCli(resolve(dir, word)))) {
          const deny = cliFile();
          if (deny) return deny;
        }
      }
      for (const token of segment.split(/[\s=,<>]+/)) {
        if (!isPathLike(token)) continue;
        // quoted() put it before a backtick. One that is an argument was judged on its own.
        if (joined && /^\\+$/.test(token)) continue;
        if (Buffer.byteLength(token) > MAX_PATH_BYTES) {
          note(LONG_PATH);
          continue;
        }
        if (ctx.pathTokens + dirs.length > MAX_PATH_TOKENS) {
          note("couldn't check every path (too many)");
          break;
        }
        ctx.pathTokens += dirs.length;
        for (const dir of dirs) {
          const reach = pathReach(
            token,
            { ...spec, base_dir: dir },
            ctx.targets,
          );
          if (reach.inside) return `uses ${reach.inside}`;
          if (reach.refuse || reach.unresolved)
            note(
              `has a path Consent Layer couldn't resolve (${reach.refuse ?? reach.unresolved})`,
            );
          if (
            (ctx.cli &&
              pathReach(token, { ...ctx.cli, base_dir: dir }, ctx.targets)
                .inside) ||
            pathForms(token, { ...spec, base_dir: dir }, ctx.targets).some(
              isCli,
            )
          ) {
            const deny = cliFile();
            if (deny) return deny;
          }
          if (ctx.keys) {
            const holds = pathReach(
              token,
              { ...ctx.keys, base_dir: dir },
              ctx.targets,
            ).holds;
            if (holds) note(`points at ${holds.what}`);
          }
          if (/[*?[]/.test(token)) {
            let reached: { label: string } | undefined;
            let runsCli = false;
            for (const form of expandHome(token, spec)) {
              const segments = resolve(dir, form).toLowerCase().split("/");
              try {
                reached ??= ctx.protectedAbsolute.find((p) =>
                  globReaches(segments, p.path),
                );
                runsCli ||= ctx.cliAbsolute.some((f) =>
                  globReaches(segments, f),
                );
              } catch {
                // A pattern no regex can mirror (`[z-a]`): asked about; the other words still count.
                note("has a pattern Consent Layer couldn't read");
              }
            }
            if (reached) return `uses ${reached.label}`;
            const deny = runsCli ? cliFile() : undefined;
            if (deny) return deny;
          }
        }
      }
    }
    // `node -e "import('./approve.js')"`, `node -p "require('./dist/enroll.js')"`, and any of
    // Consent Layer's own code: `@consent-layer/*`, `packages/*/dist` and `apps/*/dist` where it
    // is installed (its key helpers, its approver client), rather than a list of helper names.
    if (wordsOf(lower).some((w) => RUNTIMES.has(basename(w))))
      for (const m of form.matchAll(IMPORTS)) {
        const specifier = m[2] ?? m[3]!;
        if (Buffer.byteLength(specifier) > MAX_PATH_BYTES) {
          note(LONG_PATH);
          continue;
        }
        if (/^@?consent-layer(?:\/|$)/i.test(specifier)) return LOADS_OWN_CODE;
        if (!spec) continue;
        for (const dir of dirs) {
          if (
            ctx.cli &&
            pathReach(specifier, { ...ctx.cli, base_dir: dir }, ctx.targets)
              .inside
          )
            return RUNS_CLI;
          for (const absolute of pathForms(
            specifier,
            { ...spec, base_dir: dir },
            ctx.targets,
          )) {
            for (const root of ctx.installRoots) {
              const inside = relative(root, absolute.toLowerCase());
              if (
                /^(?:packages|apps)\/[^/]+\/dist(?:\/|$)/.test(inside) ||
                /^node_modules\/@consent-layer(?:\/|$)/.test(inside)
              )
                return LOADS_OWN_CODE;
            }
            const own = isOwnCode(absolute, ctx.packages);
            if (own) return LOADS_OWN_CODE;
            if (own === null) note(UNREAD_PACKAGE);
          }
        }
      }
    if (lower.includes("consent-layer"))
      note("mentions consent-layer (Consent Layer itself)");
  }
  return undefined;
}

const wordsOf = (text: string) => text.split(/[\s;&|()`]+/).filter(Boolean);

/**
 * Whether a command can run what one of its readers shows: a runtime, a shell or `source`
 * anywhere in it (`cat x | node`), `tee`, or a command given by path (`./x.js`).
 */
const runsWhatItReads = (form: string) =>
  shellSegments(form).some((words) => {
    const c = commandOf(words);
    return (
      !!c &&
      (RUNTIMES.has(c.cmd) ||
        SHELLS.has(c.cmd) ||
        RUNS_INPUT.has(c.cmd) ||
        c.raw.includes("/"))
    );
  });

/** Judges text a write would put in a file: literal mentions only (it does not run now). */
function judgeContent(text: string, ctx: Context): string | undefined {
  const kept = joinLines(clean(text));
  for (const form of [kept, unescape(kept)]) {
    const lower = form.toLowerCase();
    if (CLI_SCRIPT.test(lower)) return RUNS_CLI;
    if (KEY_HELPERS.test(lower)) return "uses Consent Layer's key helpers";
    for (const line of lower.split("\n"))
      if (runsCliByName(line.trim().split(/\s+/))) return RUNS_CLI;
    for (const [needle, what] of ctx.needles)
      if (lower.includes(needle)) return what;
    if (lower.includes("consent.config.json"))
      return "uses a Consent Layer config file";
    if (
      CLI_IN_TEXT.test(lower) ||
      ctx.cliAbsolute.some((f) => lower.includes(f))
    )
      return RUNS_CLI;
  }
  return undefined;
}

/**
 * Core rule 1c, a best-effort net for literal mentions. A call to a tool that runs commands (its
 * action name says so, or a param named like `command`, `cmd`, `script`, `args`) is denied when a
 * string runs the Consent Layer CLIs (`consent:*`, their entry files by where they are installed,
 * `node approve.js`), uses core's key helpers or names a protected path; a search or log that only
 * mentions a CLI name, a path holding a key, `consent-layer`, base64 blobs and tools that build
 * text (`base64 -d`, `rev`, `eval`, ...) are asked about instead. A write (risk >= 1, a path
 * param) is asked about when its text would reach Consent Layer or its file runs later (git hooks,
 * package.json, Makefile, shell rc files, an executable `.sh`). A command given apart from its
 * args is judged as one line too, and relative paths also from the call's `cwd`. Every cap fails
 * closed: what it could not check is asked about. It does not stop code the agent writes and runs
 * as the user.
 */
export function checkProtectedCommand(
  action: string,
  params: Record<string, unknown>,
  spec?: ProtectedPaths,
  risk = 3,
): ProtectedCommandCheck {
  const command =
    runsCommands(action) || Object.keys(params).some(isCommandParam);
  const writes = !command && risk >= 1 && Object.keys(params).some(isPathName);
  if (!command && !writes) return {};
  const { values, capped, lines, cwds } = walk(params);
  const notes = new Set<string>();
  const ctx = context(spec);
  const named = (param: string) => `"${param.slice(0, 64)}"`;
  for (const param of capped)
    notes.add(
      `couldn't check every value in ${named(param)} (too many, or nested too deep), needs your review`,
    );
  for (const { param, value } of values)
    if (value.length > MAX_SCAN)
      notes.add(
        `${named(param)} is longer than 64 KB, so Consent Layer did not read it, needs your review`,
      );
  const read = values.filter(({ value }) => value.length <= MAX_SCAN);
  if (writes) {
    for (const { param, value, isPath } of read) {
      const later = isPath ? runsLater(value, spec, ctx.targets) : undefined;
      if (later)
        notes.add(
          `${named(param)} writes ${later}, which runs commands later, needs your review`,
        );
      const what = isPath ? undefined : judgeContent(value, ctx);
      if (what)
        notes.add(
          `${named(param)} writes text that ${what}, needs your review`,
        );
    }
    return notes.size > 0 ? { review: [...notes] } : {};
  }
  // The workspace first: a `cwd` adds places, and takes none of the workspace's share of the limits.
  const starts = new Set([ctx.start]);
  for (const { param, dir } of spec ? cwds : []) {
    if (Buffer.byteLength(dir) > MAX_PATH_BYTES) {
      notes.add(`${named(param)} ${LONG_PATH}, needs your review`);
      continue;
    }
    for (const form of expandHome(dir.replace(HOME_VAR, spec!.home_dir), spec!))
      starts.add(resolve(ctx.start, form));
    if (starts.size > MAX_DIRS) {
      notes.add(`${named(param)} couldn't follow every cd, needs your review`);
      break;
    }
  }
  let joined: { param: string; line: string }[] | undefined;
  for (const start of starts) {
    ctx.start = start;
    ctx.pathTokens = 0;
    ctx.scanned = 0;
    for (const { param, value } of read) {
      const name = named(param);
      const what = judgeCommand(value, name, ctx, notes);
      if (what) return { hit: { param, what } };
      for (const blob of blobs(clean(value))) {
        notes.add(
          `couldn't read an encoded value in ${name}, needs your review`,
        );
        const inside = judgeCommand(
          Buffer.from(blob, "base64").toString("utf8"),
          name,
          ctx,
          notes,
        );
        if (inside) return { hit: { param, what: inside } };
      }
    }
    // The same words once more, each command with its args as the one line they make.
    joined ??= lines.map(({ param, parts }) => ({
      param,
      line: commandLine(parts),
    }));
    for (const { param, line } of joined) {
      const name = `${named(param)} with its arguments`;
      const more = new Set<string>();
      ctx.pathTokens = 0;
      const what = judgeCommand(line, name, ctx, more, true);
      if (what) return { hit: { param, what } };
      // Only what no string of it was asked about on its own.
      for (const note of more)
        if (![...notes].some((had) => had.endsWith(note.slice(name.length))))
          notes.add(note);
    }
  }
  return notes.size > 0 ? { review: [...notes] } : {};
}
