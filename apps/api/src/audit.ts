import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Logger } from "@nestjs/common";
import { canonicalJson, fileReason, shownPath } from "@consent-layer/core";
import { GENESIS_HASH, eventHash } from "./audit-hash.js";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { ulid } from "ulid";
import { type Db, auditCheckpoints, auditDetails, auditEvents } from "./db.js";
import { ConflictError } from "./errors.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Reader = Db | Tx;
type EventRow = typeof auditEvents.$inferSelect;
type DetailsRow = typeof auditDetails.$inferSelect;

export type Actor = "agent" | "user" | "system";
export type Source = "live" | "offline_replay";

/** What callers record: a redacted summary, never params or bodies. */
export interface AuditEntry {
  event_type: string;
  actor: Actor;
  action_id?: string | null;
  agent?: string | null;
  payload: Record<string, unknown>;
  /**
   * What says something about you or others: addresses, previews, errors. It stands beside the
   * chain, which has only its salted hash. So you can erase it, and the chain stays whole.
   */
  details?: Record<string, unknown>;
  /** When it happened, if not now (offline replays keep their original time). */
  occurred_at?: Date;
  source?: Source;
}

export { GENESIS_HASH };
/** One global chain: every append takes this lock, so two writers can never fork it. */
const AUDIT_LOCK = 0x434c0003;
export const CHECKPOINT_EVERY_EVENTS = 100;
export const CHECKPOINT_EVERY_MS = 5 * 60_000;
const VERIFY_BATCH = 1000;
/** Rows for each statement: one statement for all of them could take longer than it may. */
const ERASE_BATCH = 10_000;
/** What an event of v0.2 and older has in its payload, where nobody can remove it. */
const OLD_DETAILS = ["params_preview", "provenance_detail", "error"];

/** An event's hash, from its row. */
export const hashOf = (row: Omit<EventRow, "hash">): string =>
  eventHash({
    seq: row.seq,
    id: row.id,
    action_id: row.actionId,
    event_type: row.eventType,
    actor: row.actor,
    agent: row.agent,
    source: row.source,
    payload: row.payload,
    occurred_at: row.occurredAt.toISOString(),
    recorded_at: row.recordedAt.toISOString(),
    prev_hash: row.prevHash,
  });

const detailsHash = (salt: string, content: Record<string, unknown>) =>
  createHmac("sha256", salt).update(canonicalJson(content)).digest("hex");

export function viewEvent(row: EventRow, details: DetailsRow | null) {
  return {
    seq: row.seq,
    id: row.id,
    action_id: row.actionId,
    event_type: row.eventType,
    actor: row.actor,
    agent: row.agent,
    source: row.source,
    payload: row.payload,
    /** Null if it has none, or if they were erased: then `payload.details_hash` is still there. */
    details: details && { salt: details.salt, content: details.content },
    occurred_at: row.occurredAt.toISOString(),
    recorded_at: row.recordedAt.toISOString(),
    prev_hash: row.prevHash,
    hash: row.hash,
  };
}

export interface VerifyReport {
  /** False if anything below was found, except `warnings`. */
  valid: boolean;
  events: number;
  head: { seq: number; hash: string } | null;
  checkpoints: number;
  /** The first event where the chain breaks (deleted, edited, reordered). */
  first_broken: { seq: number; id: string | null; problem: string } | null;
  /** Checkpoint findings: forged signatures, truncation, rewrites, missing checkpoints. */
  problems: string[];
  /** Those of `problems` that are about the anchor file: you can acknowledge them. */
  anchor_problems: AnchorProblem[];
  /** Worth knowing, not proof of tampering. */
  warnings: string[];
  /** How many of `warnings` are problems that you acknowledged. They do not go away by that. */
  acknowledged: number;
  /** The newest event that a signed checkpoint covers: nobody can cut off or change it unseen. */
  signed_through: number;
}

export interface AnchorProblem {
  id: string;
  problem: string;
}
const idOf = (about: unknown) =>
  createHash("sha256").update(JSON.stringify(about)).digest("hex");

interface Checkpoint {
  seq: number;
  headHash: string;
  mac: string;
  createdAt: Date;
}

