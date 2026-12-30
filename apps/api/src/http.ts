import {
  DEVICE_HEADER,
  IllegalTransitionError,
  ReviewedContentSchema,
  type TokenScope,
  isOldApproverToken,
  isOtherVersionToken,
  API_VERSION,
  requestBinding,
  verifiedServiceClaims,
  Ulid,
  NONCE_HEADER,
  REPLY_HEADER,
  bodyHash,
  replyProof,
} from "@consent-layer/core";
import {
  type ArgumentsHost,
  BadRequestException,
  type CanActivate,
  Catch,
  type ExceptionFilter,
  type ExecutionContext,
  ForbiddenException,
  HttpException,
  Logger,
  SetMetadata,
  UnauthorizedException,
} from "@nestjs/common";
import type { Reflector } from "@nestjs/core";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DrizzleQueryError } from "drizzle-orm";
import { z } from "zod";
import type { SessionInfo } from "./auth.js";
import { type Db, approverTokensSeen } from "./db.js";
import { type DeviceKeys, deviceKeyRefused } from "./device.js";
import { ref } from "./ref.js";
import {
  type LooseningOp,
  NAMED,
  type StepUps,
  type Via,
  personOf,
} from "./step-up.js";
import { roleAllows } from "./team.service.js";
import {
  ConflictError,
  NotFoundError,
  TooManyRequestsError,
} from "./errors.js";

const PUBLIC = "consent-layer/public";
const SCOPES = "consent-layer/scopes";
const BEARER_ONLY = "consent-layer/bearer-only";
const STEP_UP = "consent-layer/step-up";
const EFFECT = "consent-layer/effect";
const DEVICE_PROOF = "consent-layer/device-proof";
/** The route metadata TokenGuard reads (tests walk every route with it). */
export const ROUTE_METADATA = {
  PUBLIC,
  SCOPES,
  BEARER_ONLY,
  STEP_UP,
  EFFECT,
  DEVICE_PROOF,
} as const;
const ALL_SCOPES: readonly TokenScope[] = ["gateway", "approver"];

/** Marks a route as reachable without a token (health checks). */
export const Public = () => SetMetadata(PUBLIC, true);
/** Which token scopes may call a route. A route without @Scopes or @Public is refused. */
export const Scopes = (...scopes: TokenScope[]) => SetMetadata(SCOPES, scopes);
/**
 * An approver route a browser session may not call, only the approver key's holder (issuing
 * enrolment codes): a signed-in browser an agent drives must not add credentials.
 */
export const BearerOnly = () => SetMetadata(BEARER_ONLY, true);

export interface ScopedRequest {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  params?: Record<string, string | undefined>;
  body?: unknown;
  /** Set by TokenGuard: the scope the token was verified for. */
  consentScope?: TokenScope;
  /** Set by TokenGuard: the token is of a gateway from before API_VERSION. */
  consentOlder?: boolean;
  /** Set by TokenGuard when the approver is a signed-in browser rather than a Bearer token. */
  consentSession?: SessionInfo;
  /** Set by TokenGuard on approver requests: how the action was authorised, for its audit event. */
  consentVia?: Via;
  /** The verified device for a request proof or phone step-up. */
  consentDevice?: { passkeyId: string; fingerprint: string };
  /**
   * Set by TokenGuard on a `shown` @StepUp route: the held params' hash the phone's challenge
   * named (what it showed). The route refuses unless it is the held params' own.
   */
  consentShown?: string;
  /** The path and query as the API received them (Express). */
  originalUrl?: string;
  url?: string;
}

