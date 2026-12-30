import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import {
  ACTION_STATUSES,
  DECISION_KINDS,
  type PolicySet,
  type TrustSubject,
} from "@consent-layer/core";
import { DrizzleQueryError, max, sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { type NodePgDatabase, drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import {
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import pg from "pg";
import { SASLPREP_ONLY, scramVerifier } from "./scram.js";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });
const instant = () => timestamp({ withTimezone: true, mode: "date" });

export const actionStatus = pgEnum("action_status", ACTION_STATUSES);
export const decisionKind = pgEnum("decision_kind", DECISION_KINDS);

/** One row per tools/call. Params are only stored encrypted, and only while the action is held. */
export const actions = pgTable(
  "actions",
  {
    /** ULID from the gateway; also the idempotency key handed to the executor. */
    id: text().primaryKey(),
    /**
     * The order in which the API stored them. The time in `id` is the gateway's: its clock can be
     * wrong, and what ran offline comes later.
     */
    seq: bigint({ mode: "number" }).generatedByDefaultAsIdentity().notNull(),
    agent: text().notNull(),
    server: text().notNull(),
    tool: text().notNull(),
    action: text().notNull(),
    risk: smallint().notNull(),
    provenance: text().notNull(),
    provenanceDetail: text(),
    decision: decisionKind().notNull(),
    ruleId: text().notNull(),
    reason: text().notNull(),
    status: actionStatus().notNull(),
    statusReason: text(),
    /** Redacted (core redactParams): safe to show and log. */
    paramsPreview: jsonb().$type<Record<string, unknown>>().notNull(),
    /** One line of counts and flags (core summarize), null if there is nothing to count. */
    summary: text(),
    /** Keyed hashes of who gets it, to know later who is new. Null: none, or too many. */
    recipients: text().array(),
    /** Only the params sum limits read (amounts), so spend limits work across restarts. */
    limitParams: jsonb().$type<Record<string, unknown>>().notNull(),
    paramsCiphertext: bytea(),
    paramsNonce: bytea(),
    keyVersion: smallint(),
    /** Keyed hash of server + tool + params, set while held, so a retry finds the held action. */
    dedupeKey: text(),
    /** The gateway that proposed it: only that gateway is handed it to run. */
    proposedBy: text(),
    /** The gateway that claimed (or is running) the action. */
    gatewayId: text(),
    error: text(),
    createdAt: instant().notNull(),
    updatedAt: instant().notNull(),
    /** staged: when the undo window ends. */
    executeAt: instant(),
    /** pending_approval: when an unanswered ASK expires. */
    expiresAt: instant(),
    /** executing: when an unreported execution is marked failed. */
    leaseExpiresAt: instant(),
    approvedAt: instant(),
    finishedAt: instant(),
    /** The action that this one reverses. */
    reverts: text(),
    /** trustKey() of its kind (core), if you could stop being asked about it. */
    trustKey: text(),
    /** trustKey() of the same call to anybody in your own domains, if everybody is in one. */
    trustWideKey: text(),
    /** The tool's definition as the agent saw it. Not sent by v0.2 or by the hook. */
    toolHash: text(),
    /** How many different people must approve it (an `ask` policy). */
    people: smallint().notNull().default(1),
  },
  (t) => [
    index("actions_status_idx").on(t.status),
    index("actions_created_at_idx").on(t.createdAt),
    uniqueIndex("actions_seq_idx").on(t.seq),
    index("actions_agent_idx").on(t.agent, t.seq),
    index("actions_held_dedupe_idx")
      .on(t.dedupeKey)
      .where(sql`${t.status} in ('staged', 'pending_approval')`),
    index("actions_trust_idx")
      .on(t.trustKey)
      .where(sql`${t.ruleId} = 'trust' and ${t.finishedAt} is null`),
    index("actions_trust_wide_idx")
      .on(t.trustWideKey, t.approvedAt)
      .where(sql`${t.trustWideKey} is not null`),
    // What you decided, for the trust model.
    index("actions_asked_idx")
      .on(t.seq)
      .where(sql`${t.ruleId} = 'risk_tier' and ${t.decision} = 'ASK'`),
    index("actions_recipients_idx")
      .using("gin", t.recipients)
      .where(sql`${t.status} = 'done'`),
  ],
);

/** Single row (id 1): the API's kill switch. Row-locked to serialise it against every transition. */
export const settings = pgTable("settings", {
  id: smallint().primaryKey(),
  killSwitch: boolean().notNull().default(false),
  updatedAt: instant().notNull().defaultNow(),
});

export const revisionStatus = pgEnum("revision_status", [
  "pending",
  "confirmed",
  "superseded",
]);

/**
 * Versions of the user's policies and limits (P1.4b). Gateways upload pending ones from their
 * config file; only the approver confirms. In force: the latest confirmed, tightened by the latest
 * pending (core effectivePolicySet).
 */
export const policyRevisions = pgTable(
  "policy_revisions",
  {
    id: text().primaryKey(),
    status: revisionStatus().notNull(),
    content: jsonb().$type<PolicySet>().notNull(),
    /** sha256 of the canonical content: what the approver confirms. */
    contentHash: text().notNull(),
    /** The gateway that uploaded it. */
    proposedBy: text().notNull(),
    createdAt: instant().notNull(),
    confirmedAt: instant(),
  },
  (t) => [index("policy_revisions_status_idx").on(t.status, t.createdAt)],
);

/**
 * Gateways seen by the API. Confirmed ones share the user's limits; any other id is counted on
 * its own and rate-limited, so forged ids cannot use up the user's limits.
 */
export const gateways = pgTable("gateways", {
  id: text().primaryKey(),
  confirmedAt: instant(),
  firstSeenAt: instant().notNull(),
  lastSeenAt: instant().notNull(),
});

/**
 * The tool definitions that you know, by their hash: from a server's first use, or confirmed. A
 * call with any other definition waits. JSON as text: a definition can hold a NUL, jsonb cannot.
 */
export const toolPins = pgTable(
  "tool_pins",
  {
    server: text().notNull(),
    tool: text().notNull(),
    hash: text().notNull(),
    definition: text().notNull(),
    createdAt: instant().notNull(),
  },
  (t) => [primaryKey({ columns: [t.server, t.tool, t.hash] })],
);

/** Every server that ever sent a list, also an empty one: only its first list is trusted. */
export const toolServers = pgTable("tool_servers", {
  server: text().primaryKey(),
  createdAt: instant().notNull(),
});

/** New and changed definitions that wait for you: one row for each gateway and server. */
export const toolReviews = pgTable(
  "tool_reviews",
  {
    id: text().primaryKey(),
    gateway: text().notNull(),
    server: text().notNull(),
    /** JSON of a ToolReviewContent's `tools`. */
    tools: text().notNull(),
    count: smallint().notNull(),
    contentHash: text().notNull(),
    createdAt: instant().notNull(),
  },
  (t) => [uniqueIndex("tool_reviews_gateway_idx").on(t.gateway, t.server)],
);

export const auditActor = pgEnum("audit_actor", ["agent", "user", "system"]);

/**
 * The audit log (P1.5): one global hash chain. `hash` = sha256(prev_hash + JCS of the event).
 * Append-only: triggers refuse UPDATE, DELETE and TRUNCATE, and the runtime role is only granted
 * INSERT and SELECT. Payloads are redacted summaries, never params or bodies.
 */
export const auditEvents = pgTable(
  "audit_events",
  {
    /** Position in the chain, 1, 2, 3, ...: a gap means deleted events. */
    seq: bigint({ mode: "number" }).primaryKey(),
    id: text().notNull().unique(),
    actionId: text(),
    eventType: text().notNull(),
    actor: auditActor().notNull(),
    /** The agent the event concerns, for filtering. */
    agent: text(),
    /** "live", or "offline_replay" for what a gateway recorded while the API was unreachable. */
    source: text().notNull(),
    payload: jsonb().$type<Record<string, unknown>>().notNull(),
    /** When it happened (for offline replays: the original time). */
    occurredAt: instant().notNull(),
    recordedAt: instant().notNull(),
    prevHash: text().notNull(),
    hash: text().notNull(),
  },
  (t) => [
    index("audit_events_action_idx").on(t.actionId),
    index("audit_events_agent_idx").on(t.agent, t.seq),
    index("audit_events_occurred_idx").on(t.occurredAt),
  ],
);

/**
 * What an event says about you or others, beside the chain: `payload.details_hash` is its salted
 * hash. The runtime role can delete it (an erasure, which the log records) but never change it.
 */
export const auditDetails = pgTable("audit_details", {
  seq: bigint({ mode: "number" }).primaryKey(),
  salt: text().notNull(),
  content: jsonb().$type<Record<string, unknown>>().notNull(),
});

/** Signed chain heads: HMAC(audit key, seq + head hash). The key is never in the database. */
export const auditCheckpoints = pgTable("audit_checkpoints", {
  seq: bigint({ mode: "number" }).primaryKey(),
  headHash: text().notNull(),
  mac: text().notNull(),
  createdAt: instant().notNull(),
});

// --- the approvals app's sign-in (P2.1): Better Auth's tables, plus enrolment codes and step-ups ---

/** The only user is the owner, created at startup; nobody can sign up. */
export const OWNER_ID = "owner";

/** One row, from `consent-layer team start` on. Without it there is only the owner. */
export const organisation = pgTable(
  "organisation",
  {
    id: smallint().primaryKey(),
    name: text().notNull(),
    createdAt: instant().notNull(),
  },
  (t) => [check("organisation_one_row", sql`${t.id} = 1`)],
);

export const authUser = pgTable("auth_user", {
  id: text().primaryKey(),
  name: text().notNull(),
  email: text().notNull().unique(),
  emailVerified: boolean().notNull().default(false),
  image: text(),
  createdAt: instant().notNull().defaultNow(),
  updatedAt: instant().notNull().defaultNow(),
});

const owner = () =>
  text()
    .notNull()
    .references(() => authUser.id, { onDelete: "cascade" });

export const memberRole = pgEnum("member_role", [
  "admin",
  "approver",
  "auditor",
]);

/** The other people. Nobody is deleted, because the audit log names them by their id. */
export const members = pgTable(
  "members",
  {
    id: owner().primaryKey(),
    name: text().notNull(),
    /** Lower case. */
    email: text().notNull(),
    role: memberRole().notNull(),
    /** Whose account at which provider it is, since the first sign-in with it (sso.ts). */
    ssoIssuer: text(),
    ssoSubject: text(),
    createdAt: instant().notNull(),
    removedAt: instant(),
  },
  (t) => [
    uniqueIndex("members_email_idx")
      .on(t.email)
      .where(sql`${t.removedAt} is null`),
    uniqueIndex("members_sso_idx")
      .on(t.ssoIssuer, t.ssoSubject)
      .where(sql`${t.removedAt} is null`),
  ],
);

/** Who said yes to an action, or to a change of the rules, that needs several people. */
export const approvals = pgTable(
  "approvals",
  {
    /** `approve`, `confirm_revision` or `reject_revision`. */
    op: text().notNull(),
    target: text().notNull(),
    userId: owner(),
    createdAt: instant().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.op, t.target, t.userId] }),
    index("approvals_user_idx").on(t.userId),
  ],
);

