import {
  EMPTY_POLICY_SET,
  type EffectivePolicies,
  type PolicySet,
  type PolicySetDiff,
  type RevisionUpload,
  type RevisionView,
  diffPolicySets,
  effectivePolicySet,
  policySetHash,
} from "@consent-layer/core";
import { and, desc, eq, isNotNull, lt, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { ConflictError, NotFoundError } from "./errors.js";
import { type Db, gateways, policyRevisions } from "./db.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Reader = Db | Tx;
type RevisionRow = typeof policyRevisions.$inferSelect;

// Serialises revision changes (upload, confirm) so "latest pending" and "active" stay consistent.
const POLICY_LOCK = 0x434c0002;

const iso = (date: Date | null) => date?.toISOString() ?? null;

function viewOf(row: RevisionRow): RevisionView {
  return {
    id: row.id,
    status: row.status,
    content_hash: row.contentHash,
    proposed_by: row.proposedBy,
    created_at: row.createdAt.toISOString(),
    confirmed_at: iso(row.confirmedAt),
    ...row.content,
  };
}

/**
 * The user's policies and limits, versioned (P1.4b). Gateways upload; only the approver confirms.
 * Nothing a gateway-scope caller can do here loosens the rules: a pending revision only tightens.
 */
export class PoliciesService {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  private async latest(
    db: Reader,
    status: "pending" | "confirmed",
  ): Promise<RevisionRow | undefined> {
    const column =
      status === "confirmed"
        ? policyRevisions.confirmedAt
        : policyRevisions.createdAt;
    const [row] = await db
      .select()
      .from(policyRevisions)
      .where(eq(policyRevisions.status, status))
      .orderBy(desc(column), desc(policyRevisions.id))
      .limit(1);
    return row;
  }

  /** Records a gateway as seen; true if the approver has confirmed it. */
  async touchGateway(db: Reader, id: string): Promise<boolean> {
    const at = new Date(this.now());
    const [row] = await db
      .insert(gateways)
      .values({ id, firstSeenAt: at, lastSeenAt: at })
      .onConflictDoUpdate({ target: gateways.id, set: { lastSeenAt: at } })
      .returning({ confirmedAt: gateways.confirmedAt });
    return Boolean(row?.confirmedAt);
  }

  async isConfirmedGateway(id: string): Promise<boolean> {
    const [row] = await this.db
      .select({ confirmedAt: gateways.confirmedAt })
      .from(gateways)
      .where(eq(gateways.id, id));
    return Boolean(row?.confirmedAt);
  }

  /** SQL: the ids of confirmed gateways (for shared limit accounting). */
  readonly confirmedGatewayIds = sql`(select ${gateways.id} from ${gateways} where ${isNotNull(gateways.confirmedAt)})`;

  /** The rules in force: the latest confirmed revision, tightened by the latest pending one. */
  async effective(db: Reader = this.db): Promise<EffectivePolicies> {
    const confirmed = await this.latest(db, "confirmed");
    const pending = await this.latest(db, "pending");
    return {
      ...effectivePolicySet(confirmed?.content, pending?.content),
      confirmed_revision: confirmed?.id ?? null,
      pending_revision: pending?.id ?? null,
    };
  }

  /**
   * A gateway's config. The same content as the latest pending or the confirmed revision is not
   * stored again; going back to the confirmed content withdraws the pending one.
   */
  async upload(req: RevisionUpload): Promise<RevisionView> {
    const content: PolicySet = { policies: req.policies, limits: req.limits };
    const hash = policySetHash(content);
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${POLICY_LOCK})`);
      await this.touchGateway(tx, req.gateway_id);
      const confirmed = await this.latest(tx, "confirmed");
      const pending = await this.latest(tx, "pending");
      if (pending?.contentHash === hash) return viewOf(pending);
      if (confirmed?.contentHash === hash) {
        await this.supersedePending(tx);
        return viewOf(confirmed);
      }
      await this.supersedePending(tx);
      const [row] = await tx
        .insert(policyRevisions)
        .values({
          id: ulid(this.now()),
          status: "pending",
          content,
          contentHash: hash,
          proposedBy: req.gateway_id,
          createdAt: new Date(this.now()),
        })
        .returning();
      if (!row) throw new Error("insert returned no row");
      return viewOf(row);
    });
  }

  private async supersedePending(tx: Tx, before?: Date): Promise<void> {
    await tx
      .update(policyRevisions)
      .set({ status: "superseded" })
      .where(
        and(
          eq(policyRevisions.status, "pending"),
          before ? lt(policyRevisions.createdAt, before) : undefined,
        ),
      );
  }

  /**
   * Approver scope: makes a revision the confirmed one, if its content is exactly what was
   * reviewed (`contentHash`). Also confirms the gateway that uploaded it.
   */
  async confirm(id: string, contentHash: string): Promise<RevisionView> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${POLICY_LOCK})`);
      const [row] = await tx
        .select()
        .from(policyRevisions)
        .where(eq(policyRevisions.id, id))
        .for("update");
      if (!row) throw new NotFoundError(`No revision ${id}`);
      if (row.contentHash !== contentHash)
        throw new ConflictError(
          "Cannot confirm: content_hash does not match this revision (review it again)",
        );
      if (row.status === "confirmed") return viewOf(row);
      if (row.status === "superseded")
        throw new ConflictError(
          "Cannot confirm: a newer revision replaced this one",
        );
      const at = new Date(this.now());
      await tx
        .update(policyRevisions)
        .set({ status: "superseded" })
        .where(eq(policyRevisions.status, "confirmed"));
      await this.supersedePending(tx, row.createdAt);
      const [confirmed] = await tx
        .update(policyRevisions)
        .set({ status: "confirmed", confirmedAt: at })
        .where(eq(policyRevisions.id, id))
        .returning();
      await tx
        .update(gateways)
        .set({ confirmedAt: at })
        .where(eq(gateways.id, row.proposedBy));
      if (!confirmed) throw new Error("update returned no row");
      return viewOf(confirmed);
    });
  }

  /** A revision with what confirming it would change against the active one. */
  async get(id: string): Promise<RevisionView & { diff: PolicySetDiff }> {
    const [row] = await this.db
      .select()
      .from(policyRevisions)
      .where(eq(policyRevisions.id, id));
    if (!row) throw new NotFoundError(`No revision ${id}`);
    const active = await this.latest(this.db, "confirmed");
    return {
      ...viewOf(row),
      diff: diffPolicySets(active?.content ?? EMPTY_POLICY_SET, row.content),
    };
  }

  async list(): Promise<RevisionView[]> {
    const rows = await this.db
      .select()
      .from(policyRevisions)
      .orderBy(desc(policyRevisions.createdAt))
      .limit(50);
    return rows.map(viewOf);
  }

  async listGateways() {
    const rows = await this.db
      .select()
      .from(gateways)
      .orderBy(desc(gateways.lastSeenAt));
    return rows.map((g) => ({
      id: g.id,
      confirmed: Boolean(g.confirmedAt),
      confirmed_at: iso(g.confirmedAt),
      first_seen_at: g.firstSeenAt.toISOString(),
      last_seen_at: g.lastSeenAt.toISOString(),
    }));
  }

  /** Approver scope: this gateway shares the user's limits from now on. */
  async confirmGateway(id: string) {
    const [row] = await this.db
      .update(gateways)
      .set({ confirmedAt: new Date(this.now()) })
      .where(eq(gateways.id, id))
      .returning();
    if (!row) throw new NotFoundError(`No gateway ${id}`);
    return { id: row.id, confirmed: true };
  }
}

