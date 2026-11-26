import {
  approverSecretFile,
  loadServiceSecret,
  parseKey,
  readKeyFile,
} from "@consent-layer/core";
import { z } from "zod";

const Url = (protocols: RegExp) => z.url({ protocol: protocols });
const Seconds = (min: number, max: number, fallback: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const EnvSchema = z.object({
  DATABASE_URL: Url(/^postgres(ql)?$/),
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
});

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
  const keys = [dataKey, serviceSecret, approverSecret];
  if (new Set(keys.map((k) => k.toString("base64"))).size !== keys.length)
    throw new Error(
      "CONSENT_DATA_KEY, CONSENT_SERVICE_SECRET and the approver secret must be three different keys",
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
    askExpiryMs: ASK_EXPIRY_SEC * 1000,
    leaseMs: result.data.EXECUTION_LEASE_SEC * 1000,
    rates: {
      confirmedPerMin: result.data.PROPOSALS_PER_MIN,
      unconfirmedPerMin: result.data.UNCONFIRMED_PROPOSALS_PER_MIN,
      unconfirmedGlobalPerMin: result.data.UNCONFIRMED_PROPOSALS_GLOBAL_PER_MIN,
    },
    warnings: warning ? [warning] : [],
  };
}