export interface StepUpSpec {
  op: LooseningOp;
  /** What the proof must name, e.g. the action id from the route. */
  target: (req: ScopedRequest) => string;
  /** Bind the proof to the body's `content_hash` too (policy revisions and gateways). */
  hash?: boolean;
  /**
   * The challenge must name the hash of the params the phone was shown (approve); it reaches the
   * route as `consentShown`.
   */
  shown?: boolean;
  /** Only when this holds (the kill switch: only turning it off). */
  when?: (req: ScopedRequest) => boolean;
}
/**
 * A route that can loosen anything (held actions, the rules in force, the kill switch, how limits
 * are counted): a browser session must send `step_up`, a fresh passkey proof for exactly this
 * operation and target (POST /step-up). The transaction checks that a token can still act without a phone.
 */
export const StepUp = (spec: StepUpSpec) => SetMetadata(STEP_UP, spec);

/** What a route a session may call without step-up does: nothing, or only make things stricter. */
export type SessionEffect = "none" | "tightens";
/**
 * Classifies an approver route a browser session may call with no passkey proof: "none" (reads,
 * step-up challenges) or "tightens" (deny, cancel, kill switch on). Anything that can loosen takes
 * @StepUp instead. A session can call only a classified route: an approver route added without
 * either is refused to sessions (fail closed). `session-routes.int.test.ts` runs every one of them
 * and checks that the rules in force never loosen.
 */
export const Effect = (effect: SessionEffect) => SetMetadata(EFFECT, effect);

/**
 * A route a session may call only with a paired phone's request proof (`x-consent-device`, signed
 * by its device key over this method, path and body): the held params, step-up challenges. A
 * desktop session has no device key, so it gets 403 `DEVICE_KEY`. `"optional"` (deny): a session
 * may call it without a proof, but a proof it sends must verify, and the audit then names the
 * phone (`via: "device"`); a bad proof is refused, never taken as a session-only request. The
 * approver key's Bearer token needs none.
 */
export const DeviceProof = (need: "required" | "optional" = "required") =>
  SetMetadata(DEVICE_PROOF, need);

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const routeId = (req: ScopedRequest) => req.params?.id ?? "";

/** Looks up the session behind a request's cookie. */
export type SessionLookup = (
  headers: ScopedRequest["headers"],
) => Promise<SessionInfo | null>;

export const ROLE_REFUSED =
  "Your role in the team cannot do this. The owner can change your role.";

const one = (value: string | string[] | undefined) =>
  typeof value === "string" ? value : undefined;

/**
 * CSRF for requests authenticated by the session cookie. Reads pass. Anything else needs an
 * `Origin` of the approvals app, `Sec-Fetch-Site: same-origin` when the browser sends it, and
 * `x-consent-csrf: 1`, which a cross-site form cannot set and a cross-site fetch cannot send
 * without a CORS preflight the API never answers.
 */
export function csrfOk(
  method: string,
  headers: ScopedRequest["headers"],
  webOrigins: readonly string[],
): boolean {
  if (method === "GET" || method === "HEAD") return true;
  const origin = one(headers.origin);
  const site = headers["sec-fetch-site"];
  return (
    origin !== undefined &&
    webOrigins.includes(origin) &&
    (site === undefined || site === "same-origin") &&
    one(headers["x-consent-csrf"]) === "1"
  );
}

/**
 * A request the approvals app's own page made, for the unauthenticated GET that starts a sign-in
 * (it writes a challenge row). `Sec-Fetch-Site`, when sent, must be `same-origin`; `Origin`, when
 * sent, must be the app's; and one of them must be there. A page elsewhere (an `<img>`, a fetch)
 * gets neither right; a browser sends `Sec-Fetch-Site`, other clients send `Origin`.
 */
export function sameOrigin(
  headers: ScopedRequest["headers"],
  webOrigins: readonly string[],
): boolean {
  const site = headers["sec-fetch-site"];
  const origin = headers.origin;
  if (site === undefined && origin === undefined) return false;
  return (
    (site === undefined || site === "same-origin") &&
    (origin === undefined ||
      (typeof origin === "string" && webOrigins.includes(origin)))
  );
}

interface HttpResponse {
  status(code: number): HttpResponse;
  json(body: unknown): void;
}