/**
 * Proposals per minute per gateway. Unconfirmed ids get a tight per-id budget and share a small
 * global one, so rotating ids buys nothing.
 * ponytail: fixed one-minute windows in memory, per API process; move to Redis for several APIs.
 */
export class ProposalRateLimiter {
  private window = 0;
  private readonly counts = new Map<string, number>();
  private unconfirmedTotal = 0;

  constructor(
    private readonly rates: {
      confirmedPerMin: number;
      unconfirmedPerMin: number;
      unconfirmedGlobalPerMin: number;
    },
    private readonly now: () => number = Date.now,
  ) {}

  /** Counts one proposal; false if over budget (then nothing is counted). */
  take(gatewayId: string, confirmed: boolean): boolean {
    const window = Math.floor(this.now() / 60_000);
    if (window !== this.window) {
      this.window = window;
      this.counts.clear();
      this.unconfirmedTotal = 0;
    }
    const used = this.counts.get(gatewayId) ?? 0;
    const cap = confirmed
      ? this.rates.confirmedPerMin
      : this.rates.unconfirmedPerMin;
    if (used >= cap) return false;
    if (
      !confirmed &&
      this.unconfirmedTotal >= this.rates.unconfirmedGlobalPerMin
    )
      return false;
    this.counts.set(gatewayId, used + 1);
    if (!confirmed) this.unconfirmedTotal += 1;
    return true;
  }
}
