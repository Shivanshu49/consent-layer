import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, gt, isNotNull, isNull, notExists } from "drizzle-orm";
import { ulid } from "ulid";
import type { AuditEntry, AuditLog } from "./audit.js";
import { type Db, authPasskey, authSession, enrollmentCodes } from "./db.js";
import { ConflictError, NotFoundError } from "./errors.js";
import { providerName } from "./passkey-providers.js";
import type { Via } from "./step-up.js";

/** How long an enrolment link works. */
export const ENROLLMENT_TTL_MS = 10 * 60_000;
/** How long the enrolment page has to finish the passkey ceremony once it opened the link. */
export const HANDLE_TTL_MS = 5 * 60_000;
/** How long a new passkey waits for the terminal to activate it before it is deleted. */
export const ACTIVATE_WITHIN_MS = 10 * 60_000;
/** Codes and handles: 256 random bits, base64url. */
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const secret = () => randomBytes(32).toString("base64url");

export const ENROLLMENT_REFUSED =
  "This enrolment link is invalid, used or expired. Run pnpm consent:enroll for a new one.";

const hashOf = (code: string) =>
  createHash("sha256").update(code).digest("hex");

type PasskeyRow = typeof authPasskey.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** A passkey as the terminal shows it: never its public key or full credential id. */
function describePasskey(p: PasskeyRow) {
  return {
    id: p.id,
    credential: ref(p.credentialID),
    name: p.name ?? null,
    aaguid: p.aaguid ?? null,
    provider: providerName(p.aaguid),
    device_type: p.deviceType,
    backed_up: p.backedUp,
    transports: p.transports ? p.transports.split(",").filter(Boolean) : [],
    created_at: p.createdAt?.toISOString() ?? null,
    activated_at: p.activatedAt?.toISOString() ?? null,
  };
}
export type PasskeyView = ReturnType<typeof describePasskey>;

/** What `pnpm consent:enroll` sees while it waits. */
export type EnrollmentStatus =
  | { status: "waiting"; expires_at: string }
  | { status: "registered"; activate_by: string; passkey: PasskeyView }
  | { status: "active"; passkey: PasskeyView }
  | { status: "removed" | "expired" | "void" };

