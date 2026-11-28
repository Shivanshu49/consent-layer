import { statSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { runsCommands, tokenize } from "./manifest.js";
import {
  type ProtectedPaths,
  findProtectedPath,
  isPathName,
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
/** A param is a command by its last word (`shell_command`, `run_args`), never a prefix (`scriptId`). */
const COMMAND_PARAM = new Set([
  "command", "commands", "cmd", "cmds", "cmdline", "script", "scripts", "args", "argv",
  "argument", "arguments", "shell", "exec",
]); // prettier-ignore
const CLI_NAMES = new Set(["approve", "enroll", "passkeys"]);
const RUNTIMES = new Set(["node", "nodejs", "tsx", "ts-node", "bun", "deno"]);
/** Key file names no other project is likely to use: matched alone. Others need their directory. */
const DISTINCTIVE = new Set(["approver.key", "audit-checkpoints.log"]);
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
  "package.json", "makefile", "gnumakefile", ".bashrc", ".bash_profile", ".bash_login",
  ".bash_logout", ".profile", ".zshrc", ".zprofile", ".zshenv", ".zlogin", ".zlogout", ".kshrc",
  ".cshrc", ".tcshrc", "config.fish",
]); // prettier-ignore
/** Tools that build text a literal check cannot read. */
const OBFUSCATION: [RegExp, string][] = [
  [/\bbase64\b[^;&|]*\s(?:-d|--decode)\b/, "base64 -d"],
  [/\bopenssl\b[^;&|]*\s-d\b/, "openssl -d"],
  [/\bxxd\b[^;&|]*\s-r/, "xxd -r"],
  [/(?:^|[\s;&|(])rev(?=$|[\s;&|)<])/, "rev"],
  [/(?:^|[\s;&|(])tr\s+(?:-[a-z]+\s+)*\S*[a-z0-9]-[a-z0-9]/, "tr with ranges"],
  [/(?:^|[\s;&|(])eval(?=$|\s)/, "eval"],
  [/\bprintf\b[^;&|]*%b/, "printf %b"],
  [/\$\{!/, "${!var}"],
];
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

/** Every string at any depth; params where a cap stopped the walk are returned too (fail closed). */
function walk(params: Record<string, unknown>) {
  const values: Value[] = [];
  const capped = new Set<string>();
  const visit = (
    value: unknown,
    depth: number,
    param: string,
    isPath: boolean,
  ) => {
    const holds =
      typeof value === "string" ||
      (Array.isArray(value)
        ? value.length > 0
        : !!value &&
          typeof value === "object" &&
          Object.keys(value).length > 0);
    if (!holds) return;
    if (depth > MAX_DEPTH || values.length >= MAX_STRINGS) {
      capped.add(param);
      return;
    }
    if (typeof value === "string") values.push({ param, value, isPath });
    else if (Array.isArray(value))
      for (const item of value) visit(item, depth + 1, param, isPath);
    else
      for (const [key, item] of Object.entries(value as object))
        visit(item, depth + 1, param, isPathName(key));
  };
  for (const [param, value] of Object.entries(params))
    visit(value, 0, param, isPathName(param));
  return { values, capped };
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

/** Escapes decoded, quotes dropped, `$HOME`, `${HOME}` and a leading `~` expanded. */
const decoded = (s: string, home: string | undefined) => {
  const out = unescape(s).replace(/['"`]/g, "");
  return home === undefined
    ? out
    : out
        .replace(/\$\{HOME\}|\$HOME\b/g, home)
        .replace(/(^|[\s=:;|&(>])~(?=\/|\s|$)/g, `$1${home}`);
};

/** `a{b,c}d` as `abd` and `acd`, innermost first; `capped` when there are too many to check. */
function expandBraces(s: string): { variants: string[]; capped: boolean } {
  let variants = [s];
  for (let round = 0; round < 8; round++) {
    const next: string[] = [];
    let changed = false;
    for (const v of variants) {
      const m = /\{([^{}]*,[^{}]*)\}/.exec(v);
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
    capped: variants.some((v) => /\{[^{}]*,[^{}]*\}/.test(v)),
  };
}

/**
 * Base64-looking runs: 20+ characters with upper and lower case and a digit, and a piece without
 * `/` of 16+ characters (so `/home/u/Projects/MyApp2/src` is a path, not a blob).
 */
const blobs = (s: string) =>
  (s.match(/[A-Za-z0-9+/]{20,}={0,2}/g) ?? []).filter(
    (run) =>
      /[A-Z]/.test(run) &&
      /[a-z]/.test(run) &&
      /[0-9]/.test(run) &&
      run.split("/").some((piece) => piece.length >= 16),
  );

const isPathLike = (token: string) =>
  /[/\\]/.test(token) || /^[~.]/.test(token);

/** A shell glob as an anchored regex: `*` and `?` never cross `/`. */
function globRegex(glob: string): RegExp {
  const body = glob
    .replace(/[.+^${}()|\\]/g, "\\$&")
    .replace(/\[!/g, "[^")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${body}$`);
}

/** Whether a glob (resolved, lowercased) matches `target` or something inside it. */
const globReaches = (segments: string[], target: string) => {
  for (let k = 2; k <= segments.length; k++)
    if (globRegex(segments.slice(0, k).join("/")).test(target)) return true;
  return false;
};

/** `a.sh` -> `.sh`, but `.bashrc` has none. */
const withoutExt = (name: string) =>
  extname(name) ? name.slice(0, -extname(name).length) : name;

interface Context {
  spec?: ProtectedPaths;
  /** Substrings that name a protected path: absolute, from home, `dir/file`, a distinctive name. */
  needles: [string, string][];
  protectedAbsolute: { path: string; label: string }[];
  /** The CLI entry files (with and without extension), to resolve tokens against. */
  cli?: ProtectedPaths;
  cliAbsolute: string[];
  /** Protected paths outside the workspace (the keys): a path that holds one is asked about. */
  keys?: ProtectedPaths;
  pathTokens: number;
}

function context(spec?: ProtectedPaths): Context {
  if (!spec)
    return {
      needles: [],
      protectedAbsolute: [],
      cliAbsolute: [],
      pathTokens: 0,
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
      if (DISTINCTIVE.has(name)) out.push([name, what]);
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
    keys: outside.length ? { ...spec, paths: outside } : undefined,
    pathTokens: 0,
  };
}

/** `grep ...`, `rg ...` (without a preprocessor), `git log|grep|show|diff|blame|commit ...`. */
function isMention(words: string[]): boolean {
  const cmd = basename(words[0] ?? "");
  if (SEARCHES.has(cmd)) return !words.some((w) => w.startsWith("--pre"));
  return cmd === "git" && GIT_READS.has(words[1] ?? "");
}

/** `node approve.js`, `tsx x/approve.ts`, `bun run approve`, flags between allowed. */
function runsCliByName(words: string[]): boolean {
  return words.some((w, i) => {
    if (!RUNTIMES.has(basename(w))) return false;
    const arg = words
      .slice(i + 1)
      .find((x) => !x.startsWith("-") && x !== "run");
    return arg !== undefined && CLI_NAMES.has(withoutExt(basename(arg)));
  });
}

/** What a file a write reaches runs later as, e.g. `.git/hooks/pre-commit`, or undefined. */
function runsLater(raw: string, spec?: ProtectedPaths): string | undefined {
  let path = clean(raw).trim().replace(/\\/g, "/");
  if (spec && (path === "~" || path.startsWith("~/")))
    path = spec.home_dir + path.slice(1);
  const absolute = resolve(spec?.base_dir ?? "/", path);
  const folded = absolute.toLowerCase();
  const name = basename(folded);
  if (/\/\.git\/hooks\/[^/]+$/.test(folded)) return `.git/hooks/${name}`;
  if (RUNS_LATER.has(name)) return name;
  if (spec && name.endsWith(".sh")) {
    try {
      if (statSync(absolute).mode & 0o111) return basename(absolute);
    } catch {
      // not there yet: not executable
    }
  }
  return undefined;
}

/**
 * Judges one string of a command-running call: a DENY (returned), or notes for review (added).
 * Checked per command segment (`;`, `&`, `|`, `(`, backticks), as written and normalised.
 */
function judgeCommand(
  text: string,
  name: string,
  ctx: Context,
  notes: Set<string>,
): string | undefined {
  const { spec } = ctx;
  const kept = clean(text);
  const expanded = expandBraces(decoded(kept, spec?.home_dir));
  if (expanded.capped)
    notes.add(`${name} couldn't expand every {…}, needs your review`);
  const note = (what: string) =>
    notes.add(`${name} ${what}, needs your review`);
  for (const form of [kept, ...expanded.variants]) {
    const lower = form.toLowerCase();
    for (const [pattern, tool] of OBFUSCATION)
      if (pattern.test(lower))
        note(`uses ${tool}, so Consent Layer can't read what it runs`);
    for (const segment of form.split(/[;&|()`\n]+/)) {
      const seg = segment.toLowerCase();
      const words = seg.trim().split(/\s+/).filter(Boolean);
      const mention = isMention(words);
      if (CLI_SCRIPT.test(seg)) {
        if (!mention) return RUNS_CLI;
        note("mentions a Consent Layer command");
      }
      if (KEY_HELPERS.test(seg)) {
        if (!mention) return "uses Consent Layer's key helpers";
        note("mentions Consent Layer's key helpers");
      }
      if (runsCliByName(words)) return RUNS_CLI;
      for (const [needle, what] of ctx.needles)
        if (seg.includes(needle)) return what;
      if (seg.includes("consent.config.json"))
        return "uses a Consent Layer config file";
      for (const target of [
        ...segment.matchAll(/>{1,2}\s*([^\s;&|<>]+)/g),
        ...segment.matchAll(/\btee\s+(?:-a\s+)?([^\s;&|<>]+)/g),
      ]) {
        const later = runsLater(target[1]!, spec);
        if (later) note(`writes ${later}, which runs commands later`);
      }
      if (!spec) continue;
      for (const token of segment.split(/[\s=,<>]+/)) {
        if (!isPathLike(token)) continue;
        if (ctx.pathTokens >= MAX_PATH_TOKENS) {
          note("couldn't check every path (too many)");
          break;
        }
        ctx.pathTokens++;
        const hit = findProtectedPath({ path: token }, spec, 0);
        if (hit) return `uses ${hit.what}`;
        if (ctx.cli && findProtectedPath({ path: token }, ctx.cli, 0)) {
          if (!mention) return RUNS_CLI;
          note("mentions a Consent Layer command");
        }
        if (ctx.keys) {
          const holds = findProtectedPath({ path: token }, ctx.keys, 1);
          if (holds) note(`points at a directory that holds ${holds.what}`);
        }
        if (/[*?[]/.test(token)) {
          const segments = resolve(spec.base_dir, token)
            .toLowerCase()
            .split("/");
          const reached = ctx.protectedAbsolute.find((p) =>
            globReaches(segments, p.path),
          );
          if (reached) return `uses ${reached.label}`;
          if (ctx.cliAbsolute.some((f) => globReaches(segments, f)) && !mention)
            return RUNS_CLI;
        }
      }
    }
    if (lower.includes("consent-layer"))
      note("mentions consent-layer (Consent Layer itself)");
  }
  return undefined;
}

/** Judges text a write would put in a file: literal mentions only (it does not run now). */
function judgeContent(text: string, ctx: Context): string | undefined {
  const kept = clean(text);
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
    if (ctx.cliAbsolute.some((f) => lower.includes(f))) return RUNS_CLI;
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
 * package.json, Makefile, shell rc files, an executable `.sh`). Every cap fails closed: what it
 * could not check is asked about. It does not stop code the agent writes and runs as the user.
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
  const ctx = context(spec);
  const { values, capped } = walk(params);
  const notes = new Set<string>();
  for (const param of capped)
    notes.add(
      `couldn't check every value in "${param.slice(0, 64)}" (too many, or nested too deep), needs your review`,
    );
  for (const { param, value, isPath } of values) {
    const name = `"${param.slice(0, 64)}"`;
    if (writes) {
      const later = isPath ? runsLater(value, spec) : undefined;
      if (later)
        notes.add(
          `${name} writes ${later}, which runs commands later, needs your review`,
        );
      const what = isPath ? undefined : judgeContent(value, ctx);
      if (what)
        notes.add(`${name} writes text that ${what}, needs your review`);
      continue;
    }
    const what = judgeCommand(value, name, ctx, notes);
    if (what) return { hit: { param, what } };
    for (const blob of blobs(clean(value))) {
      notes.add(`couldn't read an encoded value in ${name}, needs your review`);
      const inside = judgeCommand(
        Buffer.from(blob, "base64").toString("utf8"),
        name,
        ctx,
        notes,
      );
      if (inside) return { hit: { param, what: inside } };
    }
  }
  return notes.size > 0 ? { review: [...notes] } : {};
}
