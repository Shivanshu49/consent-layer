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

export const schema = { actions, settings, policyRevisions, gateways };
export type Db = NodePgDatabase<typeof schema>;
export type ActionRow = typeof actions.$inferSelect;

const MIGRATIONS = fileURLToPath(new URL("../drizzle", import.meta.url));

/** Connects, applies migrations and makes sure the settings row exists. */
export async function openDb(
  url: string,
): Promise<{ db: Db; close: () => Promise<void> }> {
  const pool = new pg.Pool({ connectionString: url, max: 20 });
  // An idle client losing its connection must not crash the process.
  pool.on("error", () => undefined);
  const db = drizzle(pool, { schema, casing: "snake_case" });
  await migrate(db, { migrationsFolder: MIGRATIONS });
  await db.insert(settings).values({ id: 1 }).onConflictDoNothing();
  return { db, close: () => pool.end() };
}