export const authSession = pgTable(
  "auth_session",
  {
    id: text().primaryKey(),
    expiresAt: instant().notNull(),
    token: text().notNull().unique(),
    createdAt: instant().notNull().defaultNow(),
    updatedAt: instant().notNull().defaultNow(),
    ipAddress: text(),
    userAgent: text(),
    userId: owner(),
  },
  (t) => [index("auth_session_user_idx").on(t.userId)],
);

/** Unused by passkeys; Better Auth's core schema requires it (the fallback's password, P2.1a2). */
export const authAccount = pgTable("auth_account", {
  id: text().primaryKey(),
  accountId: text().notNull(),
  providerId: text().notNull(),
  userId: owner(),
  accessToken: text(),
  refreshToken: text(),
  idToken: text(),
  accessTokenExpiresAt: instant(),
  refreshTokenExpiresAt: instant(),
  scope: text(),
  password: text(),
  createdAt: instant().notNull().defaultNow(),
  updatedAt: instant().notNull().defaultNow(),
});

/** Better Auth's short-lived values, e.g. a passkey ceremony's challenge. */
export const authVerification = pgTable(
  "auth_verification",
  {
    id: text().primaryKey(),
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: instant().notNull(),
    createdAt: instant().notNull().defaultNow(),
    updatedAt: instant().notNull().defaultNow(),
  },
  (t) => [index("auth_verification_identifier_idx").on(t.identifier)],
);

