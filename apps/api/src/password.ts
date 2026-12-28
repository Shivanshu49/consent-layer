import { createHash, timingSafeEqual } from "node:crypto";
import { consentCommand } from "@consent-layer/core";
import { BadRequestException } from "@nestjs/common";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { AuditLog } from "./audit.js";
import { openParams, sealParams } from "./crypto.js";
import { type Db, OWNER_ID, authPassword, authSession } from "./db.js";
import type { Via } from "./step-up.js";
import { fromBase32, totpStep } from "./totp.js";

/**
 * Whoever types this many wrong codes has the password, because a wrong password is not counted.
 * So the password is known to somebody, and it stops working. Ten guesses of three valid codes in
 * a million: 1 in 33,000.
 */
export const WRONG_CODES = 10;
/** The id that the terminal's list of passkeys shows for it. */
export const PASSWORD_ID = "password";
const SEAL = "password-sign-in";

export const PasswordSchema = z.strictObject({
  /** The terminal made the password from 128 random bits, so a plain hash is enough. */
  password_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  totp_secret: z.string().regex(/^[A-Z2-7]{32}$/),
  code: z.string().regex(/^\d{6}$/),
});

/**
 * Sign-in with a password and a code from an authenticator app, for a computer without a passkey
 * manager. It opens the same session as a desktop passkey: it shows and stops, and approves
 * nothing. Only the terminal can set it, with the approver key.
 */
export class Passwords {
  constructor(
    private readonly db: Db,
    private readonly audit: AuditLog,
    private readonly dataKey: Buffer,
    private readonly now: () => number = Date.now,
  ) {}

  async set(body: z.infer<typeof PasswordSchema>, via?: Via): Promise<void> {
    const { password_sha256: passwordHash, totp_secret, code } = body;
    const step = totpStep(fromBase32(totp_secret), code, this.now());
    if (step === undefined)
      throw new BadRequestException(
        "The code is wrong. Nothing was saved. Is the clock of your phone right?",
      );
    const { paramsCiphertext, paramsNonce, keyVersion } = sealParams(
      this.dataKey,
      SEAL,
      { totp_secret },
    );
    const row = {
      passwordHash,
      secretCiphertext: paramsCiphertext,
      secretNonce: paramsNonce,
      keyVersion,
      // The code that you typed in the terminal does not work a second time.
      lastStep: step,
      wrongCodes: 0,
      createdAt: new Date(this.now()),
    };
    await this.db.transaction(async (tx) => {
      await tx
        .insert(authPassword)
        .values({ id: 1, ...row })
        .onConflictDoUpdate({ target: authPassword.id, set: row });
      // Whoever had the old one is out.
      const ended = await tx
        .delete(authSession)
        .returning({ id: authSession.id });
      await this.audit.append(tx, [
        {
          event_type: "auth.password.set",
          actor: "user",
          payload: { sessions: ended.length, ...via },
        },
      ]);
    });
  }

  /** `unset` if there is no password, so that nobody fills the audit log with failures. */
  async check(
    password: string,
    code: string,
  ): Promise<"ok" | "refused" | "unset"> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(authPassword).for("update");
      if (!row) return "unset";
      const hash = createHash("sha256").update(password).digest();
      if (!timingSafeEqual(hash, Buffer.from(row.passwordHash, "hex")))
        return "refused";
      const { totp_secret } = openParams(this.dataKey, SEAL, {
        paramsCiphertext: row.secretCiphertext,
        paramsNonce: row.secretNonce,
        keyVersion: row.keyVersion,
      });
      const step = totpStep(
        fromBase32(z.string().parse(totp_secret)),
        code,
        this.now(),
      );
      // Each code works once: somebody who saw you type it cannot use it again.
      if (step !== undefined && step > row.lastStep) {
        await tx.update(authPassword).set({ lastStep: step, wrongCodes: 0 });
        return "ok";
      }
      if (row.wrongCodes + 1 < WRONG_CODES) {
        await tx.update(authPassword).set({ wrongCodes: row.wrongCodes + 1 });
        return "refused";
      }
      await tx.delete(authPassword).where(eq(authPassword.id, row.id));
      const ended = await tx
        .delete(authSession)
        .returning({ id: authSession.id });
      await this.audit.append(tx, [
        {
          event_type: "auth.password.removed",
          actor: "system",
          payload: { reason: "wrong_codes", sessions: ended.length },
        },
      ]);
      return "refused";
    });
  }

  /**
   * Ends a new session if its password was removed or replaced since `check`: both end every
   * session, but Better Auth makes this one later. They lock the password first, so either this
   * waits for them and finds it changed, or they find the session.
   */
  async stillOpens(password: string, sessionId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(authPassword).for("share");
      const hash = createHash("sha256").update(password).digest("hex");
      if (row?.passwordHash === hash) return true;
      await tx.delete(authSession).where(eq(authSession.id, sessionId));
      return false;
    });
  }
}

/** `POST /auth/password/sign-in`, in Better Auth, so that it makes the session and its cookie. */
export const passwordPlugin = (passwords: Passwords, failed: () => void) => ({
  id: "consent-password",
  endpoints: {
    signInWithPassword: createAuthEndpoint(
      "/password/sign-in",
      {
        method: "POST",
        body: z.strictObject({
          password: z.string().max(200),
          code: z.string().max(20),
        }),
      },
      async (ctx) => {
        const said = await passwords.check(ctx.body.password, ctx.body.code);
        if (said === "refused") failed();
        const user =
          said === "ok"
            ? await ctx.context.internalAdapter.findUserById(OWNER_ID)
            : null;
        const session =
          user && (await ctx.context.internalAdapter.createSession(user.id));
        if (
          !session ||
          !(await passwords.stillOpens(ctx.body.password, session.id))
        )
          throw new APIError("UNAUTHORIZED", {
            message: `The password or the code is wrong. Each code works once. If you have no password, or typed ${WRONG_CODES} wrong codes, run ${consentCommand("enroll --password")} in your terminal.`,
          });
        await setSessionCookie(ctx, { session, user });
        return ctx.json({ ok: true });
      },
    ),
  },
});
