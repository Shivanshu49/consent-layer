import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { canonicalJson } from "./canonical-json.js";
import { tokenize } from "./manifest.js";
import { looksSecret, maskCredentialText } from "./redact.js";

const BASE64_32_BYTES = /^[A-Za-z0-9+/]{43}=$/;
const GENERATE = "generate one with: openssl rand -base64 32";

/**
 * Reads a 32-byte key from an env value (base64). Refuses missing, malformed and weak keys, and
 * never echoes the value. Random 32-byte keys have ~31 distinct bytes; fewer than 16 means a
 * placeholder or a pattern.
 */
export function parseKey(name: string, value: string | undefined): Buffer {
  if (!value?.trim()) throw new Error(`${name} is not set; ${GENERATE}`);
  if (!BASE64_32_BYTES.test(value.trim()))
    throw new Error(`${name} must be 32 bytes, base64-encoded; ${GENERATE}`);
  const key = Buffer.from(value.trim(), "base64");
  if (new Set(key).size < 16)
    throw new Error(`${name} looks weak (repeated bytes); ${GENERATE}`);
  return key;
}

/**
 * Where the keys and credentials live by default: `$XDG_CONFIG_HOME/consent-layer` when that is a
 * non-empty absolute path (the XDG spec says to ignore anything else), else
 * `~/.config/consent-layer`. A relative one would put the keys wherever the process started.
 */
export const keyDirectory = (
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string => {
  const xdg = env.XDG_CONFIG_HOME;
  return join(
    xdg && isAbsolute(xdg) ? xdg : join(home, ".config"),
    "consent-layer",
  );
};

const keyFile = (env: NodeJS.ProcessEnv, home: string, name: string) =>
  join(keyDirectory(env, home), name);

/**
 * Where the approver secret lives by default: outside any workspace an agent works in.
 * `CONSENT_APPROVER_SECRET_FILE` overrides it.
 */
export function approverSecretFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return env.CONSENT_APPROVER_SECRET_FILE ?? keyFile(env, home, "approver.key");
}

/** Where the gateway-scope secret lives by default. `CONSENT_SERVICE_SECRET_FILE` overrides it. */
export function serviceSecretFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return env.CONSENT_SERVICE_SECRET_FILE ?? keyFile(env, home, "service.key");
}

/**
 * Where the audit key lives by default: it signs audit checkpoints, so it is never in the
 * database. `CONSENT_AUDIT_KEY_FILE` overrides it.
 */
export function auditKeyFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return env.CONSENT_AUDIT_KEY_FILE ?? keyFile(env, home, "audit.key");
}

/**
 * Where every signed audit checkpoint is also appended, outside the database: deleting the newest
 * events together with their checkpoints in the DB still shows here. `CONSENT_AUDIT_ANCHOR_FILE`
 * overrides it.
 */
export function auditAnchorFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return (
    env.CONSENT_AUDIT_ANCHOR_FILE ?? keyFile(env, home, "audit-checkpoints.log")
  );
}

/**
 * Where the browser session key lives by default: it signs the approvals app's session cookies,
 * so it is only ever read by the API. `CONSENT_SESSION_SECRET_FILE` overrides it.
 */
export function sessionSecretFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return env.CONSENT_SESSION_SECRET_FILE ?? keyFile(env, home, "session.key");
}

/**
 * Where the forwarder key lives by default: the approvals app signs the requests it forwards to
 * the API with it, so the API can tell them from anyone else's on loopback.
 * `CONSENT_FORWARDER_SECRET_FILE` overrides it.
 */
export function forwarderSecretFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return (
    env.CONSENT_FORWARDER_SECRET_FILE ?? keyFile(env, home, "forwarder.key")
  );
}

/**
 * Where the VAPID key lives by default: the API signs its push notifications to the phone with it
 * (a P-256 private key). `CONSENT_VAPID_KEY_FILE` overrides it.
 */
export function vapidKeyFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return env.CONSENT_VAPID_KEY_FILE ?? keyFile(env, home, "vapid.key");
}

/**
 * Credentials besides the keys, each in its own chmod 600 file like them, never in an .env file
 * an agent can read: `[variable that moves it, default file name, label]`. The API reads the
 * first four; docker compose (`pnpm infra:up`) the last two. All are protected paths.
 */
