import { fileURLToPath } from "node:url";
import {
  ACTION_STATUSES,
  DECISION_KINDS,
  type PolicySet,
} from "@consent-layer/core";
import { sql } from "drizzle-orm";
import { type NodePgDatabase, drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import {
  bigint,
  boolean,
  customType,
  index,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import pg from "pg";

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
  },
  (t) => [
    index("actions_status_idx").on(t.status),
    index("actions_created_at_idx").on(t.createdAt),
    index("actions_held_dedupe_idx")
      .on(t.dedupeKey)
      .where(sql`${t.status} in ('staged', 'pending_approval')`),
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

/** Signed chain heads: HMAC(audit key, seq + head hash). The key is never in the database. */
export const auditCheckpoints = pgTable("audit_checkpoints", {
  seq: bigint({ mode: "number" }).primaryKey(),
  headHash: text().notNull(),
  mac: text().notNull(),
  createdAt: instant().notNull(),
});

export const schema = {
  actions,
  settings,
  policyRevisions,
  gateways,
  auditEvents,
  auditCheckpoints,
};
export type Db = NodePgDatabase<typeof schema>;
export type ActionRow = typeof actions.$inferSelect;

const MIGRATIONS = fileURLToPath(new URL("../drizzle", import.meta.url));

const roleOf = (url: string) => decodeURIComponent(new URL(url).username);

/**
 * What the runtime role may do: read and write the lifecycle tables, but only INSERT and SELECT
 * the audit log. It owns nothing, so it cannot disable the append-only triggers either.
 */
async function grantRuntime(db: Db, role: string): Promise<void> {
  const r = sql.identifier(role);
  await db.execute(sql`grant usage on schema public to ${r}`);
  await db.execute(
    sql`grant select, insert, update on actions, settings, policy_revisions, gateways to ${r}`,
  );
  await db.execute(
    sql`revoke update, delete, truncate on audit_events, audit_checkpoints from ${r}`,
  );
  await db.execute(
    sql`grant select, insert on audit_events, audit_checkpoints to ${r}`,
  );
}

/**
 * Applies migrations as the migration role (the owner), grants the runtime role what it needs,
 * and connects as the runtime role. Without a migration URL, one role does both (dev only).
 */
export async function openDb(
  url: string,
  migrationUrl?: string,
): Promise<{ db: Db; close: () => Promise<void> }> {
  const connect = (connectionString: string, max: number) => {
    const pool = new pg.Pool({ connectionString, max });
    // An idle client losing its connection must not crash the process.
    pool.on("error", () => undefined);
    return { pool, db: drizzle(pool, { schema, casing: "snake_case" }) };
  };
  const owner = connect(migrationUrl ?? url, migrationUrl ? 2 : 20);
  await migrate(owner.db, { migrationsFolder: MIGRATIONS });
  await owner.db.insert(settings).values({ id: 1 }).onConflictDoNothing();
  if (!migrationUrl) return { db: owner.db, close: () => owner.pool.end() };
  try {
    if (roleOf(url) !== roleOf(migrationUrl))
      await grantRuntime(owner.db, roleOf(url));
  } finally {
    await owner.pool.end();
  }
  const runtime = connect(url, 20);
  return { db: runtime.db, close: () => runtime.pool.end() };
}
