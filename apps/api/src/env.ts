import {
  approverSecretFile,
  auditAnchorFile,
  auditKeyFile,
  loadServiceSecret,
  parseKey,
  readKeyFile,
  sessionSecretFile,
} from "@consent-layer/core";
import { isIP } from "node:net";
import { z } from "zod";

const Url = (protocols: RegExp) => z.url({ protocol: protocols });
const Seconds = (min: number, max: number, fallback: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

/** Logged at startup when browser approvals are on (also recorded in the audit log). */
export const BROWSER_APPROVALS_ON =
  "!!! SECURITY: CONSENT_BROWSER_APPROVALS=on. A browser session can approve actions, turn the kill switch off and confirm rules with a passkey tap. An agent that controls that browser (CDP, Playwright, an extension) can redirect your tap to a different action, or may have enrolled a passkey of its own (docs/THREAT_MODEL.md). Turn it on only if no agent can drive the browser profile you approve in. !!!";

const EnvSchema = z.object({
  /** The runtime role: may INSERT/SELECT audit events, not change or delete them. */
  DATABASE_URL: Url(/^postgres(ql)?$/),
  /** The migration role (owns the tables, runs DDL). Unset: DATABASE_URL does both (dev only). */
  MIGRATION_DATABASE_URL: Url(/^postgres(ql)?$/).optional(),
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
  databaseUrl: string;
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

/** Validates the API's environment. Throws a readable error (never echoing a value) if invalid. */
export function loadEnv(env: NodeJS.ProcessEnv = process.env): ApiEnv {
  const result = EnvSchema.safeParse(env);
  if (!result.success)
    throw new Error(`Invalid environment:\n${z.prettifyError(result.error)}`);
  const dataKey = parseKey("CONSENT_DATA_KEY", env.CONSENT_DATA_KEY);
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
  const warnings = warning ? [warning] : [];
  if (result.data.CONSENT_BROWSER_APPROVALS === "on")
    warnings.push(BROWSER_APPROVALS_ON);
  if (!result.data.MIGRATION_DATABASE_URL)
    warnings.push(
      "MIGRATION_DATABASE_URL is not set: the API runs as the tables' owner, which can disable the audit log's append-only trigger. Use two roles outside development (docs/api.md).",
    );
  const { DATABASE_URL, REDIS_URL, API_PORT, API_HOST, ASK_EXPIRY_SEC } =
    result.data;
  return {
    databaseUrl: DATABASE_URL,
    redisUrl: REDIS_URL,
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
    ...(result.data.MIGRATION_DATABASE_URL
      ? { migrationDatabaseUrl: result.data.MIGRATION_DATABASE_URL }
      : {}),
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