export const authPasskey = pgTable(
  "auth_passkey",
  {
    id: text().primaryKey(),
    name: text(),
    /** Base64 COSE public key. */
    publicKey: text().notNull(),
    userId: owner(),
    credentialID: text("credential_id").notNull().unique(),
    counter: integer().notNull(),
    deviceType: text().notNull(),
    backedUp: boolean().notNull(),
    transports: text(),
    createdAt: instant(),
    aaguid: text(),
    /**
     * Null until the approver key's holder activates it in the terminal (`pnpm consent:enroll`):
     * an inactive passkey cannot sign in or confirm anything, and is deleted after ten minutes.
     */
    activatedAt: instant(),
    /** `phone` once a paired phone's activation copied its device key here; else `desktop`. */
    channel: text().notNull().default("desktop"),
    /** A paired phone's ECDSA P-256 public key (SPKI, base64url): its step-ups and requests are signed with it. */
    devicePublicKey: text(),
    /** sha256 (hex) of that key's SPKI: what the phone's signed requests name. */
    deviceKeyFingerprint: text().unique(),
  },
  (t) => [
    index("auth_passkey_user_idx").on(t.userId),
    check(
      "auth_passkey_channel_check",
      sql`${t.channel} in ('desktop', 'phone')`,
    ),
  ],
);

