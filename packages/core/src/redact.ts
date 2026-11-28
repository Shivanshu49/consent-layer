import { createHash } from "node:crypto";
import { basename } from "node:path";
import { type Manifest, tokenize } from "./manifest.js";
import { isPathName } from "./protected-paths.js";

export const REDACTED = "[redacted]";
const MAX_STRING = 200;
const MAX_ITEMS = 20;
const MAX_DEPTH = 3;

const SECRET_TOKENS = /^(key|keys|auth|pin|otp|jwt|pwd|bearer|session|sid)$/;
const SECRET_PARTS =
  /token|passw|secret|apikey|authoriz|cookie|credential|privatekey/;

/** True for parameter names that look like credentials (spec section 8). Over-matching is fine. */
export function looksSecret(name: string): boolean {
  const tokens = tokenize(name);
  return (
    tokens.some((token) => SECRET_TOKENS.test(token)) ||
    SECRET_PARTS.test(tokens.join(""))
  );
}

/** Keys whose value a write puts on disk: `content`, `file_content`, `edits`, `oldText`, `patch`. */
const CONTENT_JOINED = new Set([
  "edits", "oldtext", "newtext", "oldstring", "newstring", "oldstr", "newstr", "patch", "diff",
]); // prettier-ignore
export function isContentKey(name: string): boolean {
  const tokens = tokenize(name);
  const last = tokens.at(-1);
  return (
    last === "content" ||
    last === "contents" ||
    CONTENT_JOINED.has(tokens.join(""))
  );
}

const textOf = (value: unknown) =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? "");

/**
 * What previews, logs, the actions table and the audit log hold instead of written content: its
 * size and sha256. The content itself is only in the held (encrypted) params, shown decrypted and
 * redacted to the approver.
 */
export function contentSummary(value: unknown): string {
  const text = textOf(value);
  return `[content: ${Buffer.byteLength(text)} bytes, sha256 ${createHash("sha256").update(text).digest("hex")}]`;
}

/** On a write, the only text params a preview shows as text, besides its paths. */
const WRITE_METADATA = new Set([
  "message",
  "branch",
  "owner",
  "repo",
  "encoding",
  "mode",
]);

/**
 * Whether a write keeps `name`'s value as written: a path, a little metadata, or a number or
 * boolean. Any other text could be what it writes (`text`, `data`, `body`): only its summary.
 */
const writeShows = (name: string, value: unknown) =>
  isPathName(name) ||
  WRITE_METADATA.has(name.toLowerCase()) ||
  value === null ||
  (typeof value !== "string" && typeof value !== "object");

function clip(value: unknown, depth: number, write: boolean): unknown {
  if (typeof value === "string") {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_ITEMS)
      .map((item) => clip(item, depth + 1, write));
    const hidden = value.length - MAX_ITEMS;
    return hidden > 0 ? [...items, `…(+${hidden} more)`] : items;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      isContentKey(key) || (write && !writeShows(key, item))
        ? contentSummary(item)
        : looksSecret(key)
          ? REDACTED
          : clip(item, depth + 1, write),
    ]),
  );
}

/**
 * Whether a write names a secrets file (`.env`, keys, `.npmrc`, `~/.ssh`, ...) anywhere under a
 * path param. Past 1,000 values or 32 levels it says yes (fail closed: nothing is previewed).
 */
function writesSecretsFile(params: Record<string, unknown>): boolean {
  let left = 1000;
  const visit = (value: unknown, path: boolean, depth: number): boolean => {
    if (--left < 0 || depth > 32) return true;
    if (typeof value === "string") return path && isSecretPath(value);
    if (Array.isArray(value))
      return value.some((item) => visit(item, path, depth + 1));
    if (!value || typeof value !== "object") return false;
    // A path is a string under a path-named key, or in a list there (`files: [...]`).
    return Object.entries(value).some(([key, item]) =>
      visit(item, isPathName(key), depth + 1),
    );
  };
  return visit(params, false, 0);
}

/**
 * Copy of tool-call params safe to log or show: only names in the manifest's params_preview keep
 * their value (clipped), credential-like names never do, and everything else is "[redacted]".
 * Written content (`content`, `edits`, `oldText`, ... at any depth) is always only its size and
 * sha256, whatever the manifest lists. On a write (risk >= 1 with a path param) so is every
 * other text but its paths and a little metadata (`message`, `branch`, `owner`, `repo`,
 * `encoding`, `mode`), and a write to a secrets file shows nothing at all.
 */
export function redactParams(
  params: unknown,
  manifest?: Pick<Manifest, "params_preview" | "risk">,
): Record<string, unknown> {
  if (params === undefined) return {};
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    return { "(params)": REDACTED };
  }
  const entries = Object.entries(params);
  const write =
    (manifest?.risk ?? 0) >= 1 && entries.some(([name]) => isPathName(name));
  if (write && writesSecretsFile(params as Record<string, unknown>))
    return Object.fromEntries(entries.map(([name]) => [name, REDACTED]));
  const shown = new Set(manifest?.params_preview ?? []);
  return Object.fromEntries(
    entries.map(([name, value]) => [
      name,
      isContentKey(name)
        ? contentSummary(value)
        : !shown.has(name) || looksSecret(name)
          ? REDACTED
          : write && !writeShows(name, value)
            ? contentSummary(value)
            : clip(value, 0, write),
    ]),
  );
}

