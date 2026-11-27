import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull } from "drizzle-orm";
import type { AuditLog } from "./audit.js";
import { type Db, authPasskey, authSession, enrollmentCodes } from "./db.js";
import type { Via } from "./step-up.js";

/** How long an enrolment link works. */
export const ENROLLMENT_TTL_MS = 10 * 60_000;
/** How long the enrolment page has to finish the passkey ceremony once it opened the link. */
export const HANDLE_TTL_MS = 5 * 60_000;
/** Codes and handles: 256 random bits, base64url. */
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const secret = () => randomBytes(32).toString("base64url");

export const ENROLLMENT_REFUSED =
  "This enrolment link is invalid, used or expired. Run pnpm consent:enroll for a new one.";

const hashOf = (code: string) =>
  createHash("sha256").update(code).digest("hex");

/** A short, stable reference for the audit log (a passkey, a session): never the id itself. */
export const ref = (id: string) => hashOf(id).slice(0, 16);

/**
 * One-time enrolment codes. Only the approver key's holder can get one (POST /enrollments takes an
 * approver Bearer token, never a session), and every new credential needs one, so neither an agent
 * on localhost nor one driving a signed-in browser can add its own passkey.
 *
 * The code never reaches Better Auth: the enrolment page trades it (POST /enrollments/redeem) for a
 * handle valid five minutes, and the passkey ceremony carries the handle as its `context`, which
 * Better Auth sends in a query string and keeps in plain text until the ceremony ends.
 */
export class Enrollments {
  constructor(
    private readonly db: Db,
    private readonly audit: AuditLog,
    private readonly now: () => number = Date.now,
  ) {}

  /** A new code: 256 random bits, base64url. Only its sha256 is stored. */
  async issue(via?: Via): Promise<{ code: string; expires_at: string }> {
    const code = secret();
    const createdAt = new Date(this.now());
    const expiresAt = new Date(this.now() + ENROLLMENT_TTL_MS);
    await this.db.transaction(async (tx) => {
      await tx
        .insert(enrollmentCodes)
        .values({ codeHash: hashOf(code), createdAt, expiresAt });
      await this.audit.append(tx, [
        {
          event_type: "auth.enrollment.issued",
          actor: "user",
          payload: { expires_at: expiresAt.toISOString(), ...via },
        },
      ]);
    });
    return { code, expires_at: expiresAt.toISOString() };
  }

  /**
   * Trades an unused, unexpired code for a handle (once: the code is spent). Null if the code is
   * unknown, already traded, used or expired.
   */
  async exchange(
    code: string,
  ): Promise<{ handle: string; expires_at: string } | null> {
    if (!SECRET.test(code)) return null;
    const at = new Date(this.now());
    const handle = secret();
    const handleExpiresAt = new Date(this.now() + HANDLE_TTL_MS);
    return this.db.transaction(async (tx) => {
      const opened = await tx
        .update(enrollmentCodes)
        .set({
          redeemedAt: at,
          handleHash: hashOf(handle),
          handleExpiresAt,
        })
        .where(
          and(
            eq(enrollmentCodes.codeHash, hashOf(code)),
            isNull(enrollmentCodes.redeemedAt),
            isNull(enrollmentCodes.consumedAt),
            gt(enrollmentCodes.expiresAt, at),
          ),
        )
        .returning({ codeHash: enrollmentCodes.codeHash });
      if (opened.length === 0) return null;
      await this.audit.append(tx, [
        {
          event_type: "auth.enrollment.opened",
          actor: "user",
          payload: { handle_expires_at: handleExpiresAt.toISOString() },
        },
      ]);
      return { handle, expires_at: handleExpiresAt.toISOString() };
    });
  }

  /** An unused, unexpired handle. Does not use it up. */
  async isValid(handle: unknown): Promise<boolean> {
    if (typeof handle !== "string" || !SECRET.test(handle)) return false;
    const [row] = await this.db
      .select({ codeHash: enrollmentCodes.codeHash })
      .from(enrollmentCodes)
      .where(this.usable(handle));
    return row !== undefined;
  }

  /**
   * Uses the handle up, at most once, recording which credential it added. False if it is
   * unknown, used or expired: two ceremonies racing with one handle get one credential.
   */
  async consume(handle: unknown, credential: string): Promise<boolean> {
    if (typeof handle !== "string" || !SECRET.test(handle)) return false;
    return this.db.transaction(async (tx) => {
      const used = await tx
        .update(enrollmentCodes)
        .set({ consumedAt: new Date(this.now()) })
        .where(this.usable(handle))
        .returning({ codeHash: enrollmentCodes.codeHash });
      if (used.length === 0) return false;
      await this.audit.append(tx, [
        {
          event_type: "auth.enrollment.redeemed",
          actor: "user",
          payload: { method: "passkey", credential },
        },
      ]);
      return true;
    });
  }

  /** Recovery: removes every passkey and session and voids unused codes. */
  async reset(via?: Via): Promise<{ sessions: number; passkeys: number }> {
    return this.db.transaction(async (tx) => {
      const sessions = await tx
        .delete(authSession)
        .returning({ id: authSession.id });
      const passkeys = await tx
        .delete(authPasskey)
        .returning({ id: authPasskey.id });
      await tx
        .update(enrollmentCodes)
        .set({ consumedAt: new Date(this.now()) })
        .where(isNull(enrollmentCodes.consumedAt));
      const counts = { sessions: sessions.length, passkeys: passkeys.length };
      await this.audit.append(tx, [
        {
          event_type: "auth.reset",
          actor: "user",
          payload: { ...counts, ...via },
        },
      ]);
      return counts;
    });
  }

  private usable(handle: string) {
    return and(
      eq(enrollmentCodes.handleHash, hashOf(handle)),
      isNull(enrollmentCodes.consumedAt),
      gt(enrollmentCodes.handleExpiresAt, new Date(this.now())),
    );
  }
}