/** At most one row: the password of `consent:enroll --password`, and its authenticator secret. */
export const authPassword = pgTable(
  "auth_password",
  {
    id: integer().primaryKey(),
    /** sha256 (hex). The password has 128 random bits. */
    passwordHash: text().notNull(),
    /** AES-256-GCM with the data key, like held params. */
    secretCiphertext: bytea().notNull(),
    secretNonce: bytea().notNull(),
    keyVersion: integer().notNull(),
    /** The time step of the newest code that was used: older ones never work again. */
    lastStep: bigint({ mode: "number" }).notNull(),
    wrongCodes: integer().notNull(),
    createdAt: instant().notNull(),
  },
  (t) => [check("auth_password_one_row", sql`${t.id} = 1`)],
);

/** How to reverse an action that is done: the call that the gateway made from its manifest. */
export const undoCalls = pgTable(
  "undo_calls",
  {
    /** The action to reverse. */
    actionId: text().primaryKey(),
    tool: text().notNull(),
    /** undoHash() of the manifest's `undo` that made it: another one now, and it does not count. */
    rule: text().notNull(),
    /** AES-256-GCM like held params. */
    paramsCiphertext: bytea().notNull(),
    paramsNonce: bytea().notNull(),
    keyVersion: smallint().notNull(),
    createdAt: instant().notNull(),
    /** When you asked for the revert, until a gateway proposed it. */
    askedAt: instant(),
    /** You asked with the approver key or a device proof, not only in a signed-in browser. */
    askedByYou: boolean(),
    /** When the gateway got it: each request goes out once. */
    takenAt: instant(),
    /** The newest action that reverses it. */
    revertId: text(),
  },
  (t) => [index("undo_calls_created_at_idx").on(t.createdAt)],
);

/** Kinds of calls that you approve again and again (core TrustSubject): one row for each. */
export const trust = pgTable(
  "trust",
  {
    id: text().primaryKey(),
    /** trustKey(): what the actions of this kind have. */
    key: text().notNull(),
    /** With the targets in clear, as in the previews. */
    subject: jsonb().$type<TrustSubject>().notNull(),
    /** When you approved one, in ms. Only the last TRUST_WINDOW_DAYS count. */
    approvals: jsonb().$type<number[]>().notNull(),
    approvedAt: instant().notNull(),
    /** Until then you can confirm it. Null: too few approvals. */
    offerUntil: instant(),
    /** You confirmed that these calls wait for the undo window and not for you. */
    confirmedAt: instant(),
  },
  (t) => [uniqueIndex("trust_key_idx").on(t.key)],
);

/** How many proposals each gateway made in this minute, for all processes of the API. */
export const rateCounters = pgTable(
  "rate_counters",
  {
    key: text().notNull(),
    minute: bigint({ mode: "number" }).notNull(),
    count: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.key, t.minute] })],
);

