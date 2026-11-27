import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull } from "drizzle-orm";
import type { AuditLog } from "./audit.js";
import { type Db, authPasskey, authSession, enrollmentCodes } from "./db.js";
import type { Via } from "./step-up.js";

/** How long an enrolment link works. */
export const ENROLLMENT_TTL_MS = 10 * 60_000;
const CODE = /^[A-Za-z0-9_-]{43}$/;

const hashOf = (code: string) =>
  createHash("sha256").update(code).digest("hex");

/** A short, stable reference to a passkey for the audit log: never the credential id itself. */
export const credentialRef = (credentialId: string) =>
  hashOf(credentialId).slice(0, 16);

/**
 * One-time enrolment codes. Only the approver key's holder can get one (POST /enrollments takes an
 * approver Bearer token, never a session), and every new credential needs one, so neither an agent
 * on localhost nor one driving a signed-in browser can add its own passkey.
 */
export class Enrollments {
  constructor(
    private readonly db: Db,
    private readonly audit: AuditLog,
    private readonly now: () => number = Date.now,
  ) {}

  /** A new code: 256 random bits, base64url. Only its sha256 is stored. */
  async issue(via?: Via): Promise<{ code: string; expires_at: string }> {
    const code = randomBytes(32).toString("base64url");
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

  /** Unused and unexpired. Does not use the code up. */
  async isValid(code: unknown): Promise<boolean> {
    if (typeof code !== "string" || !CODE.test(code)) return false;
    const [row] = await this.db
      .select({ codeHash: enrollmentCodes.codeHash })
      .from(enrollmentCodes)
      .where(this.usable(code));
    return row !== undefined;
  }

  /**
   * Uses the code up, at most once, recording which credential it added. False if it is
   * unknown, used or expired: two ceremonies racing with one code get one credential.
   */
  async consume(code: unknown, credential: string): Promise<boolean> {
    if (typeof code !== "string" || !CODE.test(code)) return false;
    return this.db.transaction(async (tx) => {
      const used = await tx
        .update(enrollmentCodes)
        .set({ consumedAt: new Date(this.now()) })
        .where(this.usable(code))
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

  private usable(code: string) {
    return and(
      eq(enrollmentCodes.codeHash, hashOf(code)),
      isNull(enrollmentCodes.consumedAt),
      gt(enrollmentCodes.expiresAt, new Date(this.now())),
    );
  }
}