export const CREDENTIAL_FILES = {
  database_url: ["CONSENT_DATABASE_URL_FILE", "database.url", "the database URL file"],
  migration_database_url: ["CONSENT_MIGRATION_DATABASE_URL_FILE", "migration-database.url", "the migration database URL file"],
  redis_password: ["CONSENT_REDIS_PASSWORD_FILE", "redis.password", "the Redis password file"],
  data_key: ["CONSENT_DATA_KEY_FILE", "data.key", "the data key file"],
  postgres_password: ["CONSENT_POSTGRES_PASSWORD_FILE", "postgres.password", "the Postgres owner password file"],
  postgres_app_password: ["CONSENT_POSTGRES_APP_PASSWORD_FILE", "postgres-app.password", "the Postgres runtime role password file"],
} as const; // prettier-ignore
export type CredentialKind = keyof typeof CREDENTIAL_FILES;

/** Where a credential file lives: its variable, else `~/.config/consent-layer/<name>`. */
export function credentialFile(
  kind: CredentialKind,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const [variable, name] = CREDENTIAL_FILES[kind];
  return env[variable] ?? keyFile(env, home, name);
}

/**
 * Consent Layer's own files in the key directory, by default name: the six keys, every credential
 * file, the audit checkpoint log, and web push's key still to come. No tool server is ever handed
 * one.
 */
export const RESERVED_FILE_NAMES: readonly string[] = [
  "approver.key",
  "service.key",
  "audit.key",
  "session.key",
  "forwarder.key",
  "vapid.key",
  "audit-checkpoints.log",
  ...Object.values(CREDENTIAL_FILES).map(([, name]) => name),
];

/**
 * A credential file named in `consent.config.json` (`"env": { "GITHUB_TOKEN": { "file":
 * "github.token" } }`): a plain name in the key directory, which tools may not touch. Never one of
 * Consent Layer's own files, in any case (macOS and Windows ignore it) or with anything after it
 * (`approver.key.bak`, Windows' trailing `.`).
 */
export const CredentialFileName = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
    "a file name in the key directory (letters, digits, '.', '_', '-'; no '/')",
  )
  .refine((name) => {
    const lower = name.toLowerCase();
    return !RESERVED_FILE_NAMES.some(
      (own) => lower === own || lower.startsWith(`${own}.`),
    );
  }, "one of Consent Layer's own keys or credentials, which no tool server gets: give the server's token a file of its own, e.g. github.token");

const URL_WITH_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*:[^/@\s]+@/i;

/**
 * A value that is a credential whatever it is called: a known token format (`ghp_`, `sk-`,
 * `AKIA`, `xoxb-`, a PEM private key), a URL with a password, a 32-byte base64 key.
 */
export function looksLikeCredential(value: string): boolean {
  return (
    maskCredentialText(value) !== value ||
    URL_WITH_PASSWORD.test(value.trim()) ||
    BASE64_32_BYTES.test(value.trim())
  );
}

/** Names that say what a secret is about, not the secret: `API_KEY_FILE`, `AUTH_URL`, `SESSION_ID`. */
const ABOUT_A_SECRET = new Set(["file", "files", "path", "dir", "url", "uri", "host", "port", "user", "username", "name", "id", "env", "enabled", "mode", "type"]); // prettier-ignore
const secretName = (name: string) =>
  looksSecret(name) && !ABOUT_A_SECRET.has(tokenize(name).at(-1) ?? "");
/** What a secret-looking name can hold that is not a secret: a flag, a number, a path. */
const holdsSecret = (value: string) => {
  const v = value.trim();
  return (
    v !== "" &&
    !/^(?:true|false|yes|no|on|off|-?\d+(?:\.\d+)?)$/i.test(v) &&
    !/^[/~.]/.test(v)
  );
};

/**
 * Where a `consent.config.json` holds what looks like a secret, as `servers[0].env.GITHUB_TOKEN`,
 * never the value: an env value under a secret-looking name or that looks like a credential, an
 * argument that does (`--token=x`, `--api-key x`, `ghp_...`), a server URL with a password, a
 * secret-looking query parameter or a credential in it. Tokens belong in credential files in the
 * key directory, referenced as `{ "file": "<name>" }`: an agent that reads the config has the
 * rest.
 */