/** Better Auth's rate-limit counters, in the database so a restart does not reset them. */
export const authRateLimit = pgTable("auth_rate_limit", {
  id: text().primaryKey(),
  key: text().notNull().unique(),
  count: integer().notNull(),
  lastRequest: bigint({ mode: "number" }).notNull(),
});

/**
 * One-time enrolment codes, issued only to the approver key's holder. The enrolment page trades
 * the code for a short-lived handle (`redeemedAt`), and the handle is what the passkey ceremony
 * carries; adding the passkey uses the handle up (`consumedAt`) and records which passkey it
 * added (`credentialId`) and until when the terminal may activate it (`activateBy`). Only sha256
 * hashes of codes and handles are kept.
 */
export const enrollmentCodes = pgTable(
  "auth_enrollment_codes",
  {
    codeHash: text().primaryKey(),
    /** What `pnpm consent:enroll` asks about while it waits. */
    id: text().unique(),
    /** Whose passkey it adds. */
    userId: text()
      .notNull()
      .default(OWNER_ID)
      .references(() => authUser.id, { onDelete: "cascade" }),
    createdAt: instant().notNull(),
    expiresAt: instant().notNull(),
    redeemedAt: instant(),
    handleHash: text().unique(),
    handleExpiresAt: instant(),
    consumedAt: instant(),
    /** The passkey this enrolment added: one enrolment per credential id, ever. */
    credentialId: text().unique(),
    activateBy: instant(),
    /** `phone`: a `/pair` link, redeemed with a device key and activated with the code the phone shows. */
    channel: text().notNull().default("desktop"),
    /** The phone's device key, from the redeem until activation copies it to the passkey. */
    devicePublicKey: text(),
    /** sha256 of the code the phone shows (normalised); the token it is made from is never stored. */
    pairingCodeHash: text(),
    pairingExpiresAt: instant(),
    /** Wrong codes typed so far: the third cancels the pairing. */
    pairingAttempts: smallint().notNull().default(0),
  },
  (t) => [
    check(
      "auth_enrollment_codes_channel_check",
      sql`${t.channel} in ('desktop', 'phone')`,
    ),
  ],
);

/** Step-up challenges: each bound to one session, operation and target, used at most once. */
export const stepUps = pgTable("auth_step_ups", {
  id: text().primaryKey(),
  sessionId: text()
    .notNull()
    .references(() => authSession.id, { onDelete: "cascade" }),
  op: text().notNull(),
  target: text().notNull(),
  contentHash: text(),
  challenge: text().notNull(),
  createdAt: instant().notNull(),
  expiresAt: instant().notNull(),
  consumedAt: instant(),
});

/**
 * Phone request proofs already accepted, until their window ends: `sha256(fingerprint + "\n" +
 * signed message)`. Keyed on the message, not the signature (an ECDSA signature can be rewritten
 * into a second valid one). In Postgres, so a restart or a second API process remembers too.
 */
export const deviceRequestsSeen = pgTable("device_requests_seen", {
  hash: text().primaryKey(),
  expiresAt: instant().notNull(),
});

/** Only the signed id and expiry. Never store a bearer token. */
export const approverTokensSeen = pgTable("approver_tokens_seen", {
  id: text().primaryKey(),
  expiresAt: instant().notNull(),
});

/**
 * Where to send a paired phone its (empty) push notifications: the browser's push service URL,
 * never logged. Deleted with the passkey, and when the push service answers 404 or 410.
 */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    endpoint: text().primaryKey(),
    passkeyId: text()
      .notNull()
      .references(() => authPasskey.id, { onDelete: "cascade" }),
    // The database's clock: only the order counts (the newest five per passkey are kept).
    createdAt: instant().notNull().defaultNow(),
    /** The last push sent to it (the API's clock): at most one every 15 s. */
    lastSentAt: instant(),
    /** The waiting list changed inside that window. Send once when it ends. */
    pending: boolean().notNull().default(false),
  },
  (t) => [index("push_subscriptions_passkey_idx").on(t.passkeyId)],
);

/** What Better Auth's Drizzle adapter reads and writes, by its model names. */
export const authSchema = {
  user: authUser,
  session: authSession,
  account: authAccount,
  verification: authVerification,
  passkey: authPasskey,
  rateLimit: authRateLimit,
};

