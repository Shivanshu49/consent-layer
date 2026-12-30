import {
  type ApprovalsShown,
  EMPTY_POLICY_SET,
  type EffectivePolicies,
  type OwnManifests,
  type PolicySet,
  type PolicySetDiff,
  type RevisionUpload,
  type RevisionView,
  diffPolicySets,
  effectivePolicySet,
  gatewayHash,
  mostPeople,
  policySetHash,
  type ReviewedRules,
} from "@consent-layer/core";
import { and, desc, eq, isNotNull, lt, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AuditLog } from "./audit.js";
import { ConflictError, NotFoundError } from "./errors.js";
import { type Db, gateways, policyRevisions, rateCounters } from "./db.js";
import { requireTrustedDisplay } from "./enrollments.js";
import type { Via } from "./step-up.js";
import { agree, rulers } from "./team.service.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Reader = Db | Tx;
type RevisionRow = typeof policyRevisions.$inferSelect;
/** `approvals`: nothing changed yet, because more people must say yes. */
export type ChangedRevision = RevisionView & { approvals?: ApprovalsShown };

// Serialises revision changes (upload, confirm) so "latest pending" and "active" stay consistent.
const POLICY_LOCK = 0x434c0002;

const iso = (date: Date | null) => date?.toISOString() ?? null;