export function secretsInConfig(config: unknown): string[] {
  const found: string[] = [];
  const servers =
    config && typeof config === "object" && "servers" in config
      ? config.servers
      : undefined;
  if (!Array.isArray(servers)) return found;
  servers.forEach((server: unknown, i) => {
    if (!server || typeof server !== "object") return;
    const { env, args, url } = server as Record<string, unknown>;
    const at = `servers[${i}]`;
    if (env && typeof env === "object")
      for (const [name, value] of Object.entries(env))
        if (
          typeof value === "string" &&
          ((secretName(name) && holdsSecret(value)) ||
            looksLikeCredential(value))
        )
          found.push(`${at}.env.${name}`);
    if (Array.isArray(args))
      args.forEach((arg: unknown, j) => {
        if (typeof arg !== "string") return;
        const flag = /^--?([A-Za-z][A-Za-z0-9_-]*)(?:=([\s\S]*))?$/.exec(arg);
        const next: unknown = args[j + 1];
        if (looksLikeCredential(arg)) found.push(`${at}.args[${j}]`);
        else if (flag?.[2] !== undefined) {
          if (secretName(flag[1]!) && holdsSecret(flag[2]))
            found.push(`${at}.args[${j}]`);
        } else if (
          flag &&
          secretName(flag[1]!) &&
          typeof next === "string" &&
          !next.startsWith("-") &&
          holdsSecret(next) &&
          !looksLikeCredential(next)
        )
          found.push(`${at}.args[${j + 1}]`);
      });
    if (typeof url === "string") {
      let parsed: URL | undefined;
      try {
        parsed = new URL(url);
      } catch {
        // not a URL: the schema refuses it
      }
      if (
        looksLikeCredential(url) ||
        (parsed &&
          (parsed.password !== "" ||
            [...parsed.searchParams].some(
              ([name, value]) => secretName(name) && holdsSecret(value),
            )))
      )
        found.push(`${at}.url`);
    }
  });
  return found;
}

/** Development only: allows CONSENT_SERVICE_SECRET in the environment (with a warning). */
export const DEV_SECRETS_FLAG = "CONSENT_DEV_SECRETS_IN_ENV";

/**
 * The gateway-scope secret, from its chmod 600 file. In the environment it would usually sit in
 * an .env file an agent can read, so that needs CONSENT_DEV_SECRETS_IN_ENV=1 and returns a
 * warning to log.
 */
export function loadServiceSecret(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): { secret: Buffer; warning?: string } {
  if (env.CONSENT_SERVICE_SECRET === undefined)
    return {
      secret: readKeyFile(
        "CONSENT_SERVICE_SECRET_FILE",
        serviceSecretFile(env, home),
      ),
    };
  if (env[DEV_SECRETS_FLAG] !== "1")
    throw new Error(
      `CONSENT_SERVICE_SECRET is set in the environment, where an agent may read it. Put it in a chmod 600 file (CONSENT_SERVICE_SECRET_FILE, default ${serviceSecretFile(env, home)}), or set ${DEV_SECRETS_FLAG}=1 for development only.`,
    );
  return {
    secret: parseKey("CONSENT_SERVICE_SECRET", env.CONSENT_SERVICE_SECRET),
    warning: `CONSENT_SERVICE_SECRET is read from the environment (${DEV_SECRETS_FLAG}=1): for development only, an agent that can read the environment can act as the gateway.`,
  };
}

/**
 * Reads a key file (one base64 line, as `openssl rand -base64 32` writes it). Refuses a file that
 * group or others can read or write: like an SSH key, it must be `chmod 600`.
 */
export function readKeyFile(name: string, path: string): Buffer {
  return parseKey(name, readSecretFile(name, path));
}

/**
 * Reads a secret file (a key, a password, a URL with one in it), trimmed. Refuses one that is not
 * a regular file, that is not yours (like ssh: whoever owns it can swap it), that group or others
 * can read or write (`chmod 600`), or that is empty. Never echoes its content.
 */
export function readSecretFile(
  name: string,
  path: string,
  uid: number | undefined = process.getuid?.(),
): string {
  let mode: number;
  let owner: number;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw new Error("not a regular file");
    ({ mode, uid: owner } = stat);
  } catch (err) {
    throw new Error(
      `${name}: cannot read ${path} (${err instanceof Error ? err.message : String(err)})`,
      { cause: err },
    );
  }
  if (uid !== undefined && owner !== uid)
    throw new Error(
      `${name}: ${path} is owned by uid ${owner}, not you (uid ${uid}); chown it to yourself`,
    );
  if (process.platform !== "win32" && (mode & 0o077) !== 0)
    throw new Error(
      `${name}: ${path} is readable by other users; run chmod 600 ${path}`,
    );
  const value = readFileSync(path, "utf8").trim();
  if (!value) throw new Error(`${name}: ${path} is empty`);
  return value;
}