export const schema = {
  actions,
  settings,
  policyRevisions,
  gateways,
  auditEvents,
  auditCheckpoints,
  authUser,
  authSession,
  authAccount,
  authVerification,
  authPasskey,
  authRateLimit,
  enrollmentCodes,
  stepUps,
  deviceRequestsSeen,
  approverTokensSeen,
  pushSubscriptions,
};
export type Db = NodePgDatabase<typeof schema>;
export type ActionRow = typeof actions.$inferSelect;
export type UndoRow = typeof undoCalls.$inferSelect;

const MIGRATIONS = fileURLToPath(new URL("../drizzle", import.meta.url));

/** The role and password pg logs in with (its own reading of the URL). Connects to nothing. */
const loginOf = (url: string) => {
  const { user, password } = new pg.Client({ connectionString: url });
  return { role: user ?? "", password: password ?? "" };
};

/**
 * What the runtime role may do: read and write the lifecycle tables, but only INSERT and SELECT
 * the audit log. It owns nothing, so it cannot disable the append-only triggers either.
 */
async function grantRuntime(db: Db, role: string): Promise<void> {
  const r = sql.identifier(role);
  await db.execute(sql`grant usage on schema public to ${r}`);
  await db.execute(
    sql`grant select, insert, update on actions, settings, policy_revisions, gateways, organisation, members to ${r}`,
  );
  await db.execute(
    sql`grant select, insert, update, delete on auth_user, auth_session, auth_account, auth_verification, auth_passkey, auth_password, auth_rate_limit, auth_enrollment_codes, auth_step_ups to ${r}`,
  );
  await db.execute(
    sql`grant select, insert, delete on device_requests_seen, approver_tokens_seen, tool_reviews, audit_details, approvals to ${r}`,
  );
  // Nothing deletes these: without them, a server's next list would count as its first.
  await db.execute(
    sql`grant select, insert on tool_pins, tool_servers to ${r}`,
  );
  await db.execute(
    sql`grant select, insert, update, delete on push_subscriptions, rate_counters, undo_calls, trust to ${r}`,
  );
  await db.execute(
    sql`revoke update, delete, truncate on audit_events, audit_checkpoints from ${r}`,
  );
  await db.execute(
    sql`grant select, insert on audit_events, audit_checkpoints to ${r}`,
  );
  // So that the API can tell whether a migration is still to run (openRuntimeDb).
  await db.execute(sql`grant usage on schema drizzle to ${r}`);
  await db.execute(sql`grant select on drizzle.__drizzle_migrations to ${r}`);
}

/** Longer than statement_timeout: only a connection that is gone or hangs says nothing for so long. */
const SILENT_MS = 12_000;
type Connection = { stream: Socket };

const connect = (connectionString: string, max: number, limits = false) => {
  const pool = new pg.Pool({
    connectionString,
    max,
    // A Postgres that hangs: the request fails, so the gateway fails closed. A session that never
    // ends its transaction would keep the locks that every decision needs.
    connectionTimeoutMillis: 5000,
    ...(limits
      ? {
          statement_timeout: 10_000,
          idle_in_transaction_session_timeout: 30_000,
        }
      : {}),
  });
  pool.on("connect", (client) => {
    // pg's own query_timeout gives a connection back with its transaction still open, and the
    // `commit` of the next request then commits it. So a silent connection is closed, never reused.
    const { stream } = (client as unknown as { connection: Connection })
      .connection;
    if (limits) stream.setTimeout(SILENT_MS, () => stream.destroy());
    // Drizzle does not give a client back if its `begin` fails: the pool would have one less.
    client.on("error", () =>
      setImmediate(() => {
        try {
          client.release(true);
        } catch {
          // Drizzle did.
        }
      }),
    );
  });
  // An idle client losing its connection must not crash the process.
  pool.on("error", () => undefined);
  return {
    db: drizzle(pool, { schema, casing: "snake_case" }),
    close: () => pool.end(),
  };
};

/**
 * How many of our migrations this database still needs. Refuses a database that has one we do not
 * know: this version could misread what a newer one stored.
 */
