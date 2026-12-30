import {
  CREDENTIAL_FILES,
  type CredentialKind,
  DEV_SECRETS_FLAG,
  approverPublicKey,
  approverPublicKeyFile,
  approverSecretFile,
  auditAnchorFile,
  auditKeyFile,
  credentialFile,
  fileId,
  forwarderSecretFile,
  inContainer,
  loadServiceSecret,
  parseKey,
  parseWebOrigins,
  readKeyFile,
  readSecretFile,
  sessionSecretFile,
  shownPath,
  vapidKeyFile,
  consentCommand,
  keyDirectory,
} from "@consent-layer/core";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type ChatConfig, loadChat } from "./chat-config.js";
import { type SsoConfig, loadSso } from "./sso-config.js";
import { parseVapidKey } from "./web-push.js";

const Url = (protocols: RegExp) => z.url({ protocol: protocols });
const Seconds = (min: number, max: number, fallback: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

/**
 * Logged at startup when the old setting is still there. It is ignored, never refused, so an old
 * `.env` still starts: nothing can turn browser approvals on.
 */
export const BROWSER_APPROVALS_REMOVED =
  "CONSENT_BROWSER_APPROVALS was removed: approve in your terminal or on a paired phone (docs/phone.md).";

const EnvSchema = z.object({
  /** Where Redis is, without its password (that is in its own file). */
  REDIS_URL: Url(/^rediss?$/),
  API_PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
  /** Loopback by default (loadEnv): approval endpoints must not be reachable from the network. */
  API_HOST: z.string().min(1).optional(),
  /** Agreed default: an unanswered ASK expires after an hour. */
  ASK_EXPIRY_SEC: Seconds(60, 7 * 86_400, 3600),
  /** How long a gateway has to run an action and report back before it is marked failed. */
  EXECUTION_LEASE_SEC: Seconds(10, 86_400, 600),
  /** Proposals per minute: per confirmed gateway, per unconfirmed gateway, all unconfirmed. */
  PROPOSALS_PER_MIN: Seconds(1, 100_000, 600),
  UNCONFIRMED_PROPOSALS_PER_MIN: Seconds(1, 100_000, 20),
  UNCONFIRMED_PROPOSALS_GLOBAL_PER_MIN: Seconds(1, 100_000, 60),
});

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
  /**
   * Checks approver-scope tokens (Ed25519), from approver.pub. The API never reads approver.key:
   * only the user's terminal commands can sign one.
   */
  approverPublicKey: Buffer;
  /** Signs audit checkpoints (HMAC of the chain head). Read from a 0600 file, never stored in the DB. */
  auditKey: Buffer;
  /** Every checkpoint is also appended here (chmod 600, outside the DB). */
  auditAnchorFile: string;
  /** Where apps/trust-ml listens, if you started it. */
  trustModelSocket: string;
  /** Signs the approvals app's session cookies (Better Auth's secret). Read from a 0600 file. */
  sessionSecret: Buffer;
  /** The approvals app signs what it forwards with it (x-consent-forwarder). Read from a 0600 file. */
  forwarderSecret: Buffer;
  /** Signs the push notifications to the phone (VAPID, a P-256 private key). Read from a 0600 file. */
  vapidKey: Buffer;
  /** Your chat bots (chat.json). Undefined: you have none. */
  chat?: ChatConfig;
  /** The login of your organisation (sso.json). Undefined: you have none. */
  sso?: SsoConfig;
  /** Where the approvals app is served; drives CSRF and Host checks and the passkey RP ID. */
  webOrigins: string[];
  /** The passkey relying party: the web origins' shared hostname. */
  rpId: string;
  migrationDatabaseUrl?: string;
  /** Runs in our container (CONSENT_CONTAINER): the migration step migrates, never the API. */
  container?: true;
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
        `${envName} is set in the environment, where an agent may read it. Put it in a chmod 600 file (${variable}, default ${shownPath(file, env)}), or set ${DEV_SECRETS_FLAG}=1 for development only.`,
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

/** Postgres on the containers' own network. */
const CONTAINER_POSTGRES = "consent-layer-postgres:5432";

/**
 * Setup writes the host's address of Postgres into both URL files. In a container the same file is
 * used, with only host and port replaced, and only in memory. The rest of the text stays as it is
 * written, because pg accepts passwords that a URL parser would change. Another server or a socket
 * is refused, also as an option (`?host=`), which pg prefers over the address.
 */
function containerPostgresUrl(name: string, value: string): string {
  const local =
    /^(postgres(?:ql)?:\/\/(?:[^/?#]*@)?)(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?=[/?#]|$)/i;
  const { searchParams } = new URL(value);
  if (
    !local.test(value) ||
    searchParams.has("host") ||
    searchParams.has("port")
  )
    throw new Error(
      `${name} must name this machine (127.0.0.1, localhost or [::1]): in containers, Consent Layer uses its own Postgres only`,
    );
  return value.replace(local, (_, start: string) => start + CONTAINER_POSTGRES);
}

export interface MigrationEnv {
  /** Names the runtime role, and its password if the role has to be created. */
  databaseUrl: string;
  migrationDatabaseUrl: string;
  warnings: string[];
}

/**
 * What the migration step reads: the two database URLs and no other secret. Container mode only,
 * which keeps it from running on the host by mistake. That is not a security boundary: the step
 * creates the role `database.url` names, and a program running as you can set CONSENT_CONTAINER and
 * point the fixed hostname at a published Postgres (/etc/hosts in `unshare -rm`). Rule 1c denies
 * tool calls that name the step.
 */
export function loadMigrationEnv(
  env: NodeJS.ProcessEnv = process.env,
): MigrationEnv {
  if (!inContainer(env))
    throw new Error(
      "The migration step runs in its container only. Outside it, the API migrates the database when it starts.",
    );
  const warnings: string[] = [];
  const read = (kind: CredentialKind, name: string) =>
    containerPostgresUrl(
      name,
      postgresUrl(name, credential(env, kind, name, warnings)!),
    );
  return {
    databaseUrl: read("database_url", "DATABASE_URL"),
    migrationDatabaseUrl: read(
      "migration_database_url",
      "MIGRATION_DATABASE_URL",
    ),
    warnings,
  };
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
        `REDIS_URL has credentials in it, where an agent may read them. Put the password in a chmod 600 file (${variable}, default ${shownPath(file, env)}) and leave it out of REDIS_URL, or set ${DEV_SECRETS_FLAG}=1 for development only.`,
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
  const container = inContainer(env);
  if (
    container &&
    (env.MIGRATION_DATABASE_URL !== undefined ||
      existsSync(credentialFile("migration_database_url", env)))
  )
    throw new Error(
      "The API container must not get the database owner's URL (migration-database.url): the owner can switch off the audit log's protection. Only the migration step gets it.",
    );
  const warnings: string[] = [];
  const written = postgresUrl(
    "DATABASE_URL",
    credential(env, "database_url", "DATABASE_URL", warnings)!,
  );
  const databaseUrl = container
    ? containerPostgresUrl("DATABASE_URL", written)
    : written;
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
  // New in v0.2.0, like forwarder.key in P2.1b.
  const approverFile = approverPublicKeyFile(env);
  if (!existsSync(approverFile))
    throw new Error(`approver.pub is missing. Run ${consentCommand("setup")}.`);
  const secretFile = approverSecretFile(env);
  const id = fileId(approverFile);
  // Before either is opened: a link would hand the API the private key.
  if (id !== undefined && id === fileId(secretFile))
    throw new Error(
      `approver.pub (${shownPath(approverFile, env)}) is the same file as approver.key (${shownPath(secretFile, env)}). Keep approver.key, give approver.pub its own path or remove that link, then run ${consentCommand("setup")}.`,
    );
  let approverText: string;
  try {
    approverText = readSecretFile("approver.pub", approverFile);
  } catch (err) {
    throw new Error(
      `${(err as Error).message} (or replace it: ${consentCommand("setup --rotate approver.pub")})`,
      { cause: err },
    );
  }
  let approverPublic: Buffer;
  try {
    approverPublic = parseKey("approver.pub", approverText);
  } catch {
    throw new Error(
      `approver.pub is not a valid key. Run ${consentCommand("setup --rotate approver.pub")}.`,
    );
  }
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
  if (env.CONSENT_FORWARDER_SECRET !== undefined)
    throw new Error(
      "CONSENT_FORWARDER_SECRET must not be set in the environment; put it in a chmod 600 file outside the workspace (CONSENT_FORWARDER_SECRET_FILE)",
    );
  // New in P2.1b: an install from before it has no such file yet, so say how to make one.
  const forwarderFile = forwarderSecretFile(env);
  if (!existsSync(forwarderFile))
    throw new Error(
      `forwarder.key is missing. Run ${consentCommand("setup")}.`,
    );
  const forwarderSecret = readKeyFile(
    "CONSENT_FORWARDER_SECRET_FILE",
    forwarderFile,
  );
  if (env.CONSENT_VAPID_KEY !== undefined)
    throw new Error(
      "CONSENT_VAPID_KEY must not be set in the environment; put it in a chmod 600 file outside the workspace (CONSENT_VAPID_KEY_FILE)",
    );
  // New in P2.1b2b, like forwarder.key in P2.1b.
  const vapidFile = vapidKeyFile(env);
  if (!existsSync(vapidFile))
    throw new Error(`vapid.key is missing. Run ${consentCommand("setup")}.`);
  const vapidKey = parseVapidKey(
    readSecretFile("CONSENT_VAPID_KEY_FILE", vapidFile),
  );
  const own = [
    dataKey,
    serviceSecret,
    auditKey,
    sessionSecret,
    forwarderSecret,
    vapidKey,
  ];
  // approver.key is not here to compare: a copy of it under another name has its public key.
  const keys = [...own, approverPublic, ...own.map(approverPublicKey)];
  if (new Set(keys.map((k) => k.toString("base64"))).size !== keys.length)
    throw new Error(
      "CONSENT_DATA_KEY, CONSENT_SERVICE_SECRET, the approver key, the audit key, the session key, the forwarder key and the VAPID key must be seven different keys",
    );
  // Better Auth turns telemetry on from this variable even when its options say off.
  if (/^(1|true|yes|on)$/i.test(env.BETTER_AUTH_TELEMETRY?.trim() ?? ""))
    throw new Error(
      "BETTER_AUTH_TELEMETRY is set: Consent Layer runs with telemetry off; unset it",
    );
  const { webOrigins, rpId } = parseWebOrigins(env.CONSENT_WEB_ORIGINS);
  const chat = loadChat(env);
  const sso = loadSso(env);
  if (warning) warnings.push(warning);
  if (env.CONSENT_BROWSER_APPROVALS !== undefined)
    warnings.push(BROWSER_APPROVALS_REMOVED);
  if (!migrationDatabaseUrl && !container)
    warnings.push(
      "MIGRATION_DATABASE_URL is not set (no migration database URL file): the API runs as the tables' owner, which can disable the audit log's append-only trigger. Use two roles outside development (docs/api.md).",
    );
  const { API_PORT, API_HOST, ASK_EXPIRY_SEC } = result.data;
  return {
    databaseUrl,
    redisUrl: redis,
    port: API_PORT,
    // In our container only its published port is reachable, and that is bound to 127.0.0.1.
    host: API_HOST ?? (container ? "0.0.0.0" : "127.0.0.1"),
    dataKey,
    serviceSecret,
    approverPublicKey: approverPublic,
    auditKey,
    auditAnchorFile: auditAnchorFile(env),
    trustModelSocket: join(keyDirectory(env), "trust-model.sock"),
    sessionSecret,
    forwarderSecret,
    vapidKey,
    ...(chat ? { chat } : {}),
    ...(sso ? { sso } : {}),
    webOrigins,
    rpId,
    ...(migrationDatabaseUrl ? { migrationDatabaseUrl } : {}),
    ...(container ? { container } : {}),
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