export class AuditLog {
  private readonly logger = new Logger("Audit");
  /** Checkpoint signing in flight (its own transaction, after the appending one commits). */
  private signing: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly key: Buffer,
    private readonly now: () => number = Date.now,
    /** Every signed checkpoint is also appended here, outside the DB. Omit: none (tests). */
    private readonly anchorFile?: string,
  ) {}

  private mac(seq: number, headHash: string): string {
    return createHmac("sha256", this.key)
      .update(`consent-layer/audit-checkpoint/v1\n${seq}\n${headHash}`)
      .digest("hex");
  }

  private async head(db: Reader) {
    const [row] = await db
      .select({ seq: auditEvents.seq, hash: auditEvents.hash })
      .from(auditEvents)
      .orderBy(desc(auditEvents.seq))
      .limit(1);
    return row;
  }

  private async lastCheckpoint(db: Reader) {
    const [row] = await db
      .select()
      .from(auditCheckpoints)
      .orderBy(desc(auditCheckpoints.seq))
      .limit(1);
    return row;
  }

  /**
   * Appends events in the caller's transaction, so a change and its record commit together.
   * Takes the chain lock last (after any row locks), so it cannot deadlock with the lifecycle.
   * One exception, the end of a trust: see lockTrust() in actions.service.ts.
   * Signs a checkpoint once 100 events have passed since the last one.
   */
  async append(tx: Tx, entries: readonly AuditEntry[]): Promise<void> {
    if (entries.length === 0) return;
    await tx.execute(sql`select pg_advisory_xact_lock(${AUDIT_LOCK})`);
    const head = await this.head(tx);
    let seq = head?.seq ?? 0;
    let prev = head?.hash ?? GENESIS_HASH;
    const recordedAt = new Date(this.now());
    const details: DetailsRow[] = [];
    const rows: EventRow[] = entries.map((e) => {
      seq += 1;
      const salt = randomBytes(32).toString("base64url");
      if (e.details) details.push({ seq, salt, content: e.details });
      const row = {
        seq,
        id: ulid(this.now()),
        actionId: e.action_id ?? null,
        eventType: e.event_type,
        actor: e.actor,
        agent: e.agent ?? null,
        source: e.source ?? "live",
        payload: e.details
          ? { ...e.payload, details_hash: detailsHash(salt, e.details) }
          : e.payload,
        occurredAt: e.occurred_at ?? recordedAt,
        recordedAt,
        prevHash: prev,
      };
      const hash = hashOf(row);
      prev = hash;
      return { ...row, hash };
    });
    await tx.insert(auditEvents).values(rows);
    if (details.length > 0) await tx.insert(auditDetails).values(details);
    const checkpoint = await this.lastCheckpoint(tx);
    if (seq - (checkpoint?.seq ?? 0) >= CHECKPOINT_EVERY_EVENTS)
      this.signWhenCommitted();
  }

  /** Deletes the details of all events recorded before `before`. The caller records it. */
  async erase(tx: Tx, before: Date) {
    await tx.execute(sql`select pg_advisory_xact_lock(${AUDIT_LOCK})`);
    const [last] = await tx
      .select({ seq: auditEvents.seq })
      .from(auditEvents)
      .where(lt(auditEvents.recordedAt, before))
      .orderBy(desc(auditEvents.seq))
      .limit(1);
    const through = last?.seq ?? 0;
    let events = 0;
    for (let count = ERASE_BATCH; count === ERASE_BATCH; events += count) {
      const batch = tx
        .select({ seq: auditDetails.seq })
        .from(auditDetails)
        .where(lte(auditDetails.seq, through))
        .limit(ERASE_BATCH);
      const { rowCount } = await tx
        .delete(auditDetails)
        .where(inArray(auditDetails.seq, batch));
      count = rowCount ?? 0;
    }
    const kept = await tx.$count(
      auditEvents,
      and(
        lte(auditEvents.seq, through),
        or(...OLD_DETAILS.map((key) => sql`${auditEvents.payload} ? ${key}`)),
      ),
    );
    return { through, events, kept };
  }

  /** For callers without a transaction of their own; returns once any checkpoint is signed. */
  async appendNow(entries: readonly AuditEntry[]): Promise<void> {
    await this.db.transaction((tx) => this.append(tx, entries));
    await this.settled();
  }

  /** Waits for checkpoint signing in flight. */
  async settled(): Promise<void> {
    await this.signing;
  }

  /**
   * Signs in a transaction of its own, which waits for the chain lock: it runs once the appending
   * transaction has committed (or rolled back), so it only ever signs a committed head, and the
   * anchor file only ever gets checkpoints that are in the database.
   */
  private signWhenCommitted(): void {
    this.signing = this.signing
      .then(() =>
        this.signIf((head, last) => head - last >= CHECKPOINT_EVERY_EVENTS),
      )
      .catch((err: unknown) =>
        this.logger.error(
          `Checkpoint not signed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  }

  /** Signs the head now. */
  private async checkpoint(): Promise<void> {
    const signed = this.signing.then(() => this.signIf(() => true));
    this.signing = signed.catch(() => undefined);
    await signed;
  }

  /** Signs the committed head if `due`; then appends the checkpoint to the anchor file. */
  private async signIf(
    due: (
      head: number,
      last: number,
      lastAt: number | null,
      tx: Tx,
    ) => boolean | Promise<boolean>,
  ): Promise<boolean> {
    const signed = await this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${AUDIT_LOCK})`);
      const head = await this.head(tx);
      if (!head) return undefined;
      const last = await this.lastCheckpoint(tx);
      if (last && last.seq >= head.seq) return undefined;
      if (
        !(await due(
          head.seq,
          last?.seq ?? 0,
          last?.createdAt.getTime() ?? null,
          tx,
        ))
      )
        return undefined;
      const checkpoint: Checkpoint = {
        seq: head.seq,
        headHash: head.hash,
        mac: this.mac(head.seq, head.hash),
        createdAt: new Date(this.now()),
      };
      await tx
        .insert(auditCheckpoints)
        .values(checkpoint)
        .onConflictDoNothing();
      return checkpoint;
    });
    if (!signed) return false;
    await this.anchor(signed);
    return true;
  }

  /** Appends a committed checkpoint to the anchor file (O_APPEND, created 0600). */
  private async anchor(c: Checkpoint): Promise<void> {
    if (!this.anchorFile) return;
    const line = `${JSON.stringify({
      seq: c.seq,
      head_hash: c.headHash,
      mac: c.mac,
      created_at: c.createdAt.toISOString(),
    })}\n`;
    try {
      await mkdir(dirname(this.anchorFile), { recursive: true, mode: 0o700 });
      const file = await open(this.anchorFile, "a+", 0o600);
      try {
        // A crash can leave half a line: this one must not become part of it.
        const { size } = await file.stat();
        const last = Buffer.from("\n");
        if (size > 0) await file.read(last, 0, 1, size - 1);
        await file.appendFile(last.toString() === "\n" ? line : `\n${line}`);
      } finally {
        await file.close();
      }
    } catch (err) {
      this.logger.error(
        `Checkpoint at seq ${c.seq} not written to the anchor file ${shownPath(this.anchorFile)}: ${fileReason(err)}`,
      );
    }
  }

  private async readAnchors(): Promise<{
    entries: Checkpoint[];
    unreadable: { line: number; text: string }[];
    present: boolean;
  }> {
    if (!this.anchorFile)
      return { entries: [], unreadable: [], present: false };
    let text: string;
    try {
      text = await readFile(this.anchorFile, "utf8");
    } catch {
      return { entries: [], unreadable: [], present: false };
    }
    const entries: Checkpoint[] = [];
    const unreadable: { line: number; text: string }[] = [];
    for (const [i, line] of text.split("\n").entries()) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as Record<string, unknown>;
        if (
          typeof e.seq !== "number" ||
          typeof e.head_hash !== "string" ||
          typeof e.mac !== "string" ||
          typeof e.created_at !== "string"
        )
          throw new Error("shape");
        entries.push({
          seq: e.seq,
          headHash: e.head_hash,
          mac: e.mac,
          createdAt: new Date(e.created_at),
        });
      } catch {
        unreadable.push({ line: i + 1, text: line });
      }
    }
    return { entries, unreadable, present: true };
  }

  private validMac(c: { seq: number; headHash: string; mac: string }): boolean {
    const mac = Buffer.from(this.mac(c.seq, c.headHash));
    const given = Buffer.from(c.mac);
    return mac.length === given.length && timingSafeEqual(mac, given);
  }

  /** From the sweep: signs the head if >=100 events passed or the last checkpoint is 5 minutes old. */
  async checkpointIfDue(): Promise<boolean> {
    const result = this.signing.then(() =>
      this.signIf(async (head, last, lastAt, tx) => {
        if (head - last >= CHECKPOINT_EVERY_EVENTS) return true;
        const since =
          lastAt ??
          (
            await tx
              .select({ at: auditEvents.recordedAt })
              .from(auditEvents)
              .orderBy(asc(auditEvents.seq))
              .limit(1)
          )[0]?.at.getTime() ??
          this.now();
        return this.now() - since >= CHECKPOINT_EVERY_MS;
      }),
    );
    this.signing = result.catch(() => undefined);
    return result;
  }

  async list(filter: {
    agent?: string;
    from?: Date;
    to?: Date;
    after?: number;
    limit: number;
  }) {
    const rows = await this.db
      .select()
      .from(auditEvents)
      .leftJoin(auditDetails, eq(auditDetails.seq, auditEvents.seq))
      .where(
        and(
          filter.agent ? eq(auditEvents.agent, filter.agent) : undefined,
          filter.from ? gte(auditEvents.occurredAt, filter.from) : undefined,
          filter.to ? lte(auditEvents.occurredAt, filter.to) : undefined,
          filter.after !== undefined
            ? gt(auditEvents.seq, filter.after)
            : undefined,
        ),
      )
      .orderBy(asc(auditEvents.seq))
      .limit(filter.limit + 1);
    const page = rows.slice(0, filter.limit);
    return {
      events: page.map((r) => viewEvent(r.audit_events, r.audit_details)),
      next_after:
        rows.length > filter.limit
          ? (page.at(-1)?.audit_events.seq ?? null)
          : null,
    };
  }

  /**
   * Recomputes the whole chain from the genesis hash, then checks every checkpoint against it with
   * the audit key. Finds edited, deleted or reordered events (the first broken link), truncation
   * (the chain ends before a signed head), whole-chain rewrites (a signed head no longer matches,
   * or a checkpoint was written without the key) and deleted checkpoints.
   */
  async verify(): Promise<VerifyReport> {
    const { anchorProblems, acknowledged, ...report } = await this.check();
    const open: AnchorProblem[] = [];
    for (const it of anchorProblems) {
      const at = acknowledged.get(it.id)?.at;
      if (at) report.warnings.push(`you acknowledged on ${at}: ${it.problem}`);
      else open.push(it);
    }
    report.problems.push(...open.map((it) => it.problem));
    return {
      ...report,
      anchor_problems: open,
      acknowledged: anchorProblems.length - open.length,
      valid: !report.first_broken && report.problems.length === 0,
    };
  }

  /**
   * Records that the user knows about these problems of the anchor file: a crash can leave one, and
   * the file cannot be repaired without its key. The chain's own problems cannot be acknowledged.
   * The key signs it, so that whoever can write to the database cannot do it for the user. A new
   * checkpoint follows at once, so that the file has a line after it. The acknowledgement counts
   * only while a signed checkpoint covers it: without that one, somebody cut the log after it.
   */
  async acknowledge(ids: string[], via: Record<string, unknown> = {}) {
    const known = (await this.verify()).anchor_problems.filter((it) =>
      ids.includes(it.id),
    );
    if (new Set(known.map((it) => it.id)).size !== new Set(ids).size)
      throw new ConflictError("The problems changed. Check the log again.");
    await this.appendNow([
      {
        event_type: "audit.acknowledged",
        actor: "user",
        occurred_at: new Date(this.now()),
        payload: { ids, mac: this.acknowledgement(ids), ...via },
      },
    ]);
    await this.checkpoint();
    return this.verify();
  }

  private acknowledgement(ids: unknown): string {
    return createHmac("sha256", this.key)
      .update(`consent-layer/acknowledged/v1\n${canonicalJson(ids)}`)
      .digest("hex");
  }

  /**
   * The newest event, and the hash of the one that a phone or a browser saw last (null: it is not
   * there). So a log that somebody cut or wrote again is found, also with a new anchor file.
   */
  async heads(seen?: number) {
    const hashAt = async (seq: number) =>
      (
        await this.db
          .select({ hash: auditEvents.hash })
          .from(auditEvents)
          .where(eq(auditEvents.seq, seq))
      )[0]?.hash ?? null;
    const [head] = await this.db
      .select({ seq: auditEvents.seq, hash: auditEvents.hash })
      .from(auditEvents)
      .orderBy(desc(auditEvents.seq))
      .limit(1);
    return {
      head: head ?? null,
      seen: seen === undefined ? null : await hashAt(seen),
    };
  }

  private async check() {
    await this.settled();
    const checkpoints = await this.db
      .select()
      .from(auditCheckpoints)
      .orderBy(asc(auditCheckpoints.seq));
    const anchors = await this.readAnchors();
    const wanted = new Set([
      ...checkpoints.map((c) => c.seq),
      ...anchors.entries.map((c) => c.seq),
    ]);
    const hashAt = new Map<number, string>();
    let firstBroken: VerifyReport["first_broken"] = null;
    let expected = 1;
    let prev = GENESIS_HASH;
    let head: VerifyReport["head"] = null;
    let count = 0;
    let lastRecordedAt: Date | null = null;
    /** The newest event without its details, and the newest erasure. */
    let missing = 0;
    let erased: { through: number; at: Date } | undefined;
    /** Problems of the anchor file (their ids) that the user knows about, and since when. */
    const acknowledged = new Map<string, { seq: number; at: string }>();

    for (let after = 0; ;) {
      const batch = await this.db
        .select()
        .from(auditEvents)
        .leftJoin(auditDetails, eq(auditDetails.seq, auditEvents.seq))
        .where(gt(auditEvents.seq, after))
        .orderBy(asc(auditEvents.seq))
        .limit(VERIFY_BATCH);
      if (batch.length === 0) break;
      for (const { audit_events: row, audit_details: details } of batch) {
        count += 1;
        head = { seq: row.seq, hash: row.hash };
        lastRecordedAt = row.recordedAt;
        if (wanted.has(row.seq)) hashAt.set(row.seq, row.hash);
        if (firstBroken) continue;
        if (row.seq !== expected) {
          firstBroken = {
            seq: expected,
            id: null,
            problem: `events ${expected}..${row.seq - 1} are missing (deleted)`,
          };
        } else if (row.prevHash !== prev) {
          firstBroken = {
            seq: row.seq,
            id: row.id,
            problem: "prev_hash does not match the event before it",
          };
        } else if (hashOf(row) !== row.hash) {
          firstBroken = {
            seq: row.seq,
            id: row.id,
            problem: "hash does not match the event's content (edited)",
          };
        } else if (
          details &&
          detailsHash(details.salt, details.content) !==
            row.payload.details_hash
        ) {
          firstBroken = {
            seq: row.seq,
            id: row.id,
            problem: "its details do not match the event (edited)",
          };
        }
        if (!details && row.payload.details_hash) missing = row.seq;
        const { ids: known, mac } = row.payload;
        if (
          row.eventType === "audit.acknowledged" &&
          Array.isArray(known) &&
          mac === this.acknowledgement(known)
        )
          for (const id of known)
            acknowledged.set(String(id), {
              seq: row.seq,
              at: row.occurredAt.toISOString(),
            });
        if (row.eventType === "data.erased")
          erased = {
            through: Math.max(
              erased?.through ?? 0,
              // An erasure covers only what was there before it.
              Math.min(Number(row.payload.through_seq) || 0, row.seq - 1),
            ),
            at: row.occurredAt,
          };
        expected = row.seq + 1;
        prev = row.hash;
      }
      after = batch.at(-1)?.audit_events.seq ?? after;
    }

    const problems: string[] = [];
    const warnings: string[] = [];
    if (missing > (erased?.through ?? 0))
      problems.push(
        `the details of event ${missing} are missing, and the log has no erasure of them`,
      );
    if (erased)
      warnings.push(
        `the log says that the details of the events up to ${erased.through} were erased, the last time on ${erased.at.toISOString()}. If you did not do that, somebody else can write to the database`,
      );
    let lastSigned = 0;
    let covered = 0;
    for (const c of checkpoints) {
      if (!this.validMac(c)) {
        problems.push(
          `checkpoint at seq ${c.seq} has an invalid signature (not written with the audit key)`,
        );
        continue;
      }
      lastSigned = Math.max(lastSigned, c.seq);
      if (!head || c.seq > head.seq) {
        problems.push(
          `truncated: the chain ends at seq ${head?.seq ?? 0}, before the signed checkpoint at seq ${c.seq}`,
        );
      } else if (hashAt.get(c.seq) !== c.headHash) {
        problems.push(
          `rewritten: the chain at seq ${c.seq} differs from what was signed there`,
        );
      } else covered = Math.max(covered, c.seq);
    }
    // The anchor file outside the DB: a checkpoint there but gone from the DB means the newest
    // events were cut off together with their checkpoints.
    const inDb = new Set(checkpoints.map((c) => `${c.seq}:${c.headHash}`));
    const anchorProblems: AnchorProblem[] = [];
    // Each is about one line, or about a file that is gone: so what you acknowledge once never
    // covers what somebody does later.
    const found = (about: unknown, problem: string) =>
      anchorProblems.push({ id: idOf(about), problem });
    for (const a of anchors.entries) {
      if (!this.validMac(a)) {
        found(
          a,
          `anchor file entry at seq ${a.seq} has an invalid signature (not written with the audit key)`,
        );
        continue;
      }
      lastSigned = Math.max(lastSigned, a.seq);
      if (inDb.has(`${a.seq}:${a.headHash}`)) continue;
      if (!head || a.seq > head.seq)
        found(
          a,
          `truncated: the checkpoint at seq ${a.seq} in the anchor file is missing from the database, and the chain ends at seq ${head?.seq ?? 0}`,
        );
      else if (hashAt.get(a.seq) !== a.headHash)
        found(
          a,
          `rewritten: the chain at seq ${a.seq} differs from the checkpoint in the anchor file`,
        );
      else
        found(
          a,
          `truncated: the checkpoint at seq ${a.seq} in the anchor file is missing from the database (checkpoints deleted)`,
        );
    }
    // Problems, not warnings: cutting off the newest events and checkpoints and then deleting the
    // anchor file, or emptying it, or garbling its lines, leaves exactly this behind.
    for (const { line, text } of anchors.unreadable)
      found({ line, text }, `line ${line} of the anchor file cannot be read`);
    // Also once the next checkpoint made the file again: only you say that this is fine.
    const inFile = new Set(
      anchors.entries.map((a) => `${a.seq}:${a.headHash}`),
    );
    const unanchored = checkpoints
      .filter((c) => this.validMac(c))
      .map((c) => `${c.seq}:${c.headHash}`)
      .filter((it) => !inFile.has(it));
    if (this.anchorFile && unanchored.length > 0) {
      const lines = anchors.entries.length + anchors.unreadable.length;
      const [first] = unanchored[0]!.split(":");
      const [last] = unanchored.at(-1)!.split(":");
      found(
        { unanchored },
        lines === 0
          ? `the anchor file is ${anchors.present ? "empty" : "missing"} although the database has checkpoints`
          : `the anchor file does not have ${unanchored.length} of the database's ${checkpoints.length} checkpoints (seq ${first} to ${last}): lines were removed, or could not be written`,
      );
    }
    if (head && head.seq - lastSigned >= CHECKPOINT_EVERY_EVENTS)
      problems.push(
        `checkpoints missing: ${head.seq - lastSigned} events since the last signed checkpoint (one is written every ${CHECKPOINT_EVERY_EVENTS})`,
      );
    if (
      head &&
      head.seq > lastSigned &&
      lastRecordedAt &&
      this.now() - lastRecordedAt.getTime() > 2 * CHECKPOINT_EVERY_MS
    )
      warnings.push(
        `the last ${head.seq - lastSigned} events are not covered by a signed checkpoint yet; one should have been written within ${CHECKPOINT_EVERY_MS / 60_000} minutes (was the API stopped?)`,
      );

    for (const [id, { seq }] of acknowledged)
      if (seq > covered) acknowledged.delete(id);

    return {
      events: count,
      head,
      checkpoints: checkpoints.length,
      first_broken: firstBroken,
      problems,
      warnings,
      signed_through: covered,
      anchorProblems,
      acknowledged,
    };
  }
}