async function pendingMigrations(db: Db, folder: string): Promise<number> {
  const ours = readMigrationFiles({ migrationsFolder: folder }).map(
    (m) => m.folderMillis,
  );
  let last = 0;
  try {
    const { rows } = await db.execute<{ last: string | null }>(
      sql`select max(created_at) as last from drizzle.__drizzle_migrations`,
    );
    last = Number(rows[0]?.last ?? 0);
  } catch (err) {
    // No such table: nothing has run yet. Not allowed to read it: v0.1.0 migrated last, and the
    // migration step grants that. Both mean the step has to run.
    const code =
      err instanceof DrizzleQueryError && (err.cause as { code?: string }).code;
    if (code !== "42P01" && code !== "42501") throw err;
  }
  if (last > ours.at(-1)!)
    throw new Error(
      "A newer version of Consent Layer has migrated this database. Update Consent Layer, or restore the backup made before that update. Nothing was changed.",
    );
  return ours.filter((at) => at > last).length;
}

/** Applies what is pending, in one transaction (Drizzle's), and adds the rows the API relies on. */
async function applyMigrations(db: Db, folder: string): Promise<void> {
  await migrate(db, { migrationsFolder: folder });
  await db.insert(settings).values({ id: 1 }).onConflictDoNothing();
  await db
    .insert(authUser)
    .values({
      id: OWNER_ID,
      name: "Owner",
      email: "owner@consent-layer.invalid",
      emailVerified: true,
    })
    .onConflictDoNothing();
}

/** Creates the runtime role if it is missing. One that exists is left as it is. */
async function ensureRole(
  db: Db,
  { role, password }: { role: string; password: string },
): Promise<void> {
  const { rows } = await db.execute(
    sql`select 1 from pg_roles where rolname = ${role}`,
  );
  if (rows.length) return;
  if (!password)
    throw new Error(
      "The runtime role in database.url does not exist, and there is no password in that URL to create it with.",
    );
  if (SASLPREP_ONLY.test(password))
    throw new Error(
      "The password in database.url has an invisible character or an unusual space, which Postgres does not keep as written: the role could not log in with it. Put another password in database.url and postgres-app.password.",
    );
  // CREATE ROLE takes no bind parameters. The verifier (base64, `$`, `:`, `-`) needs no escaping.
  await db.execute(
    sql`create role ${sql.identifier(role)} login password ${sql.raw(`'${scramVerifier(password)}'`)}`,
  );
}

/** Held for a whole migration step, by its one connection. */
export const MIGRATION_LOCK = 0x434c0005;

/**
 * The migration step (consent-migrate.ts), the only thing that gets the owner's URL when Consent
 * Layer runs in containers: creates the runtime role `url` names, migrates, and grants that role
 * what it needs. Returns how many migrations it applied. Safe to run again.
 *
 * Accepted: only the migrations are one transaction. If the step dies after them, the role can
 * lack a grant on a new table, and openRuntimeDb cannot tell. `up` always runs the step again, to
 * the end, before it starts the API.
 */
export async function migrateDb(
  url: string,
  migrationUrl: string,
  folder = MIGRATIONS,
): Promise<number> {
  const runtime = loginOf(url);
  if (runtime.role === loginOf(migrationUrl).role)
    throw new Error(
      "database.url and migration-database.url name the same role. The API's role must not own the tables: it could switch off the audit log's protection.",
    );
  // One connection for everything: if it is lost, so are the lock and whatever was going on.
  const client = new pg.Client({ connectionString: migrationUrl });
  client.on("error", () => undefined);
  await client.connect();
  try {
    const db = drizzle(client, { schema, casing: "snake_case" });
    const { rows } = await db.execute<{ locked: boolean }>(
      sql`select pg_try_advisory_lock(${MIGRATION_LOCK}) as locked`,
    );
    if (!rows[0]?.locked)
      throw new Error(
        "Another migration is running on this database. Nothing was changed. Wait for it to end, then run this again.",
      );
    const pending = await pendingMigrations(db, folder);
    await ensureRole(db, runtime);
    await applyMigrations(db, folder);
    await grantRuntime(db, runtime.role);
    return pending;
  } finally {
    await client.end();
  }
}

/**
 * Asks what the migration step would do, and changes nothing. It logs in as both roles, so a
 * password that Postgres does not accept shows here. `pending` is what the runtime role sees: all of
 * them for a database that v0.1.0 migrated, because only the step lets that role look.
 * `checkpoint` is the newest one's seq, or 0: the audit checkpoint log must have it too.
 */
