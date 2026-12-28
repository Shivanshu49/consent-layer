import {
  TRUST_APPROVALS,
  TRUST_WINDOW_DAYS,
  type TrustView,
  showsTargets,
  trustHash,
  trustKey,
  trustSubject,
} from "@consent-layer/core";
import {
  and,
  desc,
  eq,
  gt,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { ulid } from "ulid";
import type { AuditLog } from "./audit.js";
import { type ActionRow, type Db, trust } from "./db.js";
import { requireTrustedDisplay } from "./enrollments.js";
import { ConflictError, NotFoundError } from "./errors.js";
import type { Via } from "./step-up.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type TrustRow = typeof trust.$inferSelect;

/**
 * Held while a proposal is decided. So a limit is counted, decided and used up in one step, and
 * nobody can lose your trust while a call counts on it.
 * ponytail: one global lock; per-user when multi-user.
 */
export const PROPOSE_LOCK = 0x434c0001;
const WINDOW_MS = TRUST_WINDOW_DAYS * 86_400_000;
/** Times that a row keeps, and kinds that you can trust at once: a gateway reads all of their keys. */
const MAX_TIMES = 100;
const MAX_TRUSTED = 500;

const day = (at: Date) => at.toISOString().slice(0, 10);

/**
 * Learned trust (M7): what you approve again and again. It never decides by itself. After
 * TRUST_APPROVALS approvals you can confirm that such a call waits for its undo window and not for
 * you. Core `decide` uses that only for risk 2, and never for content that the agent read.
 */
export class TrustService {
  constructor(
    private readonly db: Db,
    private readonly audit: AuditLog,
    private readonly secret: Buffer,
    private readonly now: () => number = Date.now,
  ) {}

  /** The kind of a call. None if we cannot tell who gets it, or if the preview does not show it. */
  keyOf(
    call: Parameters<typeof trustSubject>[0],
    preview: Record<string, unknown>,
  ): string | undefined {
    const subject = trustSubject(call);
    return subject && showsTargets(subject, preview)
      ? trustKey(this.secret, subject)
      : undefined;
  }

  /** Why these calls need no question, if you confirmed it. */
  async promoted(tx: Tx, key: string): Promise<string | undefined> {
    const [row] = await tx
      .select()
      .from(trust)
      .where(and(eq(trust.key, key), isNotNull(trust.confirmedAt)));
    return row?.confirmedAt
      ? `you approved such calls ${row.approvals.length} times, and confirmed on ${day(row.confirmedAt)} that they need no question`
      : undefined;
  }

  /** The keys of all kinds that you confirmed, for the gateway's own check. */
  async keys(): Promise<string[]> {
    const rows = await this.db
      .select({ key: trust.key })
      .from(trust)
      .where(isNotNull(trust.confirmedAt));
    return rows.map(({ key }) => key);
  }

  /**
   * Counts your approval, if the call asked only because of its risk. Returns the id of the row
   * each time that it is worth an offer. Before the audit log's lock: confirm() takes it last too.
   */
  async approved(
    tx: Tx,
    row: ActionRow,
    params: () => Record<string, unknown>,
  ): Promise<string | undefined> {
    if (
      !row.trustKey ||
      row.ruleId !== "risk_tier" ||
      row.risk !== 2 ||
      row.provenance === "untrusted_content"
    )
      return undefined;
    const subject = trustSubject({
      ...{ agent: row.agent, server: row.server, tool: row.tool },
      ...{ tool_hash: row.toolHash, params: params() },
    });
    if (!subject || trustKey(this.secret, subject) !== row.trustKey)
      return undefined;
    const now = this.now();
    const at = new Date(now);
    // The insert locks the row, or makes it: two approvals at once both count.
    const [kept] = await tx
      .insert(trust)
      .values({
        ...{ id: ulid(now), key: row.trustKey, subject },
        ...{ approvals: [], approvedAt: at },
      })
      .onConflictDoUpdate({ target: trust.key, set: { approvedAt: at } })
      .returning();
    if (!kept || kept.confirmedAt) return undefined;
    const times = [...kept.approvals.filter((t) => t > now - WINDOW_MS), now];
    const first = times.at(-TRUST_APPROVALS);
    await tx
      .update(trust)
      .set({
        approvals: times.slice(-MAX_TIMES),
        offerUntil: first === undefined ? null : new Date(first + WINDOW_MS),
      })
      .where(eq(trust.id, kept.id));
    return times.length % TRUST_APPROVALS === 0 ? kept.id : undefined;
  }

  /** SQL: you confirmed it, or you can. */
  private shown() {
    return or(
      isNotNull(trust.confirmedAt),
      gt(trust.offerUntil, new Date(this.now())),
    );
  }

  private view(row: TrustRow): TrustView {
    const since = this.now() - WINDOW_MS;
    return {
      id: row.id,
      ...row.subject,
      approvals: row.confirmedAt
        ? row.approvals.length
        : row.approvals.filter((t) => t > since).length,
      approved_at: row.approvedAt.toISOString(),
      confirmed_at: row.confirmedAt?.toISOString() ?? null,
      content_hash: trustHash(row.subject),
    };
  }

  /** What you confirmed and what you can confirm, newest first. */
  async list(limit: number, after?: string): Promise<TrustView[]> {
    const rows = await this.db
      .select()
      .from(trust)
      .where(and(this.shown(), after ? lt(trust.id, after) : undefined))
      .orderBy(desc(trust.id))
      .limit(limit);
    return rows.map((row) => this.view(row));
  }

  async row(id: string, db: Db | Tx = this.db): Promise<TrustRow> {
    const [row] = await db
      .select()
      .from(trust)
      .where(and(eq(trust.id, id), this.shown()));
    if (!row)
      throw new NotFoundError(
        `No trust ${id}. You denied or cancelled such a call since, or your approvals are too old.`,
      );
    return row;
  }

  async get(id: string): Promise<TrustView> {
    return this.view(await this.row(id));
  }

  /** Approver scope: such calls need no question from now on, if it is the kind you were shown. */
  async confirm(id: string, shown: string, via?: Via): Promise<TrustView> {
    return this.db.transaction(async (tx) => {
      await requireTrustedDisplay(tx, via);
      await tx.execute(sql`select pg_advisory_xact_lock(${PROPOSE_LOCK})`);
      const row = await this.row(id, tx);
      if (row.confirmedAt)
        throw new ConflictError("You confirmed this already.");
      if (trustHash(row.subject) !== shown)
        throw new ConflictError(
          "Cannot confirm: this is not what you reviewed. Review it again.",
        );
      if ((await tx.$count(trust, isNotNull(trust.confirmedAt))) >= MAX_TRUSTED)
        throw new ConflictError(
          `Cannot confirm: you trust ${MAX_TRUSTED} kinds of calls already. Reset some first.`,
        );
      const [confirmed] = await tx
        .update(trust)
        .set({ confirmedAt: new Date(this.now()) })
        .where(eq(trust.id, id))
        .returning();
      if (!confirmed) throw new Error("update returned no row");
      await this.record(tx, "trust.confirmed", confirmed, {
        content_hash: shown,
        approvals: row.approvals.length,
        ...via,
      });
      return this.view(confirmed);
    });
  }

  /** You denied or cancelled such a call, or you want to be asked again: it starts at zero. */
  async drop(tx: Tx, key: string | null): Promise<TrustRow | undefined> {
    if (!key) return undefined;
    const [row] = await tx.delete(trust).where(eq(trust.key, key)).returning();
    return row;
  }

  record(
    tx: Tx,
    event_type: "trust.confirmed" | "trust.reset",
    { id, subject }: TrustRow,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const { agent, server, tool, tool_hash, targets, parameters } = subject;
    return this.audit.append(tx, [
      {
        event_type,
        actor: "user",
        agent,
        payload: { trust_id: id, server, tool, tool_hash, ...payload },
        details: { targets, parameters },
      },
    ]);
  }

  /** Forgets approvals that are too old to count. What you confirmed stays. */
  async sweep(): Promise<void> {
    await this.db
      .delete(trust)
      .where(
        and(
          isNull(trust.confirmedAt),
          lte(trust.approvedAt, new Date(this.now() - WINDOW_MS)),
        ),
      );
  }

  /** What you confirmed is a rule of yours: it stays until you reset it. */
  async erase(tx: Tx, before: Date): Promise<void> {
    await tx
      .delete(trust)
      .where(and(isNull(trust.confirmedAt), lt(trust.approvedAt, before)));
  }
}
