import { createHmac } from "node:crypto";
import { basename } from "node:path";
import { type Manifest, tokenize } from "./manifest.js";
import { REDACTED } from "./describe.js";
import { storable } from "./nfkc.js";
import { isPathName } from "./protected-paths.js";

export { REDACTED };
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
 * size, and its HMAC with `key`, which tells two contents apart. A plain hash would let whoever
 * reads it test guesses for a short one (a password). The content itself is only in the held
 * (encrypted) params, shown decrypted and redacted to the approver.
 */
export function contentSummary(value: unknown, key?: Buffer): string {
  const text = textOf(value);
  const hmac = key && createHmac("sha256", key).update(text).digest("hex");
  return `[content: ${Buffer.byteLength(text)} bytes${hmac ? `, hmac ${hmac}` : ""}]`;
}
/** `derivedKey(service secret, CONTENT_KEY)`: the same in the gateway, the hook and the API. */
export const CONTENT_KEY = "content/v1";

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

/** What stands in for written content: its summary, or nothing at all for a denied call. */
type Summary = (value: unknown) => string;

function clip(
  value: unknown,
  depth: number,
  write: boolean,
  summary: Summary,
): unknown {
  if (typeof value === "string") {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_ITEMS)
      .map((item) => clip(item, depth + 1, write, summary));
    const hidden = value.length - MAX_ITEMS;
    return hidden > 0 ? [...items, `…(+${hidden} more)`] : items;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      isContentKey(key) || (write && !writeShows(key, item))
        ? summary(item)
        : looksSecret(key)
          ? REDACTED
          : clip(item, depth + 1, write, summary),
    ]),
  );
}

/**
 * The secrets files a call names (`.env`, keys, `.npmrc`, `~/.ssh/...`): every string under a
 * path-named key (`isPathName`, the one test of path-ness everywhere), at any depth. Past 1,000
 * values or 32 levels it stops with `capped` (fail closed: the preview shows nothing).
 */
export function secretsFilesIn(params: unknown): {
  files: string[];
  capped: boolean;
} {
  const files: string[] = [];
  let left = 1000;
  let capped = false;
  const visit = (value: unknown, path: boolean, depth: number) => {
    if (capped) return;
    if (--left < 0 || depth > 32) {
      capped = true;
      return;
    }
    if (typeof value === "string") {
      if (path && isSecretPath(value)) files.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, path, depth + 1);
    } else if (value && typeof value === "object") {
      // A path is a string under a path-named key, or in a list there (`files: [...]`).
      for (const [key, item] of Object.entries(value))
        visit(item, isPathName(key), depth + 1);
    }
  };
  visit(params, false, 0);
  return { files, capped };
}

/**
 * Copy of tool-call params safe to log or show: only names in the manifest's params_preview keep
 * their value (clipped), credential-like names never do, and everything else is "[redacted]".
 * Written content (`content`, `edits`, `oldText`, ... at any depth) is always only its size and
 * keyed hash (`key`), whatever the manifest lists. On a write (risk >= 1 with a path param) so is every
 * other text but its paths and a little metadata (`message`, `branch`, `owner`, `repo`,
 * `encoding`, `mode`), and a write to a secrets file shows nothing at all. A denied call
 * (`denied`) carries no summary either: its content is "[redacted]", since it never runs and
 * nobody needs to compare it.
 */
export function redactParams(
  params: unknown,
  manifest?: Pick<Manifest, "params_preview" | "risk">,
  { denied = false, key }: { denied?: boolean; key?: Buffer } = {},
): Record<string, unknown> {
  const summary: Summary = denied
    ? () => REDACTED
    : (value) => contentSummary(value, key);
  if (params === undefined) return {};
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    return { "(params)": REDACTED };
  }
  const entries = Object.entries(params);
  const write =
    (manifest?.risk ?? 0) >= 1 && entries.some(([name]) => isPathName(name));
  if (write) {
    const secrets = secretsFilesIn(params);
    if (secrets.capped || secrets.files.length > 0)
      return Object.fromEntries(entries.map(([name]) => [name, REDACTED]));
  }
  const shown = new Set(manifest?.params_preview ?? []);
  return Object.fromEntries(
    entries.map(([name, value]) => [
      storable(name),
      isContentKey(name)
        ? summary(value)
        : !shown.has(name) || looksSecret(name)
          ? REDACTED
          : write && !writeShows(name, value)
            ? summary(value)
            : storable(clip(value, 0, write, summary)),
    ]),
  );
}

/**
 * Credentials in a known format, masked in the approval view: GitHub (`ghp_`, `gho_`, `ghu_`,
 * `ghs_`, `ghr_`, `github_pat_`), `sk-` API keys, AWS access key ids (`AKIA`, `ASIA`), Slack
 * (`xoxb-` and friends) and PEM private keys. Nothing else is: the approver sees the rest as is.
 */
const CREDENTIALS: [RegExp, (match: string) => string][] = [
  [/-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----[\s\S]*?(?:-----END \1PRIVATE KEY-----|$)/g, (m) => `-----BEGIN ${/^-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY/.exec(m)![1]!}PRIVATE KEY-----`],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, () => "github_pat_"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, (m) => m.slice(0, 4)],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, () => "sk-"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, (m) => m.slice(0, 4)],
  [/\bxox[abposr]-[A-Za-z0-9-]{8,}/g, (m) => m.slice(0, 5)],
]; // prettier-ignore

/** A string with every known credential as `[secret: ghp_… 40 chars]`. */
export function maskCredentialText(text: string): string {
  let out = text;
  for (const [pattern, kind] of CREDENTIALS)
    out = out.replace(
      pattern,
      (m) => `[secret: ${kind(m)}… ${Array.from(m).length} chars]`,
    );
  return out;
}

/** A copy of params with every known credential masked (maskCredentialText), keys kept. */
export function maskCredentials(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return maskCredentialText(value);
  if (!value || typeof value !== "object" || depth > 64) return value;
  if (Array.isArray(value))
    return value.map((item) => maskCredentials(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      maskCredentials(item, depth + 1),
    ]),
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

/**
 * A secrets file: a write to one previews nothing (logs, the actions table, the audit log), and
 * the approval view shows its content under a warning.
 */
export function isSecretPath(path: string): boolean {
  const folded = `/${path.replace(/\\/g, "/").toLowerCase()}`;
  const name = basename(folded);
  return (
    SECRET_NAMES.some((pattern) => pattern.test(name)) ||
    SECRET_DIRS.some((dir) => folded.includes(dir))
  );
}