/**
 * Every route needs `Authorization: Bearer <token>` of one of its @Scopes, each verified with its
 * own key (an approver token only for the request it was signed for). A valid token of another scope is a 403 (a gateway token cannot approve), anything
 * else a 401. Without an Authorization header, the approvals app's session cookie counts as the
 * approver on approver routes classified with @Effect or @StepUp (never @BearerOnly ones), with
 * CSRF checks, if the person's role allows it, and on @DeviceProof routes with a request proof of
 * their own paired phone; never as the gateway.
 */
export class TokenGuard implements CanActivate {
  constructor(
    /** What checks each scope's tokens: the gateway's secret, the approver's public key. */
    private readonly keys: Readonly<Record<TokenScope, Buffer>>,
    private readonly reflector: Reflector,
    private readonly sessions: SessionLookup = () => Promise.resolve(null),
    private readonly webOrigins: readonly string[] = [],
    private readonly stepUps?: Pick<StepUps, "verify">,
    private readonly devices?: DeviceKeys,
    private readonly db?: Db,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, targets)) return true;
    const allowed =
      this.reflector.getAllAndOverride<TokenScope[]>(SCOPES, targets) ?? [];
    const req = context.switchToHttp().getRequest<ScopedRequest>();
    const header = req.headers.authorization;
    if (header === undefined) {
      const session = await this.sessions(req.headers);
      if (session) {
        if (
          !allowed.includes("approver") ||
          this.reflector.getAllAndOverride<boolean>(BEARER_ONLY, targets)
        )
          throw new ForbiddenException("A browser session cannot do this");
        if (!csrfOk(req.method, req.headers, this.webOrigins))
          throw new ForbiddenException("Missing CSRF protection");
        const spec = this.reflector.get<StepUpSpec | undefined>(
          STEP_UP,
          context.getHandler(),
        );
        const effect = this.reflector.get<SessionEffect | undefined>(
          EFFECT,
          context.getHandler(),
        );
        // Unclassified: nobody has said it cannot loosen, so a session may not call it.
        if (!spec && !effect)
          throw new ForbiddenException("A browser session cannot do this");
        const device = this.reflector.get<"required" | "optional" | undefined>(
          DEVICE_PROOF,
          context.getHandler(),
        );
        const op = spec && (!spec.when || spec.when(req)) ? spec.op : undefined;
        if (
          !roleAllows(session.role, {
            method: req.method,
            op,
            device: device === "required",
          })
        )
          throw new ForbiddenException(ROLE_REFUSED);
        req.consentScope = "approver";
        req.consentSession = session;
        req.consentVia = { via: "session", ...personOf(session.userId) };
        if (
          device === "required" ||
          (device === "optional" && req.headers[DEVICE_HEADER] !== undefined)
        )
          await this.deviceProof(req, session);
        await this.stepUp(spec, req, session);
        return true;
      }
    }
    const token =
      typeof header === "string" && header.startsWith("Bearer ")
        ? header.slice("Bearer ".length)
        : undefined;
    // An approver token is good for the one request it was signed for (requestBinding).
    let request = "";
    try {
      request = requestBinding(
        req.method,
        req.originalUrl ?? req.url ?? "",
        req.body,
      );
    } catch {
      // A body canonical JSON cannot hold: no token is bound to it.
    }
    for (const scope of ALL_SCOPES) {
      const claims = verifiedServiceClaims(
        this.keys[scope],
        token,
        scope,
        Date.now(),
        scope === "approver" ? request : undefined,
      );
      if (!claims) continue;
      if (!allowed.includes(scope))
        throw new ForbiddenException(
          `A ${scope} token is not allowed to do this`,
        );
      if (scope === "approver") {
        if (!claims.jti || !this.db) throw new UnauthorizedException();
        const fresh = await this.db
          .insert(approverTokensSeen)
          .values({ id: claims.jti, expiresAt: new Date(claims.exp) })
          .onConflictDoNothing()
          .returning({ id: approverTokensSeen.id });
        if (!fresh.length || claims.exp <= Date.now())
          throw new UnauthorizedException("Invalid or expired token");
        req.consentVia = { via: "token" };
      }
      req.consentScope = scope;
      req.consentOlder = (claims.v ?? 1) < API_VERSION;
      return true;
    }
    throw new UnauthorizedException(
      isOldApproverToken(token)
        ? "This command is from an older Consent Layer, and this API refuses its approver tokens. Update Consent Layer, then run the command again. Your approver.key stays the same."
        : isOtherVersionToken(token)
          ? "This program and this API are from different versions of Consent Layer. Update both, then restart your MCP client."
          : "Invalid or expired token",
    );
  }

  /** For a session on a @DeviceProof route: the phone's proof for exactly this request. */
  private async deviceProof(
    req: ScopedRequest,
    { userId }: SessionInfo,
  ): Promise<void> {
    if (!this.devices) throw deviceKeyRefused();
    const header = req.headers[DEVICE_HEADER];
    const device = await this.devices.verifyRequest(
      typeof header === "string" ? header : undefined,
      {
        method: req.method,
        path: req.originalUrl ?? req.url ?? "",
        body: req.method === "GET" ? null : (req.body ?? {}),
      },
      userId,
    );
    req.consentDevice = device;
    req.consentVia = {
      via: "device",
      device: ref(device.fingerprint),
      ...personOf(userId),
    };
  }

  /**
   * For a session on a @StepUp route: verifies and uses up the body's `step_up` proof. The proof
   * is taken out of the body either way, so the route's strict schema never sees it.
   */
  private async stepUp(
    spec: StepUpSpec | undefined,
    req: ScopedRequest,
    session: SessionInfo,
  ): Promise<void> {
    let proof: unknown;
    if (isRecord(req.body) && "step_up" in req.body) {
      const { step_up, ...rest } = req.body;
      proof = step_up;
      req.body = rest;
    }
    if (!spec || (spec.when && !spec.when(req))) return;
    if (!this.stepUps) throw new ForbiddenException("Step-up is unavailable");
    const hash = spec.shown
      ? NAMED
      : spec.hash
        ? isRecord(req.body) && typeof req.body.content_hash === "string"
          ? req.body.content_hash
          : ""
        : undefined;
    const { via, contentHash, device } = await this.stepUps.verify(
      session,
      proof,
      spec.op,
      spec.target(req),
      hash,
    );
    if (spec.shown) {
      if (!contentHash)
        throw new ForbiddenException(
          "Missing approval hash. Review the action again.",
        );
      req.consentShown = contentHash;
    }
    req.consentVia = { ...via, ...personOf(session.userId) };
    req.consentDevice = device;
  }
}