/**
 * Rate-limited proposals, tallied per gateway id per minute and recorded as one summary each, so a
 * flood cannot flood the log. At most TOP_IDS ids get their own summary per minute; the rest
 * are folded into one "others" summary (a flood of fresh ids is still a handful of events).
 */
export class RefusalTally {
  static readonly TOP_IDS = 20;
  private static readonly TRACKED = 1000;
  private windows = new Map<
    number,
    {
      ids: Map<
        string,
        { confirmed: boolean; count: number; first: number; last: number }
      >;
      overflow: { count: number; first: number; last: number };
    }
  >();

  record(gatewayId: string, confirmed: boolean, at: number): void {
    const minute = Math.floor(at / 60_000);
    let w = this.windows.get(minute);
    if (!w) {
      w = { ids: new Map(), overflow: { count: 0, first: at, last: at } };
      this.windows.set(minute, w);
    }
    const seen = w.ids.get(gatewayId);
    if (seen) {
      seen.count += 1;
      seen.last = at;
    } else if (w.ids.size < RefusalTally.TRACKED) {
      w.ids.set(gatewayId, { confirmed, count: 1, first: at, last: at });
    } else {
      if (w.overflow.count === 0) w.overflow.first = at;
      w.overflow.count += 1;
      w.overflow.last = at;
    }
  }

