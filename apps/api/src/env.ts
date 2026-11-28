import {
  CREDENTIAL_FILES,
  type CredentialKind,
  DEV_SECRETS_FLAG,
  approverSecretFile,
  auditAnchorFile,
  auditKeyFile,
  credentialFile,
  loadServiceSecret,
  parseKey,
  readKeyFile,
  readSecretFile,
  sessionSecretFile,
} from "@consent-layer/core";
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { z } from "zod";

const Url = (protocols: RegExp) => z.url({ protocol: protocols });
const Seconds = (min: number, max: number, fallback: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

/** Logged at startup when browser approvals are on (also recorded in the audit log). */
export const BROWSER_APPROVALS_ON =
  "!!! SECURITY: CONSENT_BROWSER_APPROVALS=on. A browser session can approve actions, turn the kill switch off and confirm rules with a passkey tap. An agent that controls that browser (CDP, Playwright, an extension) can redirect your tap to a different action, or may have enrolled a passkey of its own (docs/THREAT_MODEL.md). Turn it on only if no agent can drive the browser profile you approve in. !!!";

const EnvSchema = z.object({
  /** Where Redis is, without its password (that is in its own file). */
  REDIS_URL: Url(/^rediss?$/),
  API_PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
  /** Loopback by default: approval endpoints must not be reachable from the network. */
  API_HOST: z.string().min(1).default("127.0.0.1"),
  /** Agreed default: an unanswered ASK expires after an hour. */
  ASK_EXPIRY_SEC: Seconds(60, 7 * 86_400, 3600),
  /** How long a gateway has to run an action and report back before it is marked failed. */
  EXECUTION_LEASE_SEC: Seconds(10, 86_400, 600),
  /** Proposals per minute: per confirmed gateway, per unconfirmed gateway, all unconfirmed. */
  PROPOSALS_PER_MIN: Seconds(1, 100_000, 600),
  UNCONFIRMED_PROPOSALS_PER_MIN: Seconds(1, 100_000, 20),
  UNCONFIRMED_PROPOSALS_GLOBAL_PER_MIN: Seconds(1, 100_000, 60),
  /**
   * `off` (the default, fail closed): a browser session may not approve or loosen anything, even
   * with a passkey proof (the approver key's token still can). `on` lets a session do it with a
   * passkey tap; the browser is not a trusted display yet (docs/THREAT_MODEL.md).
   */
  CONSENT_BROWSER_APPROVALS: z.enum(["on", "off"]).default("off"),
});

/**
 * The approvals app's origins (`CONSENT_WEB_ORIGINS`, comma-separated). A passkey is bound to one
 * RP ID, a hostname that is never an IP address, so every origin shares one hostname. Plain http
 * only on localhost, which browsers treat as a secure context.
 */
export function parseWebOrigins(value: string | undefined): {
  webOrigins: string[];
  rpId: string;
} {
  const raw = (value ?? "http://localhost:3000")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (raw.length === 0)
    throw new Error("CONSENT_WEB_ORIGINS must list at least one origin");
  const urls = raw.map((origin) => {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new Error("CONSENT_WEB_ORIGINS: each entry must be a URL");
    }
    if (url.pathname !== "/" || url.search || url.hash || url.username)
      throw new Error(
        "CONSENT_WEB_ORIGINS: each entry must be an origin (scheme, host, port), without a path",
      );
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host))
      throw new Error(
        "CONSENT_WEB_ORIGINS: the hostname must be a name, not an IP address (passkeys need one); use localhost",
      );
    if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && host === "localhost")
    )
      throw new Error(
        "CONSENT_WEB_ORIGINS: use https (plain http only for localhost)",
      );
    return url;
  });
  const hosts = new Set(urls.map((u) => u.hostname));
  if (hosts.size !== 1)
    throw new Error(
      "CONSENT_WEB_ORIGINS: all origins must share one hostname (a passkey is bound to one)",
    );
  return { webOrigins: urls.map((u) => u.origin), rpId: urls[0]!.hostname };
}

