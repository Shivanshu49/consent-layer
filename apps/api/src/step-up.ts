import { BadRequestException, ForbiddenException } from "@nestjs/common";
import {
  type AuthenticatorTransportFuture,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
} from "drizzle-orm";
import { monotonicFactory } from "ulid";
import { z } from "zod";
import type { AuditEntry, AuditLog } from "./audit.js";
import type { SessionInfo } from "./auth.js";
import { type Db, authPasskey, stepUps } from "./db.js";
import { ref } from "./enrollments.js";
import type { ApiEnv } from "./env.js";
import { TooManyRequestsError } from "./errors.js";
import { BROWSER_APPROVALS_OFF } from "./http.js";
import { FAILURES_PER_MIN, FailureTally } from "./failures.js";

/**
 * What a browser session may do only with a fresh passkey proof: every operation whose result
 * can loosen anything. Rejecting a pending revision drops the denies and limits it added (and
 * brings back delays it removed); revoking a gateway gives it limit counters of its own.
 */
export const LOOSENING_OPS = [
  "approve",
  "kill_switch_off",
  "confirm_revision",
  "confirm_gateway",
  "reject_revision",
  "revoke_gateway",
] as const;
export type LooseningOp = (typeof LOOSENING_OPS)[number];

export const STEP_UP_TTL_MS = 2 * 60_000;
/** Unanswered challenges kept per session: asking for another drops the oldest. */
export const MAX_OUTSTANDING = 5;
/** Challenges a session may ask for per minute; past that, 429 and nothing is created or dropped. */
export const CHALLENGES_PER_MIN = 10;
/** Ids that sort by creation, even within one millisecond: "oldest" is well defined. */
const nextId = monotonicFactory();

export const StepUpRequestSchema = z.strictObject({
  op: z.enum(LOOSENING_OPS),
  target: z.string().min(1).max(200),
  content_hash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});

const ProofSchema = z.strictObject({
  id: z.string().min(1).max(100),
  response: z.object({ id: z.string().min(1).max(1024) }).loose(),
});

/**
 * How an approver action was authorised, for its audit event: the approver key's Bearer token, a
 * browser session alone (reads and tightening), or a session with a passkey proof (loosening).
 */
export type Via =
  | { via: "token" }
  | { via: "session" }
  | { via: "passkey"; credential: string };

const REFUSED = "Step-up failed: confirm with your passkey again";

/**
 * Single-use passkey proofs for loosening operations. A challenge is bound to one session,
 * operation, target and (for revisions) content hash, expires after two minutes, and is used up
 * by the first attempt, right or wrong. An agent driving the signed-in browser cannot produce the
 * proof: it takes the user's authenticator with user verification.
 *
 * A session may ask for CHALLENGES_PER_MIN challenges a minute; past that it gets 429, and nothing
 * is created or dropped. Within that budget it keeps its MAX_OUTSTANDING newest unanswered ones
 * (the oldest are dropped). A correct proof is never refused. Failed proofs are counted per
 * session: the first FAILURES_PER_MIN a minute are recorded one by one, the rest get 429 and one
 * summary (by the minute sweep). Both budgets only bound database rows; they protect nothing
 * else. An agent sharing the session (in the same browser, or holding its cookie) can always keep
 * the user from confirming there, by asking or failing on purpose: availability only, it can
 * never forge a confirmation. The user's way out is a session or profile it doesn't control, the
 * approver key, or (P2.1b2) the trusted display. Eviction is per session: another session's
 * challenges are never dropped.
 */
export class StepUps {
  private readonly failures = new FailureTally();
  private readonly asked = new FailureTally();

  constructor(
    private readonly db: Db,
    private readonly audit: AuditLog,
    private readonly env: Pick<ApiEnv, "webOrigins" | "rpId"> &
      Partial<Pick<ApiEnv, "browserApprovals">>,
    private readonly now: () => number = Date.now,
  ) {}

  /** A challenge for `op` on `target`, answerable by the owner's passkeys only. */
  async begin(
    session: SessionInfo,
    request: unknown,
  ): Promise<{ id: string; options: unknown }> {
    if (this.env.browserApprovals === false)
      throw new ForbiddenException(BROWSER_APPROVALS_OFF);
    // Counted before anything else, junk included: past the budget nothing is created or evicted.
    if (
      this.asked.record(ref(session.sessionId), this.now()) > CHALLENGES_PER_MIN
    )
      throw new TooManyRequestsError(
        "Too many confirmation requests from this session; wait a minute and try again",
      );
    const parsed = StepUpRequestSchema.safeParse(request);
    if (!parsed.success)
      throw new BadRequestException(z.prettifyError(parsed.error));
    const { op, target, content_hash } = parsed.data;
    // Active passkeys only: a new one waits for the terminal (pnpm consent:enroll).
    const keys = await this.db
      .select()
      .from(authPasskey)
      .where(
        and(
          eq(authPasskey.userId, session.userId),
          isNotNull(authPasskey.activatedAt),
        ),
      );
    if (keys.length === 0)
      throw new ForbiddenException("No passkey to confirm with");
    const options = await generateAuthenticationOptions({
      rpID: this.env.rpId,
      userVerification: "required",
      timeout: STEP_UP_TTL_MS,
      allowCredentials: keys.map((k) => ({
        id: k.credentialID,
        ...(k.transports
          ? {
              transports: k.transports.split(
                ",",
              ) as AuthenticatorTransportFuture[],
            }
          : {}),
      })),
    });
    const id = nextId(this.now());
    await this.db.insert(stepUps).values({
      id,
      sessionId: session.sessionId,
      op,
      target,
      contentHash: content_hash ?? null,
      challenge: options.challenge,
      createdAt: new Date(this.now()),
      expiresAt: new Date(this.now() + STEP_UP_TTL_MS),
    });
    await this.evictOldest(session);
    return { id, options };
  }

