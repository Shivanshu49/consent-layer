import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { canonicalJson } from "./canonical-json.js";
import { tokenize } from "./manifest.js";
import { readBounded } from "./read-bounded.js";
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

/**
 * The path in a CONSENT_*_FILE variable, or by default the file `name` in the key directory. A key
 * or password pasted there by mistake is refused by the variable's name, before anything can print
 * it or use it as a file name: it is no full path, or, if it starts with "/", no folder of it exists.
 */
function keyFile(
  variable: string,
  env: NodeJS.ProcessEnv,
  home: string,
  name: string,
): string {
  const value = env[variable];
  if (value === undefined) return join(keyDirectory(env, home), name);
  let found = resolve(value);
  while (!existsSync(found) && found !== dirname(found)) found = dirname(found);
  if (
    !isAbsolute(value) ||
    found === dirname(found) ||
    looksLikeCredential(value)
  )
    throw new Error(
      `${variable} must be the full path of a file, in a folder that exists. Its value is not shown: it may be a key.`,
    );
  return value;
}

/**
 * Where the approver secret lives by default: outside any workspace an agent works in.
 * `CONSENT_APPROVER_SECRET_FILE` overrides it.
 */
export function approverSecretFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return keyFile("CONSENT_APPROVER_SECRET_FILE", env, home, "approver.key");
}

/**
 * Where the approver's public key lives by default: all the API needs to check approver tokens, so
 * it never reads approver.key. `CONSENT_APPROVER_PUBLIC_KEY_FILE` overrides it.
 */
export function approverPublicKeyFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return keyFile("CONSENT_APPROVER_PUBLIC_KEY_FILE", env, home, "approver.pub");
}

/** Where the gateway-scope secret lives by default. `CONSENT_SERVICE_SECRET_FILE` overrides it. */
export function serviceSecretFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return keyFile("CONSENT_SERVICE_SECRET_FILE", env, home, "service.key");
}

/**
 * Where the audit key lives by default: it signs audit checkpoints, so it is never in the
 * database. `CONSENT_AUDIT_KEY_FILE` overrides it.
 */
export function auditKeyFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return keyFile("CONSENT_AUDIT_KEY_FILE", env, home, "audit.key");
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
  return keyFile(
    "CONSENT_AUDIT_ANCHOR_FILE",
    env,
    home,
    "audit-checkpoints.log",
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
  return keyFile("CONSENT_SESSION_SECRET_FILE", env, home, "session.key");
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
  return keyFile("CONSENT_FORWARDER_SECRET_FILE", env, home, "forwarder.key");
}

/**
 * Where the VAPID key lives by default: the API signs its push notifications to the phone with it
 * (a P-256 private key). `CONSENT_VAPID_KEY_FILE` overrides it.
 */
export function vapidKeyFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return keyFile("CONSENT_VAPID_KEY_FILE", env, home, "vapid.key");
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
  return keyFile(variable, env, home, name);
}

/**
 * Consent Layer's own files in the key directory, by default name: the keys, the approver's public
 * key, every credential file and the audit checkpoint log. No tool server is ever handed one.
 */
export const RESERVED_FILE_NAMES: readonly string[] = [
  "approver.key",
  "approver.pub",
  "service.key",
  "audit.key",
  "session.key",
  "forwarder.key",
  "vapid.key",
  "audit-checkpoints.log",
  // The installed command's: what `up` remembers, and what `delete-data` has begun to delete.
  "settings.json",
  "delete-data.json",
  // The tokens of your chat bots (docs/chat.md).
  "chat.json",
  // The login of your organisation (docs/teams.md).
  "sso.json",
  // The encrypted tokens of the Rust daemon (docs/daemon.md).
  "vault.json",
  ...Object.values(CREDENTIAL_FILES).map(([, name]) => name),
];

/**
 * Where the tokens of your tool servers are, and nothing else: so no copy of one of Consent
 * Layer's keys beside the originals (`backup1`) can be handed to a tool server by its name.
 */
export const toolKeyDirectory = (
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
) => join(keyDirectory(env, home), "tools");

/** Your chat bots, if you have any. No variable moves it. */
export const chatFile = (
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
) => join(keyDirectory(env, home), "chat.json");

/** The login of your organisation, if your team uses one. No variable moves it. */
export const ssoFile = (
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
) => join(keyDirectory(env, home), "sso.json");