function gatewayView(g: typeof gateways.$inferSelect) {
  return {
    id: g.id,
    confirmed: Boolean(g.confirmedAt),
    confirmed_at: iso(g.confirmedAt),
    first_seen_at: g.firstSeenAt.toISOString(),
    last_seen_at: g.lastSeenAt.toISOString(),
  };
}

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
    private readonly audit: AuditLog,
    private readonly now: () => number = Date.now,
  ) {}

  private record(
    tx: Tx,
    event: string,
    actor: "agent" | "user",
    payload: Record<string, unknown>,
  ) {
    return this.audit.append(tx, [{ event_type: event, actor, payload }]);
  }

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

  async isConfirmedGateway(id: string, db: Reader = this.db): Promise<boolean> {
    const [row] = await db
      .select({ confirmedAt: gateways.confirmedAt })
      .from(gateways)
      .where(eq(gateways.id, id));
    return Boolean(row?.confirmedAt);
  }

  /** SQL: the ids of confirmed gateways (for shared limit accounting). */
  readonly confirmedGatewayIds = sql`(select ${gateways.id} from ${gateways} where ${isNotNull(gateways.confirmedAt)})`;

  /** Pending revisions: at most one per gateway (an upload replaces only its own). */
  private pendingRevisions(db: Reader): Promise<RevisionRow[]> {
    return db
      .select()
      .from(policyRevisions)
      .where(eq(policyRevisions.status, "pending"))
      .orderBy(policyRevisions.createdAt, policyRevisions.id);
  }

  /** The rules in force: the latest confirmed revision, tightened by every pending one. */
  async effective(
    db: Reader = this.db,
  ): Promise<Omit<EffectivePolicies, "trusted">> {
    const confirmed = await this.latest(db, "confirmed");
    const pending = await this.pendingRevisions(db);
    return {
      ...effectivePolicySet(
        confirmed?.content,
        pending.map((r) => r.content),
      ),
      confirmed_revision: confirmed?.id ?? null,
      pending_revisions: pending.map((r) => r.id),
    };
  }

  /** Your own manifests and aliases, as you confirmed them last. */
  async confirmedManifests(): Promise<OwnManifests> {
    return (await this.latest(this.db, "confirmed"))?.content ?? {};
  }

  /** The ones in each upload that waits for you. They count where they are stricter. */
  async pendingManifests(): Promise<OwnManifests[]> {
    return (await this.pendingRevisions(this.db)).map((r) => r.content);
  }

  /**
   * A gateway's config, as its pending revision. It replaces only that gateway's own earlier
   * pending revision, never another's: every pending revision tightens, so no upload can undo
   * someone else's tightening. Its own content again is a no-op; the confirmed content withdraws
   * its own pending revision (the user went back).
   */
  async upload(req: RevisionUpload): Promise<RevisionView> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${POLICY_LOCK})`);
      await this.touchGateway(tx, req.gateway_id);
      const confirmed = await this.latest(tx, "confirmed");
      // A gateway without manifests of its own says nothing about yours: they stay.
      const manifests = req.manifests ?? confirmed?.content.manifests;
      const aliases = req.aliases ?? confirmed?.content.aliases;
      const content: PolicySet = {
        policies: req.policies,
        limits: req.limits,
        ...(manifests ? { manifests } : {}),
        ...(aliases ? { aliases } : {}),
      };
      const hash = policySetHash(content);
      const [own] = await tx
        .select()
        .from(policyRevisions)
        .where(
          and(
            eq(policyRevisions.status, "pending"),
            eq(policyRevisions.proposedBy, req.gateway_id),
          ),
        );
      if (own?.contentHash === hash) return viewOf(own);
      await this.supersedePending(tx, req.gateway_id);
      if (confirmed?.contentHash === hash) {
        if (own)
          await this.record(tx, "policies.withdrawn", "agent", {
            revision_id: own.id,
            gateway_id: req.gateway_id,
          });
        return viewOf(confirmed);
      }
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
      await this.record(tx, "policies.uploaded", "agent", {
        revision_id: row.id,
        content_hash: hash,
        gateway_id: req.gateway_id,
        policies: content.policies.length,
        limits: content.limits.length,
        manifests: manifests?.length ?? 0,
        aliases: Object.keys(aliases ?? {}).length,
      });
      return viewOf(row);
    });
  }

  /** Withdraws a gateway's own pending revision(s), optionally only those older than `before`. */
  private async supersedePending(
    tx: Tx,
    gatewayId: string,
    before?: Date,
  ): Promise<void> {
    await tx
      .update(policyRevisions)
      .set({ status: "superseded" })
      .where(
        and(
          eq(policyRevisions.status, "pending"),
          eq(policyRevisions.proposedBy, gatewayId),
          before ? lt(policyRevisions.createdAt, before) : undefined,
        ),
      );
  }

  /**
   * Approver scope: dismisses a pending revision (say, a forged one that denies everything). This
   * loosens (its denies and limits stop applying), so a session needs a passkey proof for it.
   */
  async reject(
    id: string,
    shown: ReviewedRules,
    via?: Via,
  ): Promise<ChangedRevision> {
    return this.db.transaction(async (tx) => {
      await requireTrustedDisplay(tx, via, "reject_revision");
      await tx.execute(sql`select pg_advisory_xact_lock(${POLICY_LOCK})`);
      const [row] = await tx
        .select()
        .from(policyRevisions)
        .where(eq(policyRevisions.id, id))
        .for("update");
      if (!row) throw new NotFoundError(`No revision ${id}`);
      if (row.status !== "pending")
        throw new ConflictError(`Cannot reject: the revision is ${row.status}`);
      if (row.contentHash !== shown.content_hash)
        throw new ConflictError(
          "Cannot reject: the rules differ from those you reviewed. Review them again.",
        );
      const approvals = await this.agreed(
        tx,
        "reject_revision",
        row,
        shown,
        via,
      );
      if (approvals) return { ...viewOf(row), approvals };
      await tx
        .update(policyRevisions)
        .set({ status: "superseded" })
        .where(eq(policyRevisions.id, id));
      await this.record(tx, "policies.rejected", "user", {
        revision_id: row.id,
        content_hash: row.contentHash,
        ...via,
      });
      return viewOf({ ...row, status: "superseded" });
    });
  }

  /**
   * Approver scope: makes a revision the confirmed one, if its content is exactly what was
   * reviewed (`shown`). Also confirms the gateway that uploaded it.
   */
  async confirm(
    id: string,
    shown: ReviewedRules,
    via?: Via,
  ): Promise<ChangedRevision> {
    return this.db.transaction(async (tx) => {
      await requireTrustedDisplay(tx, via, "confirm_revision");
      await tx.execute(sql`select pg_advisory_xact_lock(${POLICY_LOCK})`);
      const [row] = await tx
        .select()
        .from(policyRevisions)
        .where(eq(policyRevisions.id, id))
        .for("update");
      if (!row) throw new NotFoundError(`No revision ${id}`);
      if (row.contentHash !== shown.content_hash)
        throw new ConflictError(
          "Cannot confirm: content_hash does not match this revision (review it again)",
        );
      if (row.status === "confirmed") return viewOf(row);
      if (row.status === "superseded")
        throw new ConflictError(
          "Cannot confirm: a newer revision replaced this one",
        );
      const approvals = await this.agreed(
        tx,
        "confirm_revision",
        row,
        shown,
        via,
      );
      if (approvals) return { ...viewOf(row), approvals };
      const at = new Date(this.now());
      await tx
        .update(policyRevisions)
        .set({ status: "superseded" })
        .where(eq(policyRevisions.status, "confirmed"));
      // Its gateway's older uploads are replaced; other gateways' pending ones still tighten.
      await this.supersedePending(tx, row.proposedBy, row.createdAt);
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
      await this.record(tx, "policies.confirmed", "user", {
        revision_id: confirmed.id,
        content_hash: confirmed.contentHash,
        gateway_id: confirmed.proposedBy,
        ...via,
      });
      return viewOf(confirmed);
    });
  }

  /**
   * One person's yes to a change of the rules. If a rule in force needs several people, one person
   * must not be able to remove it. So the change needs as many, or everybody who can change the
   * rules if there are fewer. Only confirmed rules count: an upload must not be able to block you.
   * A yes is for this change of the rules that are in force now. It ends when others are confirmed,
   * and one from a screen that still shows the change of older rules does not count.
   */
  private async agreed(
    tx: Tx,
    op: "confirm_revision" | "reject_revision",
    row: RevisionRow,
    { against }: ReviewedRules,
    via?: Via,
  ): Promise<ApprovalsShown | undefined> {
    const confirmed = await this.latest(tx, "confirmed");
    if ((confirmed?.id ?? null) !== against)
      throw new ConflictError(
        "The rules changed while you looked at this. Nothing changed now. Open it again.",
      );
    const most = mostPeople(confirmed?.content.policies);
    const approvals = await agree(
      tx,
      { op, target: `${row.id}:${against ?? ""}` },
      via,
      most > 1 ? Math.min(most, await rulers(tx)) : 1,
      new Date(this.now()),
    );
    if (approvals)
      await this.record(tx, "policies.approval_added", "user", {
        revision_id: row.id,
        content_hash: row.contentHash,
        change: op === "confirm_revision" ? "confirm" : "reject",
        approvals: approvals.by.length,
        needed: approvals.needed,
        ...via,
      });
    return approvals;
  }

  /** A revision with what confirming it would change against the active one. */
  async get(
    id: string,
    session: boolean,
  ): Promise<
    RevisionView & { diff: PolicySetDiff; confirmed_revision?: string | null }
  > {
    const [row] = await this.db
      .select()
      .from(policyRevisions)
      .where(eq(policyRevisions.id, id));
    if (!row) throw new NotFoundError(`No revision ${id}`);
    const active = await this.latest(this.db, "confirmed");
    return {
      ...viewOf(row),
      ...(session ? { confirmed_revision: active?.id ?? null } : {}),
      diff: diffPolicySets(active?.content ?? EMPTY_POLICY_SET, row.content),
    };
  }

  async list(limit = 50, after?: string): Promise<RevisionView[]> {
    const rows = await this.db
      .select()
      .from(policyRevisions)
      .where(after ? lt(policyRevisions.id, after) : undefined)
      .orderBy(desc(policyRevisions.id))
      .limit(limit);
    return rows.map(viewOf);
  }

  /** Phone lists only headers. Fetch both sets of rules when the user opens a revision. */
  async pendingPage(limit: number, after?: string) {
    const rows = await this.db
      .select({
        id: policyRevisions.id,
        gateway: policyRevisions.proposedBy,
        created: policyRevisions.createdAt,
      })
      .from(policyRevisions)
      .where(
        and(
          eq(policyRevisions.status, "pending"),
          after ? lt(policyRevisions.id, after) : undefined,
        ),
      )
      .orderBy(desc(policyRevisions.id))
      .limit(limit);
    return rows.map((r) => ({
      id: r.id,
      proposed_by: r.gateway,
      created_at: r.created.toISOString(),
    }));
  }

  async listGateways(limit?: number, after?: string) {
    const query = this.db.select().from(gateways);
    const rows = limit
      ? await query
          .where(after ? lt(gateways.id, after) : undefined)
          .orderBy(desc(gateways.id))
          .limit(limit)
      : await query.orderBy(desc(gateways.lastSeenAt));
    return rows.map(gatewayView);
  }

  /** Hold the row until the change commits so a new sighting cannot race the review. */
  async checkGateway(tx: Tx, id: string, shown?: string) {
    const [row] = await tx
      .select()
      .from(gateways)
      .where(eq(gateways.id, id))
      .for("update");
    if (!row) throw new NotFoundError(`No gateway ${id}`);
    if (gatewayHash(gatewayView(row)) !== shown)
      throw new ConflictError("The gateway changed. Review it again.");
  }

  /** Approver scope: this gateway shares the user's limits from now on. */
  async confirmGateway(id: string, via?: Via, shown?: string) {
    return this.db.transaction(async (tx) => {
      await requireTrustedDisplay(tx, via, "confirm_gateway");
      await this.checkGateway(tx, id, shown);
      const [row] = await tx
        .update(gateways)
        .set({ confirmedAt: new Date(this.now()) })
        .where(eq(gateways.id, id))
        .returning();
      if (!row) throw new NotFoundError(`No gateway ${id}`);
      await this.record(tx, "gateway.confirmed", "user", {
        gateway_id: id,
        ...via,
      });
      return { id: row.id, confirmed: true };
    });
  }
}

/**
 * Proposals per minute per gateway. Unconfirmed ids get a tight per-id budget and share a small
 * global one, so rotating ids buys nothing. Fixed one-minute windows in Postgres, so several API
 * processes share them.
 */
export class ProposalRateLimiter {
  constructor(
    private readonly db: Db,
    /** What it counts: each limiter has its own counters. */
    private readonly name: string,
    private readonly rates: {
      confirmedPerMin: number;
      unconfirmedPerMin: number;
      unconfirmedGlobalPerMin: number;
    },
    private readonly now: () => number = Date.now,
  ) {}

  /** Counts one proposal; false if over budget. */
  async take(gatewayId: string, confirmed: boolean): Promise<boolean> {
    const minute = Math.floor(this.now() / 60_000);
    const add = async (key: string, cap: number) => {
      const rows = await this.db
        .insert(rateCounters)
        .values({ key: `${this.name}:${key}`, minute, count: 1 })
        .onConflictDoUpdate({
          target: [rateCounters.key, rateCounters.minute],
          set: { count: sql`${rateCounters.count} + 1` },
          setWhere: lt(rateCounters.count, cap),
        })
        .returning({ count: rateCounters.count });
      return rows.length > 0;
    };
    if (confirmed) return add(gatewayId, this.rates.confirmedPerMin);
    const all = this.rates.unconfirmedGlobalPerMin;
    const [used] = await this.db
      .select({ count: rateCounters.count })
      .from(rateCounters)
      .where(
        and(
          eq(rateCounters.key, `${this.name}:unconfirmed`),
          eq(rateCounters.minute, minute),
        ),
      );
    // First, or each new id would add a row.
    if ((used?.count ?? 0) >= all) return false;
    return (
      (await add(gatewayId, this.rates.unconfirmedPerMin)) &&
      (await add("unconfirmed", all))
    );
  }
}