/** Bearer requests bind their reviewed content in the signed body. */
export function terminalHash(req: ScopedRequest): string | undefined {
  return req.consentVia?.via === "token"
    ? parse(ReviewedContentSchema, req.body).content_hash
    : undefined;
}

/** Zod-validates external input; the error names paths and rules, never the values. */
export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new BadRequestException(z.prettifyError(result.error));
  return result.data;
}

/**
 * Anything shaped like an enrolment code, a handle or a session token (32 random bytes,
 * base64url, or longer base64url runs) becomes `[redacted]` before it reaches a log.
 */
export const redactSecrets = (text: string) =>
  text.replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]");

/**
 * First line only (a DrizzleQueryError's message goes on to list the query's parameter values),
 * with secrets redacted.
 */
export function safeMessage(err: unknown): string {
  if (!(err instanceof Error)) return "non-error thrown";
  const first = (text: string) => text.split("\n", 1)[0]?.slice(0, 300) ?? "";
  const cause =
    err.cause instanceof Error ? ` (${first(err.cause.message)})` : "";
  return redactSecrets(`${err.name}: ${first(err.message)}${cause}`);
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger("Http");

  catch(err: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<HttpResponse>();
    if (err instanceof HttpException) {
      res.status(err.getStatus()).json(err.getResponse());
    } else if (err instanceof NotFoundError) {
      res.status(404).json({ message: err.message });
    } else if (err instanceof ConflictError) {
      res
        .status(409)
        .json({ message: err.message, status: err.status ?? null });
    } else if (err instanceof TooManyRequestsError) {
      res.status(429).json({ message: err.message });
    } else if (err instanceof IllegalTransitionError) {
      res.status(409).json({ message: err.message, status: err.from });
    } else if (NOT_STORABLE.has(postgresCode(err) ?? "")) {
      // The same request can never work: with a 503, the gateway would send it again for ever.
      res.status(400).json({
        message: "The request has a character that cannot be stored",
      });
    } else {
      // Fail closed: the gateway treats 5xx as "API unreachable" and does not run the action.
      this.logger.error(safeMessage(err));
      res
        .status(503)
        .json({ message: "Consent Layer could not process this request" });
    }
  }
}