export async function checkDb(
  url: string,
  migrationUrl: string,
  folder = MIGRATIONS,
): Promise<{ pending: number; empty: boolean; checkpoint: number }> {
  const { role } = loginOf(url);
  const owner = connect(migrationUrl, 1);
  try {
    let pending = await pendingMigrations(owner.db, folder);
    const { rows } = await owner.db.execute<{
      role: boolean;
      empty: boolean;
      log: boolean;
    }>(
      sql`select exists (select 1 from pg_roles where rolname = ${role}) as role,
        not exists (select 1 from pg_tables
          where schemaname not in ('pg_catalog', 'information_schema')) as empty,
        to_regclass('public.audit_checkpoints') is not null as log`,
    );
    const { role: exists, empty, log } = rows[0]!;
    const newest = log
      ? await owner.db
          .select({ seq: max(auditCheckpoints.seq) })
          .from(auditCheckpoints)
      : [];
    const checkpoint = newest[0]?.seq ?? 0;
    if (exists) {
      const runtime = connect(url, 1);
      try {
        pending = await pendingMigrations(runtime.db, folder);
      } finally {
        await runtime.close();
      }
    }
    return { pending, empty, checkpoint };
  } finally {
    await owner.close();
  }
}

/**
 * The API's connection when it runs in a container: never migrates, and refuses any role but the
 * plain runtime one, and a database that is not at exactly this version.
 */
export async function openRuntimeDb(
  url: string,
): Promise<{ db: Db; close: () => Promise<void> }> {
  const { db, close } = connect(url, 20, true);
  try {
    // session_user is who logged in. current_user can be another role (the URL's or PGOPTIONS'
    // `-c role=`, ALTER ROLE or ALTER DATABASE ... SET role) and is undone by RESET ROLE.
    // "member" also covers a role that only has to SET ROLE, through others too, and a superuser
    // is a member of every role. The two pg_ roles reach the server's own account (COPY ... PROGRAM,
    // or a file it runs or trusts), which is a superuser. A schema's owner can drop its tables.
    const { rows } = await db.execute<{ plain: boolean }>(
      sql`select current_user = session_user
        and not exists (
          select 1 from pg_roles
          where (rolsuper
              or rolname in ('pg_execute_server_program', 'pg_write_server_files'))
            and pg_has_role(session_user, oid, 'member'))
        and not exists (
          select 1 from pg_namespace
          where nspname in ('public', 'drizzle')
            and pg_has_role(session_user, nspowner, 'member'))
        and not exists (
          select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname in ('public', 'drizzle') and c.relkind in ('r', 'p')
            and pg_has_role(session_user, c.relowner, 'member')) as plain`,
    );
    if (rows[0]?.plain !== true)
      throw new Error(
        "The role in database.url must be the plain runtime role. This one is a superuser or can become one, can run programs or write files as the database server, owns the tables or a schema or can act as their owner, or acts as another role: it could switch off the audit log's protection (docs/api.md, Two database roles).",
      );
    if (await pendingMigrations(db, MIGRATIONS))
      throw new Error(
        "The database needs a migration. In a container the API never migrates: run the migration step first.",
      );
    return { db, close };
  } catch (err) {
    await close();
    throw err;
  }
}

/**
 * The API's connection outside a container. Applies migrations as the migration role (the owner),
 * grants the runtime role what it needs, and connects as the runtime role. Without a migration
 * URL, one role does both (dev only).
 */
export async function openDb(
  url: string,
  migrationUrl?: string,
): Promise<{ db: Db; close: () => Promise<void> }> {
  const owner = connect(migrationUrl ?? url, migrationUrl ? 2 : 20);
  try {
    await pendingMigrations(owner.db, MIGRATIONS);
    await applyMigrations(owner.db, MIGRATIONS);
    if (migrationUrl && loginOf(url).role !== loginOf(migrationUrl).role)
      await grantRuntime(owner.db, loginOf(url).role);
  } catch (err) {
    await owner.close();
    throw err;
  }
  if (!migrationUrl) return owner;
  await owner.close();
  return connect(url, 20, true);
}
