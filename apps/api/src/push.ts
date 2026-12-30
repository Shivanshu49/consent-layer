import { createHash } from "node:crypto";
import { Logger } from "@nestjs/common";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { AuditEntry, AuditLog } from "./audit.js";
import {
  type Db,
  OWNER_ID,
  actions,
  approvals,
  authPasskey,
  pushSubscriptions,
} from "./db.js";
import { ref } from "./ref.js";
import type { Via } from "./step-up.js";
import { vapidAuthorization, vapidPublicKey } from "./web-push.js";

/** Sends one push. The status is all the API reads back. */
export type PushTransport = (
  url: string,
  init: RequestInit,
) => Promise<{ status: number }>;

/** fetch, never following a redirect (a push service has no reason to send one). */
export const fetchTransport: PushTransport = (url, init) =>
  fetch(url, { ...init, redirect: "error" });

/** Older workers print the agent field on the lock screen. It must be fixed text. */
export interface Waiting {
  waiting: number;
  newest: { id: string; agent: "Consent Layer" } | null;
}

/**
 * Why a subscription went: the push service said it is gone (404/410), the passkey already had
 * five newer ones, another phone took over the endpoint, the passkey was removed, or you turned
 * notifications off.
 */
export type UnsubscribeReason =
  "gone" | "limit" | "moved" | "passkey_revoked" | "reset" | "user";

/** The audit event for a removed subscription: the passkey's reference, never the endpoint. */
export const unsubscribed = (
  credentialID: string,
  reason: UnsubscribeReason,
  via?: Via,
): AuditEntry => ({
  event_type: "push.unsubscribed",
  actor: via ? "user" : "system",
  payload: { credential: ref(credentialID), reason, ...via },
});

const PER_PASSKEY = 5;
const TIMEOUT_MS = 10_000;
/** At most one push per subscription in this window; the phone reads the real count anyway. */
const WINDOW_MS = 15_000;
const PENDING = eq(actions.status, "pending_approval");

/**
 * Web push to the paired phones. Every push is empty: no payload to encrypt, nothing about the
 * action leaves the machine; the phone asks `GET /push/waiting` (with its device proof) what to
 * show. Sending never changes or delays a decision.
 */
export class Push {
  private readonly log = new Logger("Push");
  private timer?: NodeJS.Timeout;
  private wakeAt = Infinity;
  private closed = false;
  /** The `applicationServerKey` the phone subscribes with, base64url. */
  readonly publicKey: string;

  constructor(
    private readonly db: Db,
    private readonly audit: AuditLog,
    private readonly vapidKey: Buffer,
    /** How long a push service keeps an undelivered push: as long as the ask can be approved. */
    private readonly ttlSec: number,
    private readonly now: () => number = Date.now,
    private readonly transport: PushTransport = fetchTransport,
  ) {
    this.publicKey = vapidPublicKey(vapidKey).toString("base64url");
  }