export interface ApiEnv {
  /** From its chmod 600 file (CONSENT_DATABASE_URL_FILE). */
  databaseUrl: string;
  /** REDIS_URL with the password from its chmod 600 file (CONSENT_REDIS_PASSWORD_FILE). */
  redisUrl: string;
  port: number;
  host: string;
  /** AES-256-GCM key for held actions' params (CONSENT_DATA_KEY). */
  dataKey: Buffer;
  /** HMAC secret shared with the gateway (its chmod 600 file): gateway-scope tokens. */
  serviceSecret: Buffer;
  /** HMAC secret for approver-scope tokens, read from a 0600 file the gateway never sees. */
  approverSecret: Buffer;
  /** Signs audit checkpoints (HMAC of the chain head). Read from a 0600 file, never stored in the DB. */
  auditKey: Buffer;
  /** Every checkpoint is also appended here (chmod 600, outside the DB). */
  auditAnchorFile: string;
  /** Signs the approvals app's session cookies (Better Auth's secret). Read from a 0600 file. */
  sessionSecret: Buffer;
  /** Where the approvals app is served; drives CSRF and Host checks and the passkey RP ID. */
  webOrigins: string[];
  /** The passkey relying party: the web origins' shared hostname. */
  rpId: string;
  /** False unless CONSENT_BROWSER_APPROVALS=on: step-up operations are refused to sessions. */
  browserApprovals: boolean;
  migrationDatabaseUrl?: string;
  askExpiryMs: number;
  leaseMs: number;
  rates: {
    confirmedPerMin: number;
    unconfirmedPerMin: number;
    unconfirmedGlobalPerMin: number;
  };
  /** To log at startup (a dev-only secret in the environment). */
  warnings?: string[];
}

/**
 * A credential from its chmod 600 file (CREDENTIAL_FILES). In the environment it would usually
 * sit in an .env file an agent can read: `envName` there is refused, unless
 * CONSENT_DEV_SECRETS_IN_ENV=1 (development only, with a warning).
 */
function credential(
  env: NodeJS.ProcessEnv,
  kind: CredentialKind,
  envName: string,
  warnings: string[],
  optional = false,
): string | undefined {
  const variable = CREDENTIAL_FILES[kind][0];
  const file = credentialFile(kind, env);
  if (env[envName] !== undefined) {
    if (env[DEV_SECRETS_FLAG] !== "1")
      throw new Error(
        `${envName} is set in the environment, where an agent may read it. Put it in a chmod 600 file (${variable}, default ${file}), or set ${DEV_SECRETS_FLAG}=1 for development only.`,
      );
    warnings.push(
      `${envName} is read from the environment (${DEV_SECRETS_FLAG}=1): for development only, an agent that can read the environment can read it too.`,
    );
    return env[envName];
  }
  if (optional && !existsSync(file)) return undefined;
  return readSecretFile(variable, file);
}

/** A postgres:// URL, or an error that names it without echoing it (it holds a password). */
function postgresUrl(name: string, value: string): string {
  if (!Url(/^postgres(ql)?$/).safeParse(value).success)
    throw new Error(`${name} must be a postgres:// URL`);
  return value;
}

/**
 * REDIS_URL with the password from its file. A password in REDIS_URL itself is an environment
 * credential (dev flag only). Redis without a password is refused: anything on the machine
 * could rewrite the timers that release held actions.
 */