/** Secret-looking text in written content, replaced before the approval view shows it. */
const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g, "[redacted PEM block]"],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, "[redacted JWT]"],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, "[redacted]"],
  [/\bxox[a-z]-[A-Za-z0-9-]{8,}/g, "[redacted]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted]"],
  [/(_authToken\s*=\s*)\S+/gi, "$1[redacted]"],
  [/(password\s*[=:]\s*)\S+/gi, "$1[redacted]"],
  // KEY=value lines, as in .env files and shell exports: the name stays, the value goes.
  [/^([ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]*[ \t]*=[ \t]*)(?!\[redacted).+$/gm, "$1[redacted]"],
]; // prettier-ignore

/** Shannon entropy in bits per character. */
function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const c of text) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values())
    bits -= (n / text.length) * Math.log2(n / text.length);
  return bits;
}

/**
 * Written content as the approval view may show it: API keys (`sk-`, `ghp_`, `xox?-`, AKIA),
 * PEM blocks, JWTs, `_authToken=` and `password=` values, the values of `KEY=value` lines and
 * high-entropy tokens (24+ characters, letters and digits) become "[redacted]".
 */
export function redactSecretText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS)
    out = out.replace(pattern, replacement);
  return out.replace(/[A-Za-z0-9+/_=-]{24,}/g, (token) =>
    /[0-9]/.test(token) && /[A-Za-z]/.test(token) && entropy(token) >= 3.5
      ? "[redacted]"
      : token,
  );
}

const SECRET_NAMES = [
  /^\.env/, /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|asc|gpg|ovpn)$/, /^id_(?:rsa|dsa|ecdsa|ed25519)/,
  /^(?:\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.htpasswd|\.pgpass|\.dockercfg)$/,
  /credential/, /secret/, /token/, /password/,
]; // prettier-ignore
const SECRET_DIRS = [
  "/.ssh/",
  "/.aws/",
  "/.gnupg/",
  "/.docker/",
  "/.kube/",
  "/.config/gcloud/",
];

/** A file whose written content the approval view never shows, even redacted. */
export function isSecretPath(path: string): boolean {
  const folded = `/${path.replace(/\\/g, "/").toLowerCase()}`;
  const name = basename(folded);
  return (
    SECRET_NAMES.some((pattern) => pattern.test(name)) ||
    SECRET_DIRS.some((dir) => folded.includes(dir))
  );
}

export interface WrittenContent {
  /** Where in the params, e.g. `content`, `edits[0].newText`, `files[2].content`. */
  key: string;
  /** The file it is written to: the nearest path-like param. */
  file?: string;
  text: string;
}

const PATH_KEY =
  /^(?:path|file|filename|filepath|file_path|target|destination|dest)$/i;

/** Every piece of written content in a call's params, with the file it goes to. */
export function writeContents(
  params: Record<string, unknown>,
): WrittenContent[] {
  const out: WrittenContent[] = [];
  const nearestPath = (scope: Record<string, unknown>, outer?: string) => {
    const own = Object.entries(scope).find(
      ([k, v]) => PATH_KEY.test(k) && typeof v === "string",
    );
    return own ? (own[1] as string) : outer;
  };
  const strings = (value: unknown, key: string, file: string | undefined, found: WrittenContent[]) => {
    if (typeof value === "string") found.push({ key, ...(file ? { file } : {}), text: value });
    else if (Array.isArray(value)) value.forEach((v, i) => strings(v, `${key}[${i}]`, file, found));
    else if (value && typeof value === "object")
      for (const [k, v] of Object.entries(value)) if (isContentKey(k)) strings(v, `${key}.${k}`, file, found);
  }; // prettier-ignore
  const visit = (value: unknown, key: string, file: string | undefined, depth: number) => {
    if (depth > 32 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach((v, i) => visit(v, `${key}[${i}]`, file, depth + 1));
      return;
    }
    const scope = value as Record<string, unknown>;
    const here = nearestPath(scope, file);
    for (const [k, v] of Object.entries(scope)) {
      const at = key ? `${key}.${k}` : k;
      if (!isContentKey(k)) {
        visit(v, at, here, depth + 1);
        continue;
      }
      const found: WrittenContent[] = [];
      strings(v, at, here, found);
      if (found.length === 0 || typeof v === "string") out.push({ key: at, ...(here ? { file: here } : {}), text: textOf(v) });
      else out.push(...found);
    }
  }; // prettier-ignore
  visit(params, "", undefined, 0);
  return out;
}

/** Most characters of one piece of written content the approval view shows. */
const MAX_SHOWN = 8_000;

export interface WrittenContentShown {
  key: string;
  file?: string;
  bytes: number;
  sha256: string;
  /** Redacted (redactSecretText) and clipped to MAX_SHOWN; absent for a secrets file. */
  text?: string;
  truncated?: true;
  hidden?: "secrets file";
}

/**
 * What the approval view shows of a held write's content, decrypted from its params: redacted,
 * clipped, never for a secrets file (`.env`, keys, `.npmrc`, ...), always with size and sha256
 * (the same as the preview and the audit log carry).
 */
export function showWrittenContent(
  params: Record<string, unknown>,
): WrittenContentShown[] {
  return writeContents(params).map(({ key, file, text }) => {
    const base = {
      key,
      ...(file ? { file } : {}),
      bytes: Buffer.byteLength(text),
      sha256: createHash("sha256").update(text).digest("hex"),
    };
    if (file && isSecretPath(file)) return { ...base, hidden: "secrets file" };
    const redacted = redactSecretText(text);
    return redacted.length > MAX_SHOWN
      ? { ...base, text: redacted.slice(0, MAX_SHOWN), truncated: true }
      : { ...base, text: redacted };
  });
}
