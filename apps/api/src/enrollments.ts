import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  PAIRING_TTL_MS,
  normalizePairingCode,
  pairingCode,
  pairingInput,
  consentCommand,
} from "@consent-layer/core";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { ulid } from "ulid";
import type { AuditEntry, AuditLog } from "./audit.js";
import {
  type Db,
  OWNER_ID,
  authPasskey,
  authPassword,
  authSession,
  enrollmentCodes,
  members,
  pushSubscriptions,
} from "./db.js";
import { parseDevicePublicKey } from "./device.js";
import { ConflictError, NotFoundError } from "./errors.js";
import { ref } from "./ref.js";
import { providerName } from "./passkey-providers.js";
import { PASSWORD_ID } from "./password.js";
import type { LooseningOp, Via } from "./step-up.js";
import { mayDecide } from "./team.service.js";

/** How long an enrolment link works. */
export const ENROLLMENT_TTL_MS = 10 * 60_000;
/** How long the enrolment page has to finish the passkey ceremony once it opened the link. */
export const HANDLE_TTL_MS = 5 * 60_000;
/** How long a new passkey waits for the terminal to activate it before it is deleted. */
export const ACTIVATE_WITHIN_MS = 10 * 60_000;
/** How long expired unconsumed enrolment links stay around so `status` can report `expired`. */
const ENROLLMENT_RETENTION_MS = 24 * 60 * 60_000;
/** Codes and handles: 256 random bits, base64url. */
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const secret = () => randomBytes(32).toString("base64url");

export const ENROLLMENT_REFUSED = `This enrolment link is invalid, used or expired. Run ${consentCommand("enroll")} for a new one.`;
/** Wrong pairing codes allowed: the third cancels the pairing and deletes the new passkey. */
export const PAIRING_ATTEMPTS = 3;
const PHONE_LINK =
  "This is a phone pairing link. Scan the QR code in your terminal with your phone.";
const DESKTOP_LINK = `This link adds a passkey on a computer. Open it in your computer's browser, or run ${consentCommand("enroll --phone")} to pair a phone.`;
const PAIRING_MISMATCH =
  "That code doesn't match. Check your phone and type it again.";
const PAIRING_CANCELLED = `Three wrong codes: the pairing was cancelled and the new passkey deleted. Run ${consentCommand("enroll --phone")} again.`;
const PAIRING_EXPIRED = `The pairing code expired, so the new passkey was deleted. Run ${consentCommand("enroll --phone")} again.`;

export type Channel = "desktop" | "phone";

const hashOf = (code: string) =>
  createHash("sha256").update(code).digest("hex");

type PasskeyRow = typeof authPasskey.$inferSelect;
type EnrollmentRow = typeof enrollmentCodes.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// Activation takes the exclusive lock. A terminal decision must commit before it or see the new phone.
const PAIRING_LOCK = 0x434c0004;

/** Whether the owner decides on their phone. The other people always do. */
export async function phoneRequired(db: Db | Tx): Promise<boolean> {
  const [phone] = await db
    .select({ id: authPasskey.id })
    .from(authPasskey)
    .where(
      and(
        eq(authPasskey.userId, OWNER_ID),
        eq(authPasskey.channel, "phone"),
        isNotNull(authPasskey.activatedAt),
      ),
    )
    .limit(1);
  return Boolean(phone);
}

/** In the transaction of every loosening change. A member's role is read again there. */
export async function requireTrustedDisplay(
  tx: Tx,
  via: Via | undefined,
  op: LooseningOp,
) {
  if (via?.via === "passkey") {
    if (via.person && !(await mayDecide(tx, via.person, op)))
      throw new ForbiddenException("Your role in the team cannot do this.");
    return;
  }
  if (via?.via !== "token")
    throw new ForbiddenException("A trusted display is required.");
  await tx.execute(sql`select pg_advisory_xact_lock_shared(${PAIRING_LOCK})`);
  if (await phoneRequired(tx))
    throw new ForbiddenException({
      code: "PHONE_REQUIRED",
      message: "Open Consent Layer on your paired phone to make this change.",
    });
}

/** The fingerprint of the device key a phone enrolment holds (null for a desktop one). */
const enrolmentDevice = (row: EnrollmentRow) =>
  row.devicePublicKey
    ? (parseDevicePublicKey(row.devicePublicKey)?.fingerprint ?? null)
    : null;

