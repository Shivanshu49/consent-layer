import { existsSync } from "node:fs";
import {
  type DecisionContext,
  TRUST_APPROVALS,
  TRUST_MODEL_HISTORY,
  TRUST_WIDE_APPROVALS,
  TRUST_WIDE_TARGETS,
  TRUST_WINDOW_DAYS,
  type TrustSubject,
  type TrustView,
  anybodySubject,
  isShown,
  isWide,
  trustHash,
  trustKey,
  trustKeys,
  trustSubject,
} from "@consent-layer/core";
import {
  and,
  desc,
  eq,
  gt,
  gte,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { ulid } from "ulid";
import type { AuditLog } from "./audit.js";
import { type ActionRow, type Db, actions, trust } from "./db.js";
import { requireTrustedDisplay } from "./enrollments.js";
import { ConflictError, NotFoundError } from "./errors.js";
import type { Via } from "./step-up.js";
import { type Decided, askModel, modelInput } from "./trust-model.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type TrustRow = typeof trust.$inferSelect;
/** Core trustKeys() of a call, as its action has them. */
export type Kinds = Pick<ActionRow, "trustKey" | "trustWideKey">;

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
    /** Of apps/trust-ml. Nothing listens there unless you started it. */
    private readonly modelSocket: string,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * The kind of a call, and the wider one: to anybody in your domains. None if we cannot tell who
   * gets it, or if the preview does not show it.
   */
  keysOf(
    call: Parameters<typeof trustKeys>[1] & { my_domains?: string[] },
    preview: Record<string, unknown>,
  ): Kinds {
    const subject = trustSubject(call);
    if (!subject || !isShown(subject, preview))
      return { trustKey: null, trustWideKey: null };
    const [exact = null, wide = null] = trustKeys(
      this.secret,
      call,
      call.my_domains,
    );
    return { trustKey: exact, trustWideKey: wide };
  }

  private async confirmed(
    db: Db | Tx,
    key: string | null,
  ): Promise<(TrustRow & { confirmedAt: Date }) | undefined> {
    if (!key) return undefined;
    const [row] = await db
      .select()
      .from(trust)
      .where(and(eq(trust.key, key), isNotNull(trust.confirmedAt)));
    return row?.confirmedAt
      ? { ...row, confirmedAt: row.confirmedAt }
      : undefined;
  }

  /**
   * How sure the model is that you would approve this call, in percent. Only for a wide kind that
   * you confirmed. Before the transaction of the proposal: the model can take its time, and a lock is
   * global there. promoted() then looks again whether you still trust the kind.
   */
  async sure(call: Decided): Promise<number | undefined> {
    if (!(await this.confirmed(this.db, call.trustWideKey))) return undefined;
    const decided = await this.db
      .select({
        ...{ agent: actions.agent, server: actions.server, tool: actions.tool },
        provenance: actions.provenance,
        ...{ createdAt: actions.createdAt, approvedAt: actions.approvedAt },
        ...{ trustKey: actions.trustKey, trustWideKey: actions.trustWideKey },
      })
      .from(actions)
      .where(
        and(
          ...[eq(actions.risk, 2), eq(actions.ruleId, "risk_tier")],
          eq(actions.decision, "ASK"),
          ne(actions.provenance, "untrusted_content"),
          or(
            // Not one that was erased: nobody knows any more who got it.
            and(isNotNull(actions.approvedAt), isNotNull(actions.trustKey)),
            eq(actions.status, "denied"),
          ),
        ),
      )
      .orderBy(desc(actions.seq))
      .limit(TRUST_MODEL_HISTORY);
    return askModel(this.modelSocket, modelInput(decided.reverse(), call));
  }

  /** Why this call needs no question, if you confirmed that. `sure`: what the model said. */
  async promoted(
    tx: Tx,
    { trustKey, trustWideKey }: Kinds,
    sure: number | undefined,
  ): Promise<DecisionContext["trusted"]> {
    const exact = await this.confirmed(tx, trustKey);
    const row =
      exact ??
      (sure === undefined ? undefined : await this.confirmed(tx, trustWideKey));
    if (!row) return undefined;
    const why = `you approved such calls ${row.approvals.length} times, and confirmed on ${day(row.confirmedAt)} that they need no question`;
    return exact
      ? { rule: "trust", reason: why }
      : {
          rule: "trust_model",
          reason: `${why}. The trust model is ${sure}% sure that you would approve this one`,
        };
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
   * each time that it is worth an offer, the wider one first. Before the audit log's lock:
   * confirm() takes it last too.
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
    const offer = await this.count(tx, row.trustKey, subject, () => true);
    // Its domains were yours when the agent made the call.
    const wide = row.trustWideKey ? anybodySubject(subject) : undefined;
    if (!wide || trustKey(this.secret, wide) !== row.trustWideKey) return offer;
    const wider = await this.count(
      tx,
      row.trustWideKey,
      wide,
      // Without the model it would change nothing.
      async (since) =>
        existsSync(this.modelSocket) &&
        (await this.manyTargets(tx, row, since)),
    );
    return wider ?? offer;
  }

  /** Whether you approved this wide kind for enough different people since then. */
  private async manyTargets(
    tx: Tx,
    { id, recipients, trustWideKey }: ActionRow,
    since: number,
  ): Promise<boolean> {
    const rows = await tx
      .selectDistinct({ key: sql<string>`unnest(${actions.recipients})` })
      .from(actions)
      .where(
        and(
          eq(actions.trustWideKey, trustWideKey ?? ""),
          gte(actions.approvedAt, new Date(since)),
          ne(actions.id, id),
        ),
      );
    // This one is approved right now, and has no time yet.
    const targets = new Set([
      ...(recipients ?? []),
      ...rows.map(({ key }) => key),
    ]);
    return targets.size >= TRUST_WIDE_TARGETS;
  }

  /** Adds one approval. The id, each time that it is worth an offer. */
  private async count(
    tx: Tx,
    key: string,
    subject: TrustSubject,
    enough: (since: number) => boolean | Promise<boolean>,
  ): Promise<string | undefined> {
    const needed = isWide(subject) ? TRUST_WIDE_APPROVALS : TRUST_APPROVALS;
    const now = this.now();
    const at = new Date(now);
    // The insert locks the row, or makes it: two approvals at once both count.
    const [kept] = await tx
      .insert(trust)
      .values({
        ...{ id: ulid(now), key, subject },
        ...{ approvals: [], approvedAt: at },
      })
      .onConflictDoUpdate({ target: trust.key, set: { approvedAt: at } })
      .returning();
    if (!kept || kept.confirmedAt) return undefined;
    const times = [...kept.approvals.filter((t) => t > now - WINDOW_MS), now];
    const nth = times.at(-needed);
    const first = nth !== undefined && (await enough(nth)) ? nth : undefined;
    await tx
      .update(trust)
      .set({
        approvals: times.slice(-MAX_TIMES),
        offerUntil: first === undefined ? null : new Date(first + WINDOW_MS),
      })
      .where(eq(trust.id, kept.id));
    return first !== undefined && times.length % needed === 0
      ? kept.id
      : undefined;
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
      await requireTrustedDisplay(tx, via, "confirm_trust");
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
  async drop(tx: Tx, { trustKey, trustWideKey }: Kinds): Promise<TrustRow[]> {
    const dropped: TrustRow[] = [];
    // One after the other, in the order of approved(): two of them at once never wait for each other.
    for (const key of [trustKey, trustWideKey])
      if (key)
        dropped.push(
          ...(await tx.delete(trust).where(eq(trust.key, key)).returning()),
        );
    return dropped;
  }

  /** Both kinds that cover the calls of this row: a wide one would let them through without it. */
  covering({ key, subject }: TrustRow): Kinds {
    const wide = isWide(subject) ? undefined : anybodySubject(subject);
    return {
      trustKey: key,
      trustWideKey: wide ? trustKey(this.secret, wide) : null,
    };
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