/** Postgres refused a duplicate (23505), as Drizzle wraps it. */
const uniqueViolation = (err: unknown): boolean =>
  typeof err === "object" &&
  err !== null &&
  ((err as { code?: unknown }).code === "23505" ||
    uniqueViolation((err as { cause?: unknown }).cause));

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
  async issue(
    via?: Via,
  ): Promise<{ id: string; code: string; expires_at: string }> {
    const id = ulid(this.now());
    const code = secret();
    const createdAt = new Date(this.now());
    const expiresAt = new Date(this.now() + ENROLLMENT_TTL_MS);
    await this.db.transaction(async (tx) => {
      await tx
        .insert(enrollmentCodes)
        .values({ id, codeHash: hashOf(code), createdAt, expiresAt });
      await this.audit.append(tx, [
        {
          event_type: "auth.enrollment.issued",
          actor: "user",
          payload: { expires_at: expiresAt.toISOString(), ...via },
        },
      ]);
    });
    return { id, code, expires_at: expiresAt.toISOString() };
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
   * Uses the handle up, at most once, recording which passkey it added: that passkey stays
   * inactive until the terminal activates it, within ten minutes. False if the handle is
   * unknown, used or expired (two ceremonies racing with one handle get one passkey), or if the
   * credential id is not new: a passkey already has it, or another enrolment claimed it (unique).
   * So an enrolment's credential id is always the passkey that enrolment inserted, and the
   * terminal never reports someone else's passkey as the one it just activated.
   */
  async consume(
    handle: unknown,
    credentialId: string,
    aaguid: string | undefined,
  ): Promise<boolean> {
    if (typeof handle !== "string" || !SECRET.test(handle)) return false;
    return (
      this.db
        .transaction(async (tx) => {
          const used = await tx
            .update(enrollmentCodes)
            .set({
              consumedAt: new Date(this.now()),
              credentialId,
              activateBy: new Date(this.now() + ACTIVATE_WITHIN_MS),
            })
            .where(
              and(
                this.usable(handle),
                notExists(
                  tx
                    .select({ id: authPasskey.id })
                    .from(authPasskey)
                    .where(eq(authPasskey.credentialID, credentialId)),
                ),
              ),
            )
            .returning({ codeHash: enrollmentCodes.codeHash });
          if (used.length === 0) return false;
          await this.audit.append(tx, [
            {
              event_type: "auth.enrollment.redeemed",
              actor: "user",
              payload: {
                method: "passkey",
                credential: ref(credentialId),
                aaguid: aaguid ?? null,
                provider: providerName(aaguid),
              },
            },
          ]);
          return true;
        })
        // Another enrolment holds this credential id (the unique constraint): not a new passkey.
        .catch((err: unknown) => {
          if (uniqueViolation(err)) return false;
          throw err;
        })
    );
  }

  /** True only for a passkey the terminal has activated. */
  async isActive(credentialId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: authPasskey.id })
      .from(authPasskey)
      .where(
        and(
          eq(authPasskey.credentialID, credentialId),
          isNotNull(authPasskey.activatedAt),
        ),
      );
    return row !== undefined;
  }

  /** For the waiting terminal: has a passkey been added with this link, and is it active? */
  async status(id: string): Promise<EnrollmentStatus> {
    const [row] = await this.db
      .select()
      .from(enrollmentCodes)
      .where(eq(enrollmentCodes.id, id));
    if (!row) throw new NotFoundError(`No enrolment ${id}`);
    const now = this.now();
    if (!row.credentialId) {
      if (row.consumedAt) return { status: "void" };
      const until = Math.max(
        row.expiresAt.getTime(),
        row.handleExpiresAt?.getTime() ?? 0,
      );
      return until > now
        ? { status: "waiting", expires_at: new Date(until).toISOString() }
        : { status: "expired" };
    }
    const [passkey] = await this.db
      .select()
      .from(authPasskey)
      .where(eq(authPasskey.credentialID, row.credentialId));
    if (passkey?.activatedAt)
      return { status: "active", passkey: describePasskey(passkey) };
    // Discarded, revoked or reset clear activateBy.
    if (!row.activateBy) return { status: "removed" };
    if (row.activateBy.getTime() <= now) return { status: "expired" };
    // The handle is spent a moment before Better Auth stores the passkey.
    if (!passkey)
      return { status: "waiting", expires_at: row.activateBy.toISOString() };
    return {
      status: "registered",
      activate_by: row.activateBy.toISOString(),
      passkey: describePasskey(passkey),
    };
  }

  /** The terminal said yes: the passkey this link added can now sign in and confirm. */
  async activate(id: string, via?: Via): Promise<PasskeyView> {
    return this.db.transaction(async (tx) => {
      const passkey = await this.pending(tx, id);
      const [active] = await tx
        .update(authPasskey)
        .set({ activatedAt: new Date(this.now()) })
        .where(
          and(eq(authPasskey.id, passkey.id), isNull(authPasskey.activatedAt)),
        )
        .returning();
      if (!active) throw new ConflictError("This passkey is already active");
      await this.audit.append(tx, [
        this.passkeyEvent("auth.passkey.activated", active, via),
      ]);
      return describePasskey(active);
    });
  }

  /** The terminal said no: the passkey this link added is deleted. */
  async discard(id: string, via?: Via): Promise<PasskeyView> {
    return this.db.transaction(async (tx) => {
      const passkey = await this.pending(tx, id);
      await tx.delete(authPasskey).where(eq(authPasskey.id, passkey.id));
      await tx
        .update(enrollmentCodes)
        .set({ activateBy: null })
        .where(eq(enrollmentCodes.id, id));
      await this.audit.append(tx, [
        this.passkeyEvent("auth.passkey.discarded", passkey, via),
      ]);
      return describePasskey(passkey);
    });
  }

  /** Every passkey, active or waiting, newest first (the approver key's holder only). */
  async list(): Promise<PasskeyView[]> {
    const rows = await this.db
      .select()
      .from(authPasskey)
      .orderBy(desc(authPasskey.createdAt));
    return rows.map(describePasskey);
  }

  /**
   * Removes one passkey and ends every session (a session does not record which passkey opened
   * it, so any of them could be this one's).
   */
  async revoke(
    passkeyId: string,
    via?: Via,
  ): Promise<{ passkey: PasskeyView; sessions: number }> {
    return this.db.transaction(async (tx) => {
      const [gone] = await tx
        .delete(authPasskey)
        .where(eq(authPasskey.id, passkeyId))
        .returning();
      if (!gone) throw new NotFoundError(`No passkey ${passkeyId}`);
      const sessions = await tx
        .delete(authSession)
        .returning({ id: authSession.id });
      await tx
        .update(enrollmentCodes)
        .set({ activateBy: null })
        .where(eq(enrollmentCodes.credentialId, gone.credentialID));
      await this.audit.append(tx, [
        this.passkeyEvent("auth.passkey.revoked", gone, via, {
          sessions: sessions.length,
        }),
      ]);
      return { passkey: describePasskey(gone), sessions: sessions.length };
    });
  }

  /**
   * The minute sweep: inactive passkeys whose ten minutes are over are deleted, and so is any
   * inactive passkey no enrolment is waiting for (one added before activation existed).
   */
  async sweep(): Promise<number> {
    const now = new Date(this.now());
    const gone = await this.db.transaction(async (tx) => {
      const rows = await tx
        .delete(authPasskey)
        .where(
          and(
            isNull(authPasskey.activatedAt),
            notExists(
              tx
                .select({ id: enrollmentCodes.codeHash })
                .from(enrollmentCodes)
                .where(
                  and(
                    eq(enrollmentCodes.credentialId, authPasskey.credentialID),
                    gt(enrollmentCodes.activateBy, now),
                  ),
                ),
            ),
          ),
        )
        .returning();
      await this.audit.append(
        tx,
        rows.map((p) => ({
          ...this.passkeyEvent("auth.passkey.expired", p),
          actor: "system" as const,
        })),
      );
      return rows;
    });
    return gone.length;
  }

  /** The inactive passkey this enrolment added, while it may still be activated. */
  private async pending(tx: Tx, id: string): Promise<PasskeyRow> {
    const [row] = await tx
      .select()
      .from(enrollmentCodes)
      .where(eq(enrollmentCodes.id, id))
      .for("update");
    if (!row) throw new NotFoundError(`No enrolment ${id}`);
    if (!row.credentialId)
      throw new ConflictError("No passkey has been added with this link yet");
    if (!row.activateBy || row.activateBy <= new Date(this.now()))
      throw new ConflictError(
        "Too late: a new passkey must be activated within ten minutes. Run pnpm consent:enroll again.",
      );
    const [passkey] = await tx
      .select()
      .from(authPasskey)
      .where(
        and(
          eq(authPasskey.credentialID, row.credentialId),
          isNull(authPasskey.activatedAt),
        ),
      )
      .for("update");
    if (!passkey)
      throw new ConflictError("This link's passkey is gone or already active");
    return passkey;
  }

  private passkeyEvent(
    type: string,
    p: PasskeyRow,
    via?: Via,
    extra: Record<string, unknown> = {},
  ): AuditEntry {
    return {
      event_type: type,
      actor: "user",
      payload: {
        credential: ref(p.credentialID),
        aaguid: p.aaguid ?? null,
        provider: providerName(p.aaguid),
        ...extra,
        ...via,
      },
    };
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
      await tx
        .update(enrollmentCodes)
        .set({ activateBy: null })
        .where(isNotNull(enrollmentCodes.activateBy));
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
