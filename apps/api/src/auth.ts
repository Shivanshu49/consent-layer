import type {
  IncomingHttpHeaders,
  IncomingMessage,
  ServerResponse,
} from "node:http";
import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import {
  APIError,
  createAuthMiddleware,
  getSessionFromCtx,
} from "better-auth/api";
import { fromNodeHeaders } from "better-auth/node";
import { desc, notInArray } from "drizzle-orm";
import {
  matchWebOrigin,
  verifyServiceToken,
  consentCommand,
} from "@consent-layer/core";
import { Logger } from "@nestjs/common";
import type { AuditEntry, AuditLog } from "./audit.js";
import { type Db, authSchema, authVerification } from "./db.js";
import { ENROLLMENT_REFUSED, type Enrollments } from "./enrollments.js";
import { ref } from "./ref.js";
import type { ApiEnv } from "./env.js";
import { FailureTally } from "./failures.js";
import { redactSecrets, safeMessage, sameOrigin } from "./http.js";
import { type Passwords, passwordPlugin } from "./password.js";
import { type Sso, ssoPlugin } from "./sso.js";
import { personOf } from "./step-up.js";
import { type Role, roleOf } from "./team.service.js";

/**
 * Sessions last a week from sign-in, never longer: using one does not extend it (no sliding
 * expiry), so a stolen cookie dies on time. A session alone can read and stop things, never
 * loosen them (step-up).
 */
export const SESSION_TTL_SEC = 7 * 86_400;

const authLogger = new Logger("Auth");

/** Better Auth's log line, with errors cut to their first line and secrets redacted. */
export function authLogLine(message: string, args: unknown[]): string {
  const detail = args
    .map((arg) =>
      arg instanceof Error
        ? safeMessage(arg)
        : typeof arg === "string"
          ? arg.slice(0, 300)
          : `[${typeof arg}]`,
    )
    .join(" ");
  return redactSecrets(detail ? `${message} ${detail}` : message);
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** What the app's container sends as Host: the API's name and port on the containers' network. */
const CONTAINER_HOST = "consent-layer-api:3001";

/**
 * DNS rebinding: a web page on evil.com that resolves to 127.0.0.1 reaches the API with
 * `Host: evil.com`. Only loopback names and the approvals app's own hostname are served, and in our
 * container exactly the name the app's container uses.
 */
export function hostAllowed(
  host: string | undefined,
  webOrigins: readonly string[],
  container = false,
): boolean {
  if (!host) return false;
  if (container && host === CONTAINER_HOST) return true;
  let hostname: string;
  try {
    const url = new URL(`http://${host}`);
    if (url.host !== host.toLowerCase()) return false;
    hostname = url.hostname;
  } catch {
    return false;
  }
  return (
    LOOPBACK.has(hostname) ||
    webOrigins.some((origin) => new URL(origin).hostname === hostname)
  );
}

/** Headers that say where a request came from, which anyone on loopback can set. */
const FORWARDED =
  /^(?:x-forwarded-.*|forwarded|x-real-ip|x-consent-forwarder)$/;

/**
 * The approvals app forwards the browser's requests with a one-minute token signed with the
 * forwarder key (`x-consent-forwarder`). A request carrying one that does not verify is refused
 * (401). With a valid one, the browser's own host (`x-forwarded-host`, set by the app's proxy)
 * must be an origin of the app (421 otherwise), so the origin check also covers the host the
 * browser used. Every forwarded header is then removed, verified or not, so nothing after this
 * (Better Auth, the routes) can read one.
 */
export function checkForwarded(
  headers: IncomingHttpHeaders,
  secret: Buffer,
  webOrigins: readonly string[],
  now = Date.now(),
): { status: 401 | 421; message: string } | undefined {
  const token = headers["x-consent-forwarder"];
  const host = headers["x-forwarded-host"];
  for (const name of Object.keys(headers))
    if (FORWARDED.test(name)) delete headers[name];
  if (token === undefined) return undefined;
  if (!verifyServiceToken(secret, token, "forwarder", now))
    return { status: 401, message: "Invalid forwarder token" };
  return typeof host === "string" && matchWebOrigin(host, webOrigins)
    ? undefined
    : { status: 421, message: "Unknown host" };
}

/**
 * The Better Auth endpoints the approvals app uses. Everything else (sign-up, account changes,
 * passkey deletion, and whatever a library upgrade adds) is a 404: an agent driving a signed-in
 * browser must not find a way to add, change or remove credentials.
 */
const AUTH_ENDPOINTS = new Set([
  "GET /auth/passkey/generate-register-options",
  "POST /auth/passkey/verify-registration",
  "GET /auth/passkey/generate-authenticate-options",
  "POST /auth/passkey/verify-authentication",
  "POST /auth/password/sign-in",
  "GET /auth/sso",
  "POST /auth/sso/start",
  "GET /auth/sso/callback",
  "GET /auth/get-session",
  "POST /auth/sign-out",
]);

/** `url` as Express gives it (path and query, undecoded): compared literally, so no tricks pass. */
export function authPathAllowed(method: string, url: string): boolean {
  const path = url.split("?", 1)[0] ?? "";
  return AUTH_ENDPOINTS.has(`${method.toUpperCase()} ${path}`);
}

/**
 * What a page can ask for without a session: only the app's own page may. The first writes a
 * challenge row, the second guesses a code, and the third begins a sign-in at your provider.
 */
const APP_ONLY = new Set([
  "/auth/passkey/generate-authenticate-options",
  "/auth/password/sign-in",
  "/auth/sso/start",
]);

/**
 * Passkey challenges Better Auth keeps at once (each lives five minutes): past that, starting a
 * ceremony deletes the oldest, so asking for sign-in options cannot grow the table without bound.
 */
export const MAX_AUTH_CHALLENGES = 100;

/** Better Auth reads its own bodies; a passkey ceremony is a few KB. */
export const AUTH_BODY_LIMIT = 100 * 1024;

const reply = (res: ServerResponse, status: number, message: string) => {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ message }));
};