/** A key for one purpose, made from another: whoever has it cannot get back to that one. */
export const derivedKey = (secret: Buffer, purpose: string): Buffer =>
  createHmac("sha256", secret).update(`consent-layer/${purpose}`).digest();

/**
 * A credential file named in `consent.config.json` (`"env": { "GITHUB_TOKEN": { "file":
 * "github.token" } }`): a plain name in toolKeyDirectory, which tools may not touch. Never one of
 * Consent Layer's own files, in any case (macOS and Windows ignore it) or with anything after it
 * (`approver.key.bak`, Windows' trailing `.`).
 */
export const CredentialFileName = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
    "a file name (letters, digits, '.', '_', '-'; no '/')",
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
 * secret-looking query parameter or a credential in it. A header value is like an env value.
 * Tokens belong in credential files in toolKeyDirectory, referenced as `{ "file": "<name>" }`: an
 * agent that reads the config has the rest.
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
    const { env, headers, args, url } = server as Record<string, unknown>;
    const at = `servers[${i}]`;
    for (const [where, values] of Object.entries({ env, headers }))
      if (values && typeof values === "object")
        for (const [name, value] of Object.entries(values))
          if (
            typeof value === "string" &&
            ((secretName(name) && holdsSecret(value)) ||
              looksLikeCredential(value))
          )
            found.push(`${at}.${where}.${name}`);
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
      `CONSENT_SERVICE_SECRET is set in the environment, where an agent may read it. Put it in a chmod 600 file (CONSENT_SERVICE_SECRET_FILE, default ${shownPath(serviceSecretFile(env, home), env)}), or set ${DEV_SECRETS_FLAG}=1 for development only.`,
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
 * How a message names a file: its path. In a container just its name, because the path there is
 * not where it is on your machine (each file is mounted by itself).
 */
export const shownPath = (
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): string => (env.CONSENT_CONTAINER === "1" ? basename(path) : path);

/** A file error's reason without the path that Node adds: `ENOENT: no such file or directory`. */
export function fileReason(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const { syscall } = err as NodeJS.ErrnoException;
  return syscall ? err.message.split(`, ${syscall}`, 1)[0]! : err.message;
}

/** Device and inode: the same file under any name, link or letter case. Never opens it. */
export function fileId(path: string): string | undefined {
  try {
    const { dev, ino } = statSync(path);
    return `${dev}:${ino}`;
  } catch {
    return undefined;
  }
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
  const shown = shownPath(path);
  const cannotRead = (err: unknown) =>
    new Error(`${name}: cannot read ${shown} (${fileReason(err)})`, {
      cause: err,
    });
  let mode: number;
  let owner: number;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw new Error("not a regular file");
    ({ mode, uid: owner } = stat);
  } catch (err) {
    throw cannotRead(err);
  }
  if (uid !== undefined && owner !== uid)
    throw new Error(
      `${name}: ${shown} is owned by uid ${owner}, not you (uid ${uid}); chown it to yourself`,
    );
  if (process.platform !== "win32" && (mode & 0o077) !== 0)
    throw new Error(
      `${name}: ${shown} is readable by other users; run chmod 600 ${shown}`,
    );
  let value: string;
  try {
    value = readBounded(path).trim();
  } catch (err) {
    throw cannotRead(err);
  }
  if (!value) throw new Error(`${name}: ${shown} is empty`);
  return value;
}

/**
 * Who a token speaks for. `gateway` proposes, claims and reports, and may only turn the kill
 * switch on; `approver` (the user) approves, denies, cancels and may turn it off. Each has its own
 * secret. Only the user's terminal commands hold the approver's: the API has its public key.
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
/**
 * The version of the API that the gateway, the terminal and the app speak. Increase it with a
 * change that an older one of them cannot work with. Each token names it; without a name it is 1.
 */
export const API_VERSION: number = 2;
/**
 * The oldest gateway that the API works with. Each MCP client and the hook have a copy of the
 * gateway of their own, and an upgrade of the API does not change it.
 */
const OLDEST_GATEWAY = 1;
const speaksOurs = ({ sub, v = 1 }: z.infer<typeof Claims>) =>
  v === API_VERSION ||
  (sub === "gateway" && v >= OLDEST_GATEWAY && v < API_VERSION);
const Claims = z.strictObject({
  v: z.int().optional(),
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

/** RFC 8410's fixed PKCS#8 header for an Ed25519 private key; the 32-byte seed follows it. */
const ED25519_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const approverPrivateKey = (secret: Buffer) =>
  createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8, secret]),
    format: "der",
    type: "pkcs8",
  });