/**
 * Who a token speaks for. `gateway` proposes, claims and reports, and may only turn the kill
 * switch on; `approver` (the user) approves, denies, cancels and may turn it off. Each has its own
 * secret, and the gateway never holds the approver's.
 */
export type TokenScope = "gateway" | "approver";
/**
 * What a token can speak for: a scope, or `forwarder`, the approvals app vouching for the headers
 * of a request it forwards. A forwarder token is never a scope: no route accepts one.
 */
export type TokenSubject = TokenScope | "forwarder";

/** Tokens live one minute; the API tolerates 30 s of clock skew. */
export const SERVICE_TOKEN_TTL_MS = 60_000;
const MAX_SKEW_MS = 30_000;
const Claims = z.strictObject({
  sub: z.enum(["gateway", "approver", "forwarder"]),
  iat: z.int(),
  exp: z.int(),
  jti: z.uuidv4().optional(),
  /** requestBinding() of the one request this token may make (approver tokens). */
  req: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});

/**
 * The one request a token is for: sha256 of the method, the path with its query, and the JSON body
 * (`null` for a GET, `{}` for a POST without one), canonical, so a token signed for one request
 * never verifies for another. Throws for a body canonical JSON cannot hold.
 */
export const requestBinding = (method: string, path: string, body?: unknown) =>
  createHash("sha256")
    .update(
      canonicalJson({
        purpose: "consent-layer/token-request/v1",
        method: method.toUpperCase(),
        path,
        body: method.toUpperCase() === "GET" ? null : (body ?? {}),
      }),
    )
    .digest("hex");

// The scope is in the MAC input too: a token never verifies for the other scope, whatever the key.
const mac = (secret: Buffer, scope: TokenSubject, payload: string) =>
  createHmac("sha256", secret)
    .update(`consent-layer/token/v1/${scope}\n${payload}`)
    .digest("base64url");

/**
 * Short-lived HMAC-SHA256 token, `<claims>.<mac>` in base64url, for `Authorization: Bearer`;
 * `request` (requestBinding()) limits it to that one request.
 */
export function signServiceToken(
  secret: Buffer,
  scope: TokenSubject,
  now = Date.now(),
  request?: string,
): string {
  const payload = Buffer.from(
    JSON.stringify({
      sub: scope,
      iat: now,
      exp: now + SERVICE_TOKEN_TTL_MS,
      ...(scope === "approver" ? { jti: randomUUID() } : {}),
      ...(request === undefined ? {} : { req: request }),
    }),
  ).toString("base64url");
  return `${payload}.${mac(secret, scope, payload)}`;
}

/**
 * True only for an untampered, unexpired token of exactly `scope`, signed with `secret`, no
 * longer-lived than SERVICE_TOKEN_TTL_MS. Approver tokens require the matching requestBinding()
 * even when the caller only wants to check the signature.
 */
export function verifyServiceToken(
  secret: Buffer,
  token: unknown,
  scope: TokenSubject,
  now = Date.now(),
  request?: string,
): boolean {
  return verifiedServiceClaims(secret, token, scope, now, request) !== null;
}

/** The guard uses the verified id and expiry to spend an approver token exactly once. */
export function verifiedServiceClaims(
  secret: Buffer,
  token: unknown,
  scope: TokenSubject,
  now: number,
  request?: string,
): z.infer<typeof Claims> | null {
  if (typeof token !== "string" || token.length > 512) return null;
  const [payload, sig, ...rest] = token.split(".");
  if (!payload || !sig || rest.length > 0) return null;
  const expected = Buffer.from(mac(secret, scope, payload));
  const given = Buffer.from(sig);
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return null;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const parsed = Claims.safeParse(claims);
  if (!parsed.success) return null;
  const { sub, iat, exp, req, jti } = parsed.data;
  if (
    sub !== scope ||
    (scope === "approver" && (!jti || request === undefined)) ||
    (request !== undefined && req !== request) ||
    !(
      exp > now &&
      iat <= now + MAX_SKEW_MS &&
      exp - iat <= SERVICE_TOKEN_TTL_MS
    )
  )
    return null;
  return parsed.data;
}