  /** Summaries for every minute that has ended by `now` (or all, with `all`). */
  drain(now: number, all = false): AuditEntry[] {
    const current = Math.floor(now / 60_000);
    const out: AuditEntry[] = [];
    for (const [minute, w] of [...this.windows].sort(([a], [b]) => a - b)) {
      if (!all && minute >= current) continue;
      this.windows.delete(minute);
      const ranked = [...w.ids].sort(([, a], [, b]) => b.count - a.count);
      const window = new Date(minute * 60_000).toISOString();
      for (const [id, t] of ranked.slice(0, RefusalTally.TOP_IDS))
        out.push({
          event_type: "proposal.rate_limited",
          actor: "agent",
          occurred_at: new Date(t.last),
          payload: {
            gateway_id: id,
            confirmed: t.confirmed,
            count: t.count,
            first_at: new Date(t.first).toISOString(),
            last_at: new Date(t.last).toISOString(),
            window,
          },
        });
      const rest = ranked.slice(RefusalTally.TOP_IDS);
      const others = {
        ids: rest.length + (w.overflow.count > 0 ? 1 : 0),
        count: rest.reduce((n, [, t]) => n + t.count, 0) + w.overflow.count,
        first: Math.min(
          ...rest.map(([, t]) => t.first),
          w.overflow.count ? w.overflow.first : Infinity,
        ),
        last: Math.max(
          ...rest.map(([, t]) => t.last),
          w.overflow.count ? w.overflow.last : -Infinity,
        ),
      };
      if (others.count > 0)
        out.push({
          event_type: "proposal.rate_limited.others",
          actor: "agent",
          occurred_at: new Date(others.last),
          payload: {
            // At least this many more ids (ids past the first 1000 a minute are not told apart).
            gateway_ids: others.ids,
            count: others.count,
            first_at: new Date(others.first).toISOString(),
            last_at: new Date(others.last).toISOString(),
            window,
          },
        });
    }
    return out;
  }
}