/** Text with a NUL, or with half of a character. */
const NOT_STORABLE = new Set(["22021", "22P02", "22P05"]);
const postgresCode = (err: unknown) =>
  err instanceof DrizzleQueryError
    ? (err.cause as { code?: string } | undefined)?.code
    : undefined;

/** The body parser's `verify`: what was sent, for signReplies. Not called for one too large. */
export function hashBody(req: IncomingMessage, _res: unknown, body: Buffer) {
  (req as { consentBody?: string | null }).consentBody = bodyHash(body);
}

/** Proves each answer to a client that asks for it (core replyProof). */
export function signReplies(secret: Buffer) {
  return (
    req: IncomingMessage & {
      originalUrl?: string;
      consentBody?: string | null;
    },
    res: ServerResponse,
    next: () => void,
  ) => {
    const nonce = req.headers[NONCE_HEADER];
    if (typeof nonce !== "string") return next();
    const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
    res.end = ((reply?: unknown, ...rest: unknown[]) => {
      if (!res.headersSent)
        res.setHeader(
          REPLY_HEADER,
          replyProof(
            secret,
            {
              nonce,
              method: req.method ?? "",
              path: req.originalUrl ?? req.url ?? "",
              body: req.consentBody ?? null,
            },
            res.statusCode,
            typeof reply === "string" || reply instanceof Uint8Array
              ? reply
              : "",
          ),
        );
      return end(reply, ...rest);
    }) as typeof res.end;
    next();
  };
}

const requestLogger = new Logger("Request");

/**
 * One JSON line per request once it ends: method, path, status and milliseconds (`aborted` when
 * the client left first), and the action it proposes, so that you can find all lines about one
 * action. Never the query string (it can carry an enrolment handle), the rest of the body or a
 * header.
 */
export function requestLog(
  log: (line: Record<string, unknown>) => void = (line) =>
    requestLogger.log(line),
) {
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const start = performance.now();
    const path = (req.url ?? "").split("?", 1)[0]!.slice(0, 200);
    res.once("close", () => {
      const id = (req as { body?: { id?: unknown } }).body?.id;
      log({
        event: "request",
        method: req.method,
        path,
        status: res.statusCode,
        ms: Math.round(performance.now() - start),
        ...(path === "/actions" && Ulid.safeParse(id).success ? { id } : {}),
        ...(res.writableFinished ? {} : { aborted: true }),
      });
    });
    next();
  };
}

/** Body-parser errors happen before Nest's filters; keep their messages (which quote the body) out. */
export function bodyErrorHandler(
  err: unknown,
  _req: unknown,
  res: HttpResponse,
  next: (err?: unknown) => void,
): void {
  const type =
    err && typeof err === "object" && "type" in err ? err.type : undefined;
  if (type === "entity.parse.failed")
    res.status(400).json({ message: "Invalid JSON body" });
  else if (type === "entity.too.large")
    res.status(413).json({ message: "Body too large" });
  else if (err) res.status(400).json({ message: "Invalid request body" });
  else next();
}