/**
 * In front of every route: the forwarder check, the Host check, `Cache-Control: no-store`, and
 * the allowlisted Better Auth endpoints, served before the JSON body parser (Better Auth reads its
 * own bodies). A Better Auth failure answers 503; it must never become an unhandled rejection that
 * ends the API.
 */
export function authMiddleware(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>,
  webOrigins: readonly string[],
  forwarderSecret: Buffer,
  container = false,
) {
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const forwarded = checkForwarded(req.headers, forwarderSecret, webOrigins);
    if (forwarded) return reply(res, forwarded.status, forwarded.message);
    if (!hostAllowed(req.headers.host, webOrigins, container))
      return reply(res, 421, "Unknown host");
    // Nothing the API answers (actions, the audit log, sessions) belongs in a cache.
    res.setHeader("cache-control", "no-store");
    const url = req.url ?? "";
    if (url !== "/auth" && !url.startsWith("/auth/")) return next();
    if (!authPathAllowed(req.method ?? "", url))
      return reply(res, 404, "Not found");
    if (
      APP_ONLY.has(url.split("?", 1)[0] ?? "") &&
      !sameOrigin(req.headers, webOrigins)
    )
      return reply(res, 403, "Only the approvals app can start a sign-in");
    // Node reads exactly Content-Length bytes, so checking the header bounds the body.
    if (req.headers["transfer-encoding"] !== undefined)
      return reply(res, 411, "Send a Content-Length");
    const length = req.headers["content-length"];
    if (
      length !== undefined &&
      !(/^\d+$/.test(length) && Number(length) <= AUTH_BODY_LIMIT)
    )
      return reply(res, 413, "Body too large");
    handler(req, res).catch(() => {
      if (!res.headersSent)
        reply(res, 503, "Consent Layer could not process this request");
      else res.end();
    });
  };
}

/** WebAuthn's AuthenticatorTransport values: the only transports a passkey may be stored with. */
export const TRANSPORTS: ReadonlySet<string> = new Set([
  "ble",
  "cable",
  "hybrid",
  "internal",
  "nfc",
  "smart-card",
  "usb",
]);

/**
 * A registration's `transports` are absent or a short list of WebAuthn values. Better Auth stores
 * them unchecked (its body schema takes any response) and the terminal shows them, so anything
 * else is refused before the passkey exists.
 */
export function transportsValid(body: unknown): boolean {
  const transports = (
    body as { response?: { response?: { transports?: unknown } } } | undefined
  )?.response?.response?.transports;
  return (
    transports === undefined ||
    (Array.isArray(transports) &&
      transports.length <= TRANSPORTS.size &&
      transports.every((t) => typeof t === "string" && TRANSPORTS.has(t)))
  );
}

export type Auth = ReturnType<typeof createAuth>;

/** Where a session can begin, and what the audit log calls it. */
const SIGN_INS = new Map([
  ["/passkey/verify-authentication", "passkey"],
  ["/password/sign-in", "password"],
  ["/sso/callback", "sso"],
]);