  /** Records a phone's endpoint (already allowed); keeps that passkey's newest five. */
  async subscribe(
    passkeyId: string,
    endpoint: string,
    via?: Via,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const credentialOf = async (id: string) =>
        (
          await tx
            .select({ credentialID: authPasskey.credentialID })
            .from(authPasskey)
            .where(eq(authPasskey.id, id))
        )[0]?.credentialID;
      const [before] = await tx
        .select({ passkeyId: pushSubscriptions.passkeyId })
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.endpoint, endpoint));
      const movedFrom =
        before && before.passkeyId !== passkeyId
          ? await credentialOf(before.passkeyId)
          : undefined;
      await tx
        .insert(pushSubscriptions)
        .values({ endpoint, passkeyId })
        .onConflictDoUpdate({
          target: pushSubscriptions.endpoint,
          set: { passkeyId, createdAt: sql`now()` },
        });
      const credential = await credentialOf(passkeyId);
      if (!credential) throw new Error("the passkey is gone");
      const keep = tx
        .select({ endpoint: pushSubscriptions.endpoint })
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.passkeyId, passkeyId))
        .orderBy(desc(pushSubscriptions.createdAt))
        .limit(PER_PASSKEY);
      const dropped = await tx
        .delete(pushSubscriptions)
        .where(
          and(
            eq(pushSubscriptions.passkeyId, passkeyId),
            notInArray(pushSubscriptions.endpoint, keep),
          ),
        )
        .returning({ endpoint: pushSubscriptions.endpoint });
      await this.audit.append(tx, [
        {
          event_type: "push.subscribed",
          actor: "user",
          payload: { credential: ref(credential), ...via },
        },
        ...dropped.map(() => unsubscribed(credential, "limit", via)),
        ...(movedFrom ? [unsubscribed(movedFrom, "moved", via)] : []),
      ]);
    });
  }

  /** Your own tap on the phone. Nothing happens if it is not this phone's endpoint. */
  async unsubscribe(passkeyId: string, endpoint: string, via?: Via) {
    await this.db.transaction(async (tx) => {
      const gone = await tx
        .delete(pushSubscriptions)
        .where(
          and(
            eq(pushSubscriptions.passkeyId, passkeyId),
            eq(pushSubscriptions.endpoint, endpoint),
          ),
        )
        .returning({ endpoint: pushSubscriptions.endpoint });
      const [passkey] = await tx
        .select({ credentialID: authPasskey.credentialID })
        .from(authPasskey)
        .where(eq(authPasskey.id, passkeyId));
      if (gone.length && passkey)
        await this.audit.append(tx, [
          unsubscribed(passkey.credentialID, "user", via),
        ]);
    });
  }

  /** Whether this passkey's subscriptions include the endpoint with this sha256 (hex). */
  async isSubscribed(
    passkeyId: string,
    endpointSha256: string,
  ): Promise<boolean> {
    const rows = await this.db
      .select({ endpoint: pushSubscriptions.endpoint })
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.passkeyId, passkeyId));
    return rows.some(
      ({ endpoint }) =>
        createHash("sha256").update(endpoint).digest("hex") === endpointSha256,
    );
  }

  private readonly warn = (err: unknown) =>
    this.log.warn(`push failed: ${err instanceof Error ? err.name : "error"}`);

  /** Called after commit. The phone that made the decision checks its own notification. */
  notify(exceptPasskeyId?: string): void {
    void this.send(false, exceptPasskeyId).catch(this.warn);
  }

  /** Recover pending sends on startup and during the minute sweep. */
  resume(): Promise<void> {
    return this.send(true);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  /** One timer for the earliest deadline. Later changes never extend a window. */
  private wake(at: number): void {
    if (this.closed || at >= this.wakeAt) return;
    clearTimeout(this.timer);
    this.wakeAt = at;
    this.timer = setTimeout(
      () => {
        this.wakeAt = Infinity;
        void this.resume().catch(this.warn);
      },
      Math.min(WINDOW_MS, at - this.now()),
    ).unref();
  }

  /**
   * Claim a push or remember one pending change in the same UPDATE. Concurrent changes
   * re-check the locked row. A timer can only claim a pending push, never start a new one.
   */
  private async send(
    onlyPending: boolean,
    exceptPasskeyId?: string,
  ): Promise<void> {
    const now = this.now();
    const { lastSentAt, pending, passkeyId, endpoint } = pushSubscriptions;
    const due = or(
      isNull(lastSentAt),
      lte(lastSentAt, new Date(now - WINDOW_MS)),
    );
    const rows = await this.db
      .update(pushSubscriptions)
      .set({
        lastSentAt: sql`case when ${due} then ${new Date(now).toISOString()}::timestamptz else ${lastSentAt} end`,
        pending: sql`not (${due})`,
      })
      .where(
        and(
          onlyPending ? eq(pending, true) : undefined,
          exceptPasskeyId ? ne(passkeyId, exceptPasskeyId) : undefined,
          inArray(
            passkeyId,
            this.db
              .select({ id: authPasskey.id })
              .from(authPasskey)
              .where(
                and(
                  isNotNull(authPasskey.activatedAt),
                  eq(authPasskey.channel, "phone"),
                ),
              ),
          ),
        ),
      )
      .returning({ endpoint, lastSentAt, pending });
    for (const row of rows) {
      if (row.pending) this.wake(row.lastSentAt!.getTime() + WINDOW_MS);
      else void this.sendOne(row.endpoint);
    }
  }

  private async sendOne(endpoint: string): Promise<void> {
    try {
      const { status } = await this.transport(endpoint, {
        method: "POST",
        headers: {
          Authorization: vapidAuthorization(
            endpoint,
            this.vapidKey,
            Date.now(),
          ),
          TTL: String(this.ttlSec),
          Urgency: "high",
        },
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (status === 404 || status === 410) await this.drop(endpoint);
      else if (status < 200 || status > 299)
        this.log.warn(`push failed: ${status}`);
    } catch (err) {
      this.warn(err);
    }
  }

  /** The push service says the subscription is gone. */
  private async drop(endpoint: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [gone] = await tx
        .delete(pushSubscriptions)
        .where(eq(pushSubscriptions.endpoint, endpoint))
        .returning({ passkeyId: pushSubscriptions.passkeyId });
      if (!gone) return;
      const [passkey] = await tx
        .select({ credentialID: authPasskey.credentialID })
        .from(authPasskey)
        .where(eq(authPasskey.id, gone.passkeyId));
      if (passkey)
        await this.audit.append(tx, [
          unsubscribed(passkey.credentialID, "gone"),
        ]);
    });
  }

  async waiting(person = OWNER_ID): Promise<Waiting> {
    // The count and the tap destination must describe the same snapshot.
    const [newest] = await this.db
      .select({
        id: actions.id,
        n: sql`count(*) over ()`.mapWith(Number),
      })
      .from(actions)
      .where(
        and(
          PENDING,
          // What this person approved already waits for somebody else.
          notExists(
            this.db
              .select({ op: approvals.op })
              .from(approvals)
              .where(
                and(
                  eq(approvals.op, "approve"),
                  eq(approvals.target, actions.id),
                  eq(approvals.userId, person),
                ),
              ),
          ),
        ),
      )
      .orderBy(desc(actions.createdAt), desc(actions.id))
      .limit(1);
    return {
      waiting: newest?.n ?? 0,
      newest: newest ? { id: newest.id, agent: "Consent Layer" } : null,
    };
  }
}