const sameHash = (a: string, b: string | null) =>
  b !== null &&
  a.length === b.length &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * A passkey as the terminal shows it: never its public key or full credential id. A phone's
 * passkey gets its channel and device key at activation; until then they come from its enrolment.
 */
function describePasskey(p: PasskeyRow, enrolment?: EnrollmentRow) {
  const paired = p.deviceKeyFingerprint !== null;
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
    channel: (paired
      ? p.channel
      : (enrolment?.channel ?? p.channel)) as Channel,
    device_key: paired
      ? p.deviceKeyFingerprint
      : enrolment
        ? enrolmentDevice(enrolment)
        : null,
  };
}
export type PasskeyView = ReturnType<typeof describePasskey> & {
  /** Whose it is, if it is not the owner's. */
  person?: string;
};

/** For an audit event: whose passkey or link, unless it is the owner's. */
const memberOf = (userId: string) =>
  userId === OWNER_ID ? {} : { member: userId };

/** The password's line in the list of passkeys. */
const describePassword = (createdAt: Date): PasskeyView => ({
  id: PASSWORD_ID,
  credential: PASSWORD_ID,
  name: null,
  aaguid: null,
  provider: "password and code",
  device_type: "password",
  backed_up: false,
  transports: [],
  created_at: createdAt.toISOString(),
  activated_at: createdAt.toISOString(),
  channel: "desktop",
  device_key: null,
});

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
    channel: Channel = "desktop",
    userId = OWNER_ID,
  ): Promise<{ id: string; code: string; expires_at: string }> {
    const id = ulid(this.now());
    const code = secret();
    const createdAt = new Date(this.now());
    const expiresAt = new Date(this.now() + ENROLLMENT_TTL_MS);
    await this.db.transaction(async (tx) => {
      if (userId !== OWNER_ID) {
        // Locked: whoever is removed meanwhile has no link that stays.
        const [member] = await tx
          .select({ role: members.role })
          .from(members)
          .where(and(eq(members.id, userId), isNull(members.removedAt)))
          .for("share");
        if (!member) throw new NotFoundError("Nobody in the team has this id.");
        if (channel === "phone" && member.role === "auditor")
          throw new ConflictError(
            "An auditor only reads, on a computer. Give the person another role first, or leave out --phone.",
          );
      }
      await tx.insert(enrollmentCodes).values({
        ...{ id, codeHash: hashOf(code), createdAt, expiresAt },
        ...{ channel, userId },
      });
      await this.audit.append(tx, [
        {
          event_type: "auth.enrollment.issued",
          actor: "user",
          payload: {
            expires_at: expiresAt.toISOString(),
            channel,
            ...memberOf(userId),
            ...via,
          },
        },
      ]);
    });
    return { id, code, expires_at: expiresAt.toISOString() };
  }

  /**
   * Trades an unused, unexpired code for a handle (once: the code is spent). Null if the code is
   * unknown, already traded, used or expired. A phone's code needs the phone's device key and also
   * answers with a one-time pairing token (5 minutes): the phone shows the code made from the token
   * and its key, and only that code's hash is kept. A phone code without a key, or a computer's
   * code with one, is refused (400) and not spent.
   */
  async exchange(
    code: string,
    deviceKey?: string,
  ): Promise<{
    handle: string;
    expires_at: string;
    pairing_token?: string;
    pairing_expires_at?: string;
  } | null> {
    if (!SECRET.test(code)) return null;
    const at = new Date(this.now());
    const handle = secret();
    const handleExpiresAt = new Date(this.now() + HANDLE_TTL_MS);
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(enrollmentCodes)
        .where(
          and(
            eq(enrollmentCodes.codeHash, hashOf(code)),
            isNull(enrollmentCodes.redeemedAt),
            isNull(enrollmentCodes.consumedAt),
            gt(enrollmentCodes.expiresAt, at),
          ),
        )
        .for("update");
      if (!row) return null;
      const device =
        deviceKey === undefined ? null : parseDevicePublicKey(deviceKey);
      if (row.channel === "phone" && !device)
        throw new BadRequestException({
          message: PHONE_LINK,
          code: "PHONE_LINK",
        });
      if (row.channel === "desktop" && deviceKey !== undefined)
        throw new BadRequestException({
          message: DESKTOP_LINK,
          code: "DESKTOP_LINK",
        });
      const token = device ? secret() : undefined;
      const pairingExpiresAt = device
        ? new Date(this.now() + PAIRING_TTL_MS)
        : null;
      await tx
        .update(enrollmentCodes)
        .set({
          redeemedAt: at,
          handleHash: hashOf(handle),
          handleExpiresAt,
          ...(device && token
            ? {
                devicePublicKey: device.spki.toString("base64url"),
                pairingCodeHash: hashOf(
                  normalizePairingCode(
                    pairingCode(
                      hashOf(
                        pairingInput({
                          token,
                          fingerprint: device.fingerprint,
                        }),
                      ),
                    ),
                  ),
                ),
                pairingExpiresAt,
              }
            : {}),
        })
        .where(eq(enrollmentCodes.codeHash, row.codeHash));
      await this.audit.append(tx, [
        {
          event_type: "auth.enrollment.opened",
          actor: "user",
          payload: {
            handle_expires_at: handleExpiresAt.toISOString(),
            channel: row.channel,
            ...(device ? { device: ref(device.fingerprint) } : {}),
            ...memberOf(row.userId),
          },
        },
      ]);
      return {
        handle,
        expires_at: handleExpiresAt.toISOString(),
        ...(token && pairingExpiresAt
          ? {
              pairing_token: token,
              pairing_expires_at: pairingExpiresAt.toISOString(),
            }
          : {}),
      };
    });
  }

  /** Whose passkey an unused, unexpired handle adds, or null. Does not use it up. */
  async userFor(
    handle: unknown,
  ): Promise<{ id: string; name: string; displayName: string } | null> {
    if (typeof handle !== "string" || !SECRET.test(handle)) return null;
    const [row] = await this.db
      .select({
        id: enrollmentCodes.userId,
        name: members.email,
        displayName: members.name,
      })
      .from(enrollmentCodes)
      .leftJoin(members, eq(members.id, enrollmentCodes.userId))
      .where(this.usable(handle));
    return (
      (row && {
        id: row.id,
        name: row.name ?? "owner",
        displayName: row.displayName ?? "Owner",
      }) ??
      null
    );
  }

  /**
   * Uses the handle up, at most once, recording which passkey it added: that passkey stays
   * inactive until the terminal activates it, within ten minutes. Returns whose it is, or null if the handle is
   * unknown, used or expired (two ceremonies racing with one handle get one passkey), or if the
   * credential id is not new: a passkey already has it, or another enrolment claimed it (unique).
   * So an enrolment's credential id is always the passkey that enrolment inserted, and the
   * terminal never reports someone else's passkey as the one it just activated.
   */
  async consume(
    handle: unknown,
    credentialId: string,
    aaguid: string | undefined,
  ): Promise<string | null> {
    if (typeof handle !== "string" || !SECRET.test(handle)) return null;
    return (
      this.db
        .transaction(async (tx) => {
          const [used] = await tx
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
            .returning({ userId: enrollmentCodes.userId });
          if (!used) return null;
          await this.audit.append(tx, [
            {
              event_type: "auth.enrollment.redeemed",
              actor: "user",
              payload: {
                method: "passkey",
                credential: ref(credentialId),
                aaguid: aaguid ?? null,
                provider: providerName(aaguid),
                ...memberOf(used.userId),
              },
            },
          ]);
          return used.userId;
        })
        // Another enrolment holds this credential id (the unique constraint): not a new passkey.
        .catch((err: unknown) => {
          if (uniqueViolation(err)) return null;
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
      return { status: "active", passkey: describePasskey(passkey, row) };
    // Discarded, revoked or reset clear activateBy.
    if (!row.activateBy) return { status: "removed" };
    if (row.activateBy.getTime() <= now) return { status: "expired" };
    // The handle is spent a moment before Better Auth stores the passkey.
    if (!passkey)
      return { status: "waiting", expires_at: row.activateBy.toISOString() };
    return {
      status: "registered",
      activate_by: row.activateBy.toISOString(),
      passkey: describePasskey(passkey, row),
    };
  }

  /**
   * The terminal said yes: the passkey this link added can now sign in and confirm. A phone's
   * passkey needs the code the phone shows (`typed`): a wrong one is counted (committed before the
   * refusal), and the third, or any code after the pairing expired, deletes the new passkey. The
   * right one activates it with the phone's device key.
   */
  async activate(id: string, via?: Via, typed?: string): Promise<PasskeyView> {
    const outcome = await this.db
      .transaction(
        async (
          tx,
        ): Promise<PasskeyView | { refused: string; left: number }> => {
          const row = await this.locked(tx, id);
          if (row.channel === "desktop" && typed !== undefined)
            throw new BadRequestException(
              "A computer's passkey is activated without a pairing code.",
            );
          if (row.channel === "phone" && typed === undefined)
            throw new BadRequestException(
              "Pairing a phone needs the code the phone shows (pairing_code).",
            );
          if (
            row.channel === "phone" &&
            row.pairingAttempts >= PAIRING_ATTEMPTS
          )
            return { refused: PAIRING_CANCELLED, left: 0 };
          const passkey = await this.pending(tx, row);
          if (row.channel === "phone") {
            if (
              !row.pairingExpiresAt ||
              row.pairingExpiresAt <= new Date(this.now())
            ) {
              await this.remove(tx, passkey, row, via, "pairing expired");
              return { refused: PAIRING_EXPIRED, left: 0 };
            }
            if (
              !sameHash(
                hashOf(normalizePairingCode(typed ?? "")),
                row.pairingCodeHash,
              )
            ) {
              const attempts = row.pairingAttempts + 1;
              await tx
                .update(enrollmentCodes)
                .set({ pairingAttempts: attempts })
                .where(eq(enrollmentCodes.codeHash, row.codeHash));
              await this.audit.append(tx, [
                {
                  event_type: "auth.pairing.code_mismatch",
                  actor: "user",
                  payload: { attempts, ...memberOf(row.userId), ...via },
                },
              ]);
              if (attempts < PAIRING_ATTEMPTS)
                return {
                  refused: PAIRING_MISMATCH,
                  left: PAIRING_ATTEMPTS - attempts,
                };
              await this.remove(tx, passkey, row, via, "pairing code");
              return { refused: PAIRING_CANCELLED, left: 0 };
            }
          }
          if (row.channel === "phone")
            await tx.execute(
              sql`select pg_advisory_xact_lock(${PAIRING_LOCK})`,
            );
          const device = enrolmentDevice(row);
          const [active] = await tx
            .update(authPasskey)
            .set({
              activatedAt: new Date(this.now()),
              ...(row.channel === "phone" && device
                ? {
                    channel: "phone",
                    devicePublicKey: row.devicePublicKey,
                    deviceKeyFingerprint: device,
                  }
                : {}),
            })
            .where(
              and(
                eq(authPasskey.id, passkey.id),
                isNull(authPasskey.activatedAt),
              ),
            )
            .returning();
          if (!active)
            throw new ConflictError("This passkey is already active");
          await tx
            .update(enrollmentCodes)
            .set({ devicePublicKey: null, pairingCodeHash: null })
            .where(eq(enrollmentCodes.codeHash, row.codeHash));
          await this.audit.append(tx, [
            this.passkeyEvent("auth.passkey.activated", active, via),
          ]);
          return describePasskey(active);
        },
      )
      .catch((err: unknown) => {
        // The same device key paired twice (unique): one key, one phone.
        if (uniqueViolation(err))
          throw new ConflictError("This phone's key is already paired.");
        throw err;
      });
    if ("refused" in outcome)
      throw new ConflictException({
        message: outcome.refused,
        attempts_left: outcome.left,
      });
    return outcome;
  }

  /** The terminal said no: the passkey this link added is deleted. */
  async discard(id: string, via?: Via): Promise<PasskeyView> {
    return this.db.transaction(async (tx) => {
      const row = await this.locked(tx, id);
      const passkey = await this.pending(tx, row);
      await this.remove(tx, passkey, row, via);
      return describePasskey(passkey, row);
    });
  }

  /** Deletes a pending passkey and forgets its enrolment's device key and code. */
  private async remove(
    tx: Tx,
    passkey: PasskeyRow,
    row: EnrollmentRow,
    via?: Via,
    reason?: string,
  ): Promise<void> {
    await tx.delete(authPasskey).where(eq(authPasskey.id, passkey.id));
    await tx
      .update(enrollmentCodes)
      .set({ activateBy: null, devicePublicKey: null, pairingCodeHash: null })
      .where(eq(enrollmentCodes.codeHash, row.codeHash));
    const device = enrolmentDevice(row);
    await this.audit.append(tx, [
      this.passkeyEvent("auth.passkey.discarded", passkey, via, {
        channel: row.channel,
        ...(device ? { device: ref(device) } : {}),
        ...(reason ? { reason } : {}),
      }),
    ]);
  }

  /**
   * Every passkey, active or waiting, newest first (the approver key's holder only); a waiting
   * phone's with the channel and device key its enrolment holds.
   */
  async list(): Promise<PasskeyView[]> {
    const rows = await this.db
      .select({
        passkey: authPasskey,
        enrolment: enrollmentCodes,
        person: members.name,
      })
      .from(authPasskey)
      .leftJoin(members, eq(members.id, authPasskey.userId))
      .leftJoin(
        enrollmentCodes,
        eq(enrollmentCodes.credentialId, authPasskey.credentialID),
      )
      .orderBy(desc(authPasskey.createdAt));
    const [password] = await this.db.select().from(authPassword);
    return [
      ...rows.map(({ passkey, enrolment, person }) => ({
        ...describePasskey(passkey, enrolment ?? undefined),
        ...(person ? { person } : {}),
      })),
      ...(password ? [describePassword(password.createdAt)] : []),
    ];
  }

  /**
   * Removes one passkey and ends every session of its owner (a session does not record which passkey
   * opened it, so any of them could be this one's).
   */
  async revoke(
    passkeyId: string,
    via?: Via,
  ): Promise<{ passkey: PasskeyView; sessions: number }> {
    return this.db.transaction(async (tx) => {
      if (passkeyId === PASSWORD_ID) {
        const [password] = await tx.delete(authPassword).returning();
        if (!password) throw new NotFoundError("No password");
        const ended = await tx
          .delete(authSession)
          .where(eq(authSession.userId, OWNER_ID))
          .returning({ id: authSession.id });
        await this.audit.append(tx, [
          {
            event_type: "auth.password.removed",
            actor: "user",
            payload: { reason: "user", sessions: ended.length, ...via },
          },
        ]);
        return {
          passkey: describePassword(password.createdAt),
          sessions: ended.length,
        };
      }
      // Before the passkey, so each is audited (the foreign key would delete them unrecorded).
      const subscriptions = await tx
        .delete(pushSubscriptions)
        .where(eq(pushSubscriptions.passkeyId, passkeyId))
        .returning({ endpoint: pushSubscriptions.endpoint });
      const [gone] = await tx
        .delete(authPasskey)
        .where(eq(authPasskey.id, passkeyId))
        .returning();
      if (!gone) throw new NotFoundError(`No passkey ${passkeyId}`);
      const sessions = await tx
        .delete(authSession)
        .where(eq(authSession.userId, gone.userId))
        .returning({ id: authSession.id });
      await tx
        .update(enrollmentCodes)
        .set({ activateBy: null, devicePublicKey: null, pairingCodeHash: null })
        .where(eq(enrollmentCodes.credentialId, gone.credentialID));
      await this.audit.append(tx, [
        this.passkeyEvent("auth.passkey.revoked", gone, via, {
          sessions: sessions.length,
        }),
        // As push.ts's unsubscribed() writes it (push.ts imports ref from here).
        ...subscriptions.map((): AuditEntry => ({
          event_type: "push.unsubscribed",
          actor: "user",
          payload: {
            credential: ref(gone.credentialID),
            reason: "passkey_revoked",
            ...via,
          },
        })),
      ]);
      return { passkey: describePasskey(gone), sessions: sessions.length };
    });
  }

  /**
   * The minute sweep: inactive passkeys whose ten minutes are over are deleted, and so is any
   * inactive passkey no enrolment is waiting for (one added before activation existed).
   */
  async sweep(): Promise<number> {
    const nowMs = this.now();
    const now = new Date(nowMs);
    const codeCutoff = new Date(nowMs - ENROLLMENT_RETENTION_MS);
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
      const expiredCreds = rows.map((p) => p.credentialID);
      if (expiredCreds.length > 0) {
        await tx
          .update(enrollmentCodes)
          .set({ devicePublicKey: null, pairingCodeHash: null })
          .where(inArray(enrollmentCodes.credentialId, expiredCreds));
      }
      const expiredLink = and(
        isNull(enrollmentCodes.credentialId),
        lte(enrollmentCodes.expiresAt, now),
        or(
          isNull(enrollmentCodes.handleExpiresAt),
          lte(enrollmentCodes.handleExpiresAt, now),
        ),
      );
      await tx
        .update(enrollmentCodes)
        .set({ devicePublicKey: null, pairingCodeHash: null })
        .where(
          and(
            expiredLink,
            or(
              isNotNull(enrollmentCodes.devicePublicKey),
              isNotNull(enrollmentCodes.pairingCodeHash),
            ),
          ),
        );
      await tx
        .delete(enrollmentCodes)
        .where(
          and(
            isNull(enrollmentCodes.credentialId),
            lte(enrollmentCodes.expiresAt, codeCutoff),
            or(
              isNull(enrollmentCodes.handleExpiresAt),
              lte(enrollmentCodes.handleExpiresAt, codeCutoff),
            ),
          ),
        );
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

  /** The enrolment, locked for this transaction. */
  private async locked(tx: Tx, id: string): Promise<EnrollmentRow> {
    const [row] = await tx
      .select()
      .from(enrollmentCodes)
      .where(eq(enrollmentCodes.id, id))
      .for("update");
    if (!row) throw new NotFoundError(`No enrolment ${id}`);
    return row;
  }

  /** The inactive passkey this enrolment added, while it may still be activated. */
  private async pending(tx: Tx, row: EnrollmentRow): Promise<PasskeyRow> {
    if (!row.credentialId)
      throw new ConflictError("No passkey has been added with this link yet");
    if (!row.activateBy || row.activateBy <= new Date(this.now()))
      throw new ConflictError(
        `Too late: a new passkey must be activated within ten minutes. Run ${consentCommand("enroll")} again.`,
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
        channel: p.channel,
        ...(p.deviceKeyFingerprint
          ? { device: ref(p.deviceKeyFingerprint) }
          : {}),
        ...memberOf(p.userId),
        ...extra,
        ...via,
      },
    };
  }

  /**
   * Ends a new session if its passkey was removed since the signature was checked. The removal
   * locks the passkey before it ends the sessions, so either this waits for it, or it finds this
   * session.
   */
  async stillOpens(credentialId: string, sessionId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [found] = await tx
        .select({ id: authPasskey.id })
        .from(authPasskey)
        .where(eq(authPasskey.credentialID, credentialId))
        .for("share");
      if (found) return true;
      await tx.delete(authSession).where(eq(authSession.id, sessionId));
      return false;
    });
  }

  /** Recovery: removes every passkey and session and voids unused codes. */
  async reset(via?: Via): Promise<{ sessions: number; passkeys: number }> {
    return this.db.transaction(async (tx) => {
      // First: a sign-in with one of them that is not done waits for these locks
      // (Passwords.stillOpens, stillOpens).
      await tx.delete(authPassword);
      await tx.select({ id: authPasskey.id }).from(authPasskey).for("update");
      const sessions = await tx
        .delete(authSession)
        .returning({ id: authSession.id });
      // Their push subscriptions go with them (cascade): each recorded, as revoke() does.
      const subscriptions = await tx
        .select({ credential: authPasskey.credentialID })
        .from(pushSubscriptions)
        .innerJoin(
          authPasskey,
          eq(pushSubscriptions.passkeyId, authPasskey.id),
        );
      const passkeys = await tx
        .delete(authPasskey)
        .returning({ id: authPasskey.id });
      await tx
        .update(enrollmentCodes)
        .set({ consumedAt: new Date(this.now()) })
        .where(isNull(enrollmentCodes.consumedAt));
      await tx
        .update(enrollmentCodes)
        .set({ activateBy: null, devicePublicKey: null, pairingCodeHash: null })
        .where(
          or(
            isNotNull(enrollmentCodes.activateBy),
            isNotNull(enrollmentCodes.devicePublicKey),
          ),
        );
      const counts = { sessions: sessions.length, passkeys: passkeys.length };
      await this.audit.append(tx, [
        {
          event_type: "auth.reset",
          actor: "user",
          payload: { ...counts, ...via },
        },
        ...subscriptions.map(({ credential }): AuditEntry => ({
          event_type: "push.unsubscribed",
          actor: "user",
          payload: { credential: ref(credential), reason: "reset", ...via },
        })),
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
