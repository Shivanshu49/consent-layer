import { basename, extname, resolve } from "node:path";
import { runsCommands, tokenize } from "./manifest.js";
import { type ProtectedPaths, findProtectedPath } from "./protected-paths.js";

export interface ProtectedCommandCheck {
  /** The call reaches Consent Layer itself: DENY. */
  hit?: { param: string; what: string };
  /**
   * Needs the user's review (ASK, `needs_review`): an encoded blob Consent Layer could not judge,
   * or a bare `consent-layer` reference (named in the note).
   */
  review?: string[];
}

const MAX_DEPTH = 4;
const MAX_STRINGS = 200;
const MAX_PATH_TOKENS = 200;
/** A param is a command by its last word (`shell_command`, `run_args`), never a prefix (`scriptId`). */
const COMMAND_PARAM = new Set([
  "command", "commands", "cmd", "cmds", "cmdline", "script", "scripts", "args", "argv",
  "argument", "arguments", "shell", "exec",
]); // prettier-ignore

/** Patterns checked against every lowercased view, in order: the first match names the hit. */
const PATTERNS: [RegExp, string][] = [
  [/consent:[a-z]/, "runs a Consent Layer command"],
  [
    /(?:dist|src)[\\/](?:enroll|passkeys|approve)\.[cm]?[jt]s/,
    "runs a Consent Layer command",
  ],
  [
    /signservicetoken|approversecretfile|readkeyfile/,
    "uses Consent Layer's key helpers",
  ],
  [/consent\.config\.json/, "uses a Consent Layer config file"],
];

const isCommandParam = (name: string) =>
  COMMAND_PARAM.has(tokenize(name).at(-1) ?? "");

/** String values at any depth, under the top-level param they came from. */
function strings(params: Record<string, unknown>): [string, string][] {
  const out: [string, string][] = [];
  const walk = (value: unknown, depth: number, param: string) => {
    if (out.length >= MAX_STRINGS || depth > MAX_DEPTH) return;
    if (typeof value === "string") out.push([param, value]);
    else if (Array.isArray(value))
      for (const item of value) walk(item, depth + 1, param);
    else if (value && typeof value === "object")
      for (const item of Object.values(value)) walk(item, depth + 1, param);
  };
  for (const [param, value] of Object.entries(params)) walk(value, 0, param);
  return out;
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
        .replace(/(^|[\s=:;|&(])~(?=\/|\s|$)/g, `$1${home}`);
};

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

/** Needles for each protected path: absolute, from `~` (leading `/`), and a file's basename. */
function pathNeedles(spec: ProtectedPaths): [string, string][] {
  const home = resolve(spec.home_dir).toLowerCase();
  return spec.paths.flatMap(({ path, label }) => {
    const absolute = resolve(spec.base_dir, path).toLowerCase();
    const what = `uses ${label}`;
    return [
      [absolute, what],
      ...(absolute.startsWith(`${home}/`)
        ? [[absolute.slice(home.length), what] as [string, string]]
        : []),
      ...(extname(absolute)
        ? [[basename(absolute), what] as [string, string]]
        : []),
    ] satisfies [string, string][];
  });
}

/**
 * The built-in deny for command-running calls (core rule 1c): a tool whose action name says it
 * runs commands, or a call with a command-like param (`command`, `cmd`, `script`, `args`, ...),
 * may not reference the Consent Layer CLIs, core's key helpers or a protected path. Every string
 * is checked as written and normalised (Unicode, invisible characters, case, escapes, quotes,
 * `$HOME` and `~`, globs); base64-looking blobs are decoded and checked, and count as values
 * Consent Layer could not read. A bare `consent-layer` reference is asked about, not denied.
 * Best-effort: it stops an approval of `pnpm consent:approve` slipping through, not an agent that
 * can run arbitrary code as the user.
 */
export function checkProtectedCommand(
  action: string,
  params: Record<string, unknown>,
  spec?: ProtectedPaths,
): ProtectedCommandCheck {
  if (!runsCommands(action) && !Object.keys(params).some(isCommandParam))
    return {};
  const needles = spec ? pathNeedles(spec) : [];
  const protectedAbsolute = spec
    ? spec.paths.map((p) => resolve(spec.base_dir, p.path).toLowerCase())
    : [];
  let pathTokens = 0;
  const review = new Set<string>();

  /** What the text reaches (DENY), else whether it mentions `consent-layer` (review). */
  const judge = (text: string): { what?: string; mentions: boolean } => {
    const kept = clean(text);
    const forms = [kept, decoded(kept, spec?.home_dir)];
    const views = forms.map((v) => v.toLowerCase());
    for (const view of views) {
      for (const [pattern, what] of PATTERNS)
        if (pattern.test(view)) return { what, mentions: false };
      for (const [needle, what] of needles)
        if (view.includes(needle)) return { what, mentions: false };
    }
    if (spec) {
      for (const form of forms) {
        for (const token of form.split(/[\s;|&()<>=,]+/)) {
          if (!isPathLike(token) || pathTokens >= MAX_PATH_TOKENS) continue;
          pathTokens++;
          const hit = findProtectedPath({ path: token }, spec, 0);
          if (hit) return { what: `uses ${hit.what}`, mentions: false };
          if (/[*?[]/.test(token)) {
            const segments = resolve(spec.base_dir, token)
              .toLowerCase()
              .split("/");
            for (let k = 2; k <= segments.length; k++) {
              const glob = globRegex(segments.slice(0, k).join("/"));
              const i = protectedAbsolute.findIndex((p) => glob.test(p));
              if (i >= 0)
                return {
                  what: `uses ${spec.paths[i]!.label}`,
                  mentions: false,
                };
            }
          }
        }
      }
    }
    return { mentions: views.some((v) => v.includes("consent-layer")) };
  };

  for (const [param, value] of strings(params)) {
    const name = `"${param.slice(0, 64)}"`;
    const texts = [
      value,
      ...blobs(clean(value)).map((blob) => {
        review.add(
          `couldn't read an encoded value in ${name}, needs your review`,
        );
        return Buffer.from(blob, "base64").toString("utf8");
      }),
    ];
    for (const text of texts) {
      const { what, mentions } = judge(text);
      if (what) return { hit: { param, what } };
      if (mentions)
        review.add(
          `${name} mentions consent-layer (Consent Layer itself), needs your review`,
        );
    }
  }
  return review.size > 0 ? { review: [...review] } : {};
}