const NOT_ACTIVE_YET = `This passkey is not active yet: answer the question in the terminal where you ran ${consentCommand("enroll")}, then sign in.`;

/** A passkey that exists, answered with a proof that failed (not junk, not an unknown id). */
const failedVerification = (returned: unknown) =>
  typeof returned === "object" &&
  returned !== null &&
  "body" in returned &&
  (returned as { body?: { code?: unknown } }).body?.code ===
    "AUTHENTICATION_FAILED";

/**
 * Failed sign-ins, counted per passkey and recorded as one `auth.sign_in.failures` summary per
 * passkey and minute (the minute sweep). Nothing is refused for it: a correct sign-in always
 * works, so failing on purpose cannot lock the user out, and a failed one is a 401 anyway. (An
 * after hook cannot change Better Auth's status code, and a before hook cannot tell a correct
 * proof from a wrong one.)
 */
export class SignInFailures {
  /** Not references, so they are never mistaken for a passkey. */
  static readonly PASSWORD = "password";
  static readonly SSO = "sso";
  readonly tally = new FailureTally();
  constructor(private readonly now: () => number = Date.now) {}

  record(credentialId: string): void {
    this.tally.record(ref(credentialId), this.now());
  }

  recordOther(
    method: typeof SignInFailures.PASSWORD | typeof SignInFailures.SSO,
  ): void {
    this.tally.record(method, this.now());
  }

  entries(all = false): AuditEntry[] {
    return this.tally.drain(this.now(), all).map(({ key, ...f }) => ({
      event_type: "auth.sign_in.failures",
      actor: "user",
      occurred_at: new Date(f.last_at),
      payload:
        key === SignInFailures.PASSWORD || key === SignInFailures.SSO
          ? { method: key, ...f }
          : { method: "passkey", credential: key, ...f },
    }));
  }
}

/**
 * Better Auth for the owner and the people of the team: passkeys, the owner's password that the
 * terminal can set, and the login of your organisation. A passkey is added only with an enrolment
 * code, even from a signed-in session; sign-in needs user verification (biometric or
 * PIN). Telemetry is off.
 */