  /**
   * Checks and uses up a proof for exactly this operation. Returns which passkey gave it; throws
   * 403 otherwise (recorded as `auth.step_up.failed`), or 429 once this session has failed
   * FAILURES_PER_MIN times this minute (summarised instead).
   */
  async verify(
    session: SessionInfo,
    proof: unknown,
    op: LooseningOp,
    target: string,
    contentHash?: string,
  ): Promise<{ credential: string }> {
    const fail = async (reason: string): Promise<never> => {
      const count = this.failures.record(ref(session.sessionId), this.now());
      if (count > FAILURES_PER_MIN)
        throw new TooManyRequestsError(
          "Too many failed confirmations; wait a minute and try again",
        );
      await this.audit.appendNow([
        {
          event_type: "auth.step_up.failed",
          actor: "user",
          payload: { op, target, reason },
        },
      ]);
      throw new ForbiddenException(REFUSED);
    };
    const parsed = ProofSchema.safeParse(proof);
    if (!parsed.success) return fail("no proof");
    const at = new Date(this.now());
    // Used up first, whatever follows: one challenge, one attempt, even at the wrong target.
    const [challenge] = await this.db
      .update(stepUps)
      .set({ consumedAt: at })
      .where(
        and(
          eq(stepUps.id, parsed.data.id),
          eq(stepUps.sessionId, session.sessionId),
          isNull(stepUps.consumedAt),
          gt(stepUps.expiresAt, at),
        ),
      )
      .returning();
    if (!challenge) return fail("no usable challenge");
    if (
      challenge.op !== op ||
      challenge.target !== target ||
      challenge.contentHash !== (contentHash ?? null)
    )
      return fail("challenge for another operation");
    const [key] = await this.db
      .select()
      .from(authPasskey)
      .where(
        and(
          eq(authPasskey.userId, session.userId),
          eq(authPasskey.credentialID, parsed.data.response.id),
          isNotNull(authPasskey.activatedAt),
        ),
      );
    if (!key) return fail("unknown passkey");
    const result = await verifyAuthenticationResponse({
      response: parsed.data.response as unknown as Parameters<
        typeof verifyAuthenticationResponse
      >[0]["response"],
      expectedChallenge: challenge.challenge,
      expectedOrigin: [...this.env.webOrigins],
      expectedRPID: this.env.rpId,
      requireUserVerification: true,
      credential: {
        id: key.credentialID,
        publicKey: new Uint8Array(Buffer.from(key.publicKey, "base64")),
        counter: key.counter,
      },
    }).catch(() => null);
    if (!result?.verified) return fail("signature");
    await this.db
      .update(authPasskey)
      .set({ counter: result.authenticationInfo.newCounter })
      .where(eq(authPasskey.id, key.id));
    return { credential: ref(key.credentialID) };
  }

  /** Keeps the session's MAX_OUTSTANDING newest unanswered challenges; deletes the rest. */
  private async evictOldest(session: SessionInfo): Promise<void> {
    const open = await this.db
      .select({ id: stepUps.id })
      .from(stepUps)
      .where(
        and(
          eq(stepUps.sessionId, session.sessionId),
          isNull(stepUps.consumedAt),
          gt(stepUps.expiresAt, new Date(this.now())),
        ),
      )
      .orderBy(desc(stepUps.id));
    const evicted = open.slice(MAX_OUTSTANDING).map((r) => r.id);
    if (evicted.length)
      await this.db.delete(stepUps).where(inArray(stepUps.id, evicted));
  }

  /** The minute sweep: used and expired challenges are deleted. Returns how many. */
  async sweep(): Promise<number> {
    const gone = await this.db
      .delete(stepUps)
      .where(
        or(
          isNotNull(stepUps.consumedAt),
          lte(stepUps.expiresAt, new Date(this.now())),
        ),
      )
      .returning({ id: stepUps.id });
    return gone.length;
  }

  /**
   * The minute sweep (and shutdown, with `all`): one `auth.step_up.failures` summary per session
   * and minute that went past FAILURES_PER_MIN, for the failures not recorded one by one.
   */
  async flush(all = false): Promise<void> {
    // Challenge requests need no record (the challenges are in the database): just the memory.
    this.asked.drain(this.now(), all);
    const entries: AuditEntry[] = this.failures
      .drain(this.now(), all)
      .filter((f) => f.count > FAILURES_PER_MIN)
      .map(({ key, ...f }) => ({
        event_type: "auth.step_up.failures",
        actor: "user",
        occurred_at: new Date(f.last_at),
        payload: { session: key, ...f, recorded: FAILURES_PER_MIN },
      }));
    if (entries.length) await this.audit.appendNow(entries);
  }
}
