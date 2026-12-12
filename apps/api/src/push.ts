import { createHash } from "node:crypto";
import { forTerminal } from "@consent-layer/core";
import { Logger } from "@nestjs/common";
import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { AuditEntry, AuditLog } from "./audit.js";
import { type Db, actions, authPasskey, pushSubscriptions } from "./db.js";
import { ref } from "./enrollments.js";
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

/**
 * What the phone's notification says: how many are waiting and the newest one's agent (its id
 * only to open it). Never the action: the lock screen shows the count and the agent.
 */
export interface Waiting {
  waiting: number;
  newest: { id: string; agent: string } | null;
}

/**
 * Why a subscription went: the push service said it is gone (404/410), the passkey already had
 * five newer ones, another phone took over the endpoint, or the passkey was removed.
 */
export type UnsubscribeReason =
  "gone" | "limit" | "moved" | "passkey_revoked" | "reset";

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

  /** A new ask is waiting: tell every active phone, in the background. Never throws. */
  notify(): void {
    this.send().catch((err: unknown) =>
      this.log.warn(
        `push failed: ${err instanceof Error ? err.name : "error"}`,
      ),
    );
  }

  /**
   * Claims, in one statement, every active phone subscription not pushed to in the last 15 s, and
   * pushes to those. Two notifies at once can never both claim one: the second re-checks the row.
   */
  private async send(): Promise<void> {
    const now = this.now();
    const due = await this.db
      .update(pushSubscriptions)
      .set({ lastSentAt: new Date(now) })
      .where(
        and(
          or(
            isNull(pushSubscriptions.lastSentAt),
            lte(pushSubscriptions.lastSentAt, new Date(now - WINDOW_MS)),
          ),
          inArray(
            pushSubscriptions.passkeyId,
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
      .returning({ endpoint: pushSubscriptions.endpoint });
    await Promise.allSettled(due.map(({ endpoint }) => this.sendOne(endpoint)));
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
      this.log.warn(
        `push failed: ${err instanceof Error ? err.name : "error"}`,
      );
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

  async waiting(): Promise<Waiting> {
    const [total] = await this.db
      .select({ n: count() })
      .from(actions)
      .where(PENDING);
    const [newest] = await this.db
      .select({ id: actions.id, agent: actions.agent })
      .from(actions)
      .where(PENDING)
      .orderBy(desc(actions.createdAt), desc(actions.id))
      .limit(1);
    return {
      waiting: total?.n ?? 0,
      newest: newest
        ? { id: newest.id, agent: forTerminal(newest.agent, 60) }
        : null,
    };
  }
}