export function createAuth(
  db: Db,
  env: Pick<ApiEnv, "sessionSecret" | "webOrigins" | "rpId">,
  enrollments: Enrollments,
  audit: AuditLog,
  passwords: Passwords,
  signInFailures: SignInFailures = new SignInFailures(),
  sso?: Sso,
) {
  const refused = (message: string) =>
    new APIError("UNAUTHORIZED", { message });
  return betterAuth({
    appName: "Consent Layer",
    baseURL: env.webOrigins[0],
    basePath: "/auth",
    secret: env.sessionSecret.toString("base64"),
    trustedOrigins: env.webOrigins,
    database: drizzleAdapter(db, { provider: "pg", schema: authSchema }),
    telemetry: { enabled: false },
    emailAndPassword: { enabled: false },
    session: { expiresIn: SESSION_TTL_SEC, disableSessionRefresh: true },
    // Never the plugin's own console output: what it logs (a failed ceremony, a database error
    // quoting a handle) goes through the API's logger, first lines only, secrets redacted.
    logger: {
      level: "warn",
      log: (level, message, ...args) => {
        const line = authLogLine(message, args);
        if (level === "error") authLogger.error(line);
        else authLogger.warn(line);
      },
    },
    // Better Auth's limiter keys on the client IP: here every caller is 127.0.0.1, so it was one
    // bucket anyone local could fill (a lock-out), or X-Forwarded-For, which anyone can forge.
    // Failed proofs are counted per passkey and per session instead (SignInFailures, StepUps),
    // and a correct one is never refused.
    rateLimit: { enabled: false },
    advanced: {
      useSecureCookies: true,
      cookiePrefix: "consent",
      // Never read X-Forwarded-For: checkForwarded removes it before Better Auth sees a request,
      // and nothing here is keyed by address (see docs/api.md).
      ipAddress: { disableIpTracking: true },
    },
    hooks: {
      // Before, while the session still exists: sign-out works without one, and a stranger's
      // calls must not reach the audit log. Signing out only takes rights away, so it goes ahead
      // even if its record cannot be written (logged instead).
      before: createAuthMiddleware(async (ctx) => {
        // A new passkey is inactive until the terminal activates it, so it opens no session.
        if (
          ctx.path === "/passkey/verify-registration" &&
          (ctx.body as { createSession?: unknown } | undefined)
            ?.createSession === true
        )
          throw new APIError("BAD_REQUEST", { message: NOT_ACTIVE_YET });
        if (
          ctx.path === "/passkey/verify-registration" &&
          !transportsValid(ctx.body)
        )
          throw new APIError("BAD_REQUEST", {
            message: `Unknown passkey transports: only ${[...TRANSPORTS].join(", ")}`,
          });
        if (ctx.path !== "/sign-out") return;
        const session = await getSessionFromCtx(ctx);
        if (!session) return;
        try {
          await audit.appendNow([
            {
              event_type: "auth.sign_out",
              actor: "user",
              payload: personOf(session.user.id),
            },
          ]);
        } catch (err) {
          authLogger.error(
            `sign-out not recorded in the audit log: ${safeMessage(err)}`,
          );
        }
      }),
      // After, once the session exists. No record, no session: it is deleted again.
      after: createAuthMiddleware(async (ctx) => {
        // A ceremony started: keep the MAX_AUTH_CHALLENGES newest challenges, table-wide.
        if (
          ctx.path === "/passkey/generate-authenticate-options" ||
          ctx.path === "/passkey/generate-register-options"
        ) {
          const newest = db
            .select({ id: authVerification.id })
            .from(authVerification)
            .orderBy(
              desc(authVerification.createdAt),
              desc(authVerification.id),
            )
            .limit(MAX_AUTH_CHALLENGES);
          await db
            .delete(authVerification)
            .where(notInArray(authVerification.id, newest));
          return;
        }
        const method = SIGN_INS.get(ctx.path);
        if (!method) return;
        const passkeyUsed = method === "passkey";
        const body = ctx.body as { response?: { id?: unknown } } | undefined;
        const id = body?.response?.id;
        if (passkeyUsed && failedVerification(ctx.context.returned)) {
          if (typeof id === "string") signInFailures.record(id);
          return;
        }
        const created = ctx.context.newSession;
        if (!created) return;
        if (
          passkeyUsed &&
          !(await enrollments.stillOpens(String(id), created.session.id))
        )
          throw new APIError("UNAUTHORIZED", {
            message: "This passkey was removed while you signed in",
          });
        try {
          await audit.appendNow([
            {
              event_type: "auth.sign_in",
              actor: "user",
              payload: {
                method,
                ...(passkeyUsed
                  ? { credential: ref(typeof id === "string" ? id : "") }
                  : {}),
                ...personOf(created.user.id),
              },
            },
          ]);
        } catch {
          await ctx.context.internalAdapter
            .deleteSession(created.session.token)
            .catch(() => undefined);
          throw new APIError("SERVICE_UNAVAILABLE", {
            message: "Consent Layer could not record this sign-in",
          });
        }
      }),
    },
    plugins: [
      passwordPlugin(passwords, () => signInFailures.recordOther("password")),
      ssoPlugin(sso, (reason) => {
        // Never the provider's own words.
        authLogger.warn(`sign-in with your provider failed: ${reason}`);
        signInFailures.recordOther("sso");
      }),
      passkey({
        rpID: env.rpId,
        rpName: "Consent Layer",
        origin: env.webOrigins,
        authenticatorSelection: {
          userVerification: "required",
          residentKey: "preferred",
        },
        registration: {
          requireSession: false,
          resolveUser: async ({ context }) => {
            const user = await enrollments.userFor(context);
            if (!user) throw refused(ENROLLMENT_REFUSED);
            return user;
          },
          // Runs for every registration, with or without a session: no code, no passkey. The
          // passkey is stored inactive; only the terminal that issued the code can activate it.
          afterVerification: async ({ context, verification }) => {
            const info = verification.registrationInfo;
            const id = info?.credential.id;
            const userId =
              id && (await enrollments.consume(context, id, info.aaguid));
            if (!userId) throw refused(ENROLLMENT_REFUSED);
            return { userId };
          },
        },
        authentication: {
          // Signature checked, no session yet: an inactive passkey stops here.
          afterVerification: async ({ clientData }) => {
            if (!(await enrollments.isActive(clientData.id)))
              throw refused(NOT_ACTIVE_YET);
          },
        },
      }),
    ],
  });
}

export interface SessionInfo {
  sessionId: string;
  userId: string;
  role: Role;
}

/** The session behind the request's cookie, or null. Also null once the person left the team. */
export async function getSession(
  auth: Auth,
  db: Db,
  headers: Record<string, string | string[] | undefined>,
): Promise<SessionInfo | null> {
  const found = await auth.api.getSession({
    headers: fromNodeHeaders(headers),
  });
  const role = found && (await roleOf(db, found.user.id));
  if (!role) return null;
  return { sessionId: found.session.id, userId: found.user.id, role };
}