function redisUrl(
  env: NodeJS.ProcessEnv,
  url: string,
  warnings: string[],
): string {
  const redis = new URL(url);
  const variable = CREDENTIAL_FILES.redis_password[0];
  const file = credentialFile("redis_password", env);
  if (redis.username || redis.password) {
    if (env[DEV_SECRETS_FLAG] !== "1")
      throw new Error(
        `REDIS_URL has credentials in it, where an agent may read them. Put the password in a chmod 600 file (${variable}, default ${file}) and leave it out of REDIS_URL, or set ${DEV_SECRETS_FLAG}=1 for development only.`,
      );
    if (!redis.password)
      throw new Error("REDIS_URL has a user but no password");
    warnings.push(
      `REDIS_URL's password is read from the environment (${DEV_SECRETS_FLAG}=1): for development only, an agent that can read the environment can read it too.`,
    );
    return url;
  }
  let password: string;
  try {
    password = readSecretFile(variable, file);
  } catch (err) {
    throw new Error(
      `Redis requires a password (requirepass): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  redis.password = encodeURIComponent(password);
  return redis.toString();
}

/** Validates the API's environment. Throws a readable error (never echoing a value) if invalid. */
export function loadEnv(env: NodeJS.ProcessEnv = process.env): ApiEnv {
  const result = EnvSchema.safeParse(env);
  if (!result.success)
    throw new Error(`Invalid environment:\n${z.prettifyError(result.error)}`);
  const warnings: string[] = [];
  const databaseUrl = postgresUrl(
    "DATABASE_URL",
    credential(env, "database_url", "DATABASE_URL", warnings)!,
  );
  const migration = credential(
    env,
    "migration_database_url",
    "MIGRATION_DATABASE_URL",
    warnings,
    true,
  );
  const migrationDatabaseUrl =
    migration === undefined
      ? undefined
      : postgresUrl("MIGRATION_DATABASE_URL", migration);
  const redis = redisUrl(env, result.data.REDIS_URL, warnings);
  const dataKey = parseKey(
    "CONSENT_DATA_KEY",
    credential(env, "data_key", "CONSENT_DATA_KEY", warnings),
  );
  const { secret: serviceSecret, warning } = loadServiceSecret(env);
  // In the environment it would sit in an .env file an agent can read: it belongs in a file.
  if (env.CONSENT_APPROVER_SECRET !== undefined)
    throw new Error(
      "CONSENT_APPROVER_SECRET must not be set in the environment; put it in a chmod 600 file outside the workspace (CONSENT_APPROVER_SECRET_FILE)",
    );
  const approverSecret = readKeyFile(
    "CONSENT_APPROVER_SECRET_FILE",
    approverSecretFile(env),
  );
  if (env.CONSENT_AUDIT_KEY !== undefined)
    throw new Error(
      "CONSENT_AUDIT_KEY must not be set in the environment; put it in a chmod 600 file outside the workspace (CONSENT_AUDIT_KEY_FILE)",
    );
  const auditKey = readKeyFile("CONSENT_AUDIT_KEY_FILE", auditKeyFile(env));
  if (env.CONSENT_SESSION_SECRET !== undefined)
    throw new Error(
      "CONSENT_SESSION_SECRET must not be set in the environment; put it in a chmod 600 file outside the workspace (CONSENT_SESSION_SECRET_FILE)",
    );
  const sessionSecret = readKeyFile(
    "CONSENT_SESSION_SECRET_FILE",
    sessionSecretFile(env),
  );
  const keys = [
    dataKey,
    serviceSecret,
    approverSecret,
    auditKey,
    sessionSecret,
  ];
  if (new Set(keys.map((k) => k.toString("base64"))).size !== keys.length)
    throw new Error(
      "CONSENT_DATA_KEY, CONSENT_SERVICE_SECRET, the approver secret, the audit key and the session key must be five different keys",
    );
  // Better Auth turns telemetry on from this variable even when its options say off.
  if (/^(1|true|yes|on)$/i.test(env.BETTER_AUTH_TELEMETRY?.trim() ?? ""))
    throw new Error(
      "BETTER_AUTH_TELEMETRY is set: Consent Layer runs with telemetry off; unset it",
    );
  const { webOrigins, rpId } = parseWebOrigins(env.CONSENT_WEB_ORIGINS);
  if (warning) warnings.push(warning);
  if (result.data.CONSENT_BROWSER_APPROVALS === "on")
    warnings.push(BROWSER_APPROVALS_ON);
  if (!migrationDatabaseUrl)
    warnings.push(
      "MIGRATION_DATABASE_URL is not set (no migration database URL file): the API runs as the tables' owner, which can disable the audit log's append-only trigger. Use two roles outside development (docs/api.md).",
    );
  const { API_PORT, API_HOST, ASK_EXPIRY_SEC } = result.data;
  return {
    databaseUrl,
    redisUrl: redis,
    port: API_PORT,
    host: API_HOST,
    dataKey,
    serviceSecret,
    approverSecret,
    auditKey,
    auditAnchorFile: auditAnchorFile(env),
    sessionSecret,
    webOrigins,
    rpId,
    browserApprovals: result.data.CONSENT_BROWSER_APPROVALS === "on",
    ...(migrationDatabaseUrl ? { migrationDatabaseUrl } : {}),
    askExpiryMs: ASK_EXPIRY_SEC * 1000,
    leaseMs: result.data.EXECUTION_LEASE_SEC * 1000,
    rates: {
      confirmedPerMin: result.data.PROPOSALS_PER_MIN,
      unconfirmedPerMin: result.data.UNCONFIRMED_PROPOSALS_PER_MIN,
      unconfirmedGlobalPerMin: result.data.UNCONFIRMED_PROPOSALS_GLOBAL_PER_MIN,
    },
    warnings,
  };
}