/**
 * approver.pub's 32 bytes for approver.key's: the secret is an Ed25519 seed. Whoever holds the
 * public key can check approver tokens but never make one.
 */
export const approverPublicKey = (secret: Buffer): Buffer =>
  Buffer.from(
    createPublicKey(approverPrivateKey(secret)).export({ format: "jwk" }).x!,
    "base64url",
  );

// The scope is signed too: a token never verifies for the other scope, whatever the key.
const signedText = (scope: TokenSubject, payload: string) =>
  Buffer.from(`consent-layer/token/v1/${scope}\n${payload}`);
const mac = (secret: Buffer, scope: TokenSubject, payload: string) =>
  createHmac("sha256", secret).update(signedText(scope, payload)).digest();

/**
 * True if `sig` is `payload`'s for that scope. The scope picks the algorithm, never the token: an
 * approver token is an Ed25519 signature checked with the public key, the others an HMAC-SHA256
 * with the shared secret. One spelling per signature (base64url decoding forgives others).
 */
function signatureOk(
  key: Buffer,
  scope: TokenSubject,
  payload: string,
  sig: string,
): boolean {
  const given = Buffer.from(sig, "base64url");
  if (given.toString("base64url") !== sig) return false;
  if (scope === "approver")
    return verify(
      null,
      signedText(scope, payload),
      createPublicKey({
        key: { kty: "OKP", crv: "Ed25519", x: key.toString("base64url") },
        format: "jwk",
      }),
      given,
    );
  const expected = mac(key, scope, payload);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Short-lived token, `<claims>.<signature>` in base64url, for `Authorization: Bearer`; `request`
 * (requestBinding()) limits it to that one request. `secret` is the scope's own key file: an
 * approver token is signed with approver.key (Ed25519), the others with an HMAC-SHA256.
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
      ...(API_VERSION === 1 ? {} : { v: API_VERSION }),
      ...(scope === "approver" ? { jti: randomUUID() } : {}),
      ...(request === undefined ? {} : { req: request }),
    }),
  ).toString("base64url");
  const signature =
    scope === "approver"
      ? sign(null, signedText(scope, payload), approverPrivateKey(secret))
      : mac(secret, scope, payload);
  return `${payload}.${signature.toString("base64url")}`;
}

/**
 * True only for an untampered, unexpired token of exactly `scope`, no longer-lived than
 * SERVICE_TOKEN_TTL_MS. `key` is approverPublicKey() for approver tokens, else the shared secret.
 * Approver tokens require the matching requestBinding() even when the caller only wants to check
 * the signature.
 */
export function verifyServiceToken(
  key: Buffer,
  token: unknown,
  scope: TokenSubject,
  now = Date.now(),
  request?: string,
): boolean {
  return verifiedServiceClaims(key, token, scope, now, request) !== null;
}

/** What a token says, and nothing here is verified: only for the words of a refusal. */
function claimed(token: unknown) {
  if (typeof token !== "string" || token.length > 512) return undefined;
  const [payload = "", sig = "", ...rest] = token.split(".");
  if (rest.length > 0) return undefined;
  try {
    const { data } = Claims.safeParse(
      JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
    );
    return data && { ...data, sig: Buffer.from(sig, "base64url") };
  } catch {
    return undefined;
  }
}

/**
 * True for an approver token as v0.1.0 signed it (an HMAC: 32 bytes, not 64). Never accepted: this
 * only lets the refusal say "update" instead of "invalid".
 */
export function isOldApproverToken(token: unknown): boolean {
  const claims = claimed(token);
  return claims?.sub === "approver" && claims.sig.length === 32;
}

/** True for a token of a gateway, a command or an app that speaks another version of the API. */
export function isOtherVersionToken(token: unknown): boolean {
  const claims = claimed(token);
  return claims !== undefined && !speaksOurs(claims);
}

/** The guard uses the verified id and expiry to spend an approver token exactly once. */
export function verifiedServiceClaims(
  key: Buffer,
  token: unknown,
  scope: TokenSubject,
  now: number,
  request?: string,
): z.infer<typeof Claims> | null {
  if (typeof token !== "string" || token.length > 512) return null;
  const [payload, sig, ...rest] = token.split(".");
  if (!payload || !sig || rest.length > 0) return null;
  if (!signatureOk(key, scope, payload, sig)) return null;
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
    !speaksOurs(parsed.data) ||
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
