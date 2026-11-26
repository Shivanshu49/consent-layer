import {
  IllegalTransitionError,
  type TokenScope,
  verifyServiceToken,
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
import { z } from "zod";
import {
  ConflictError,
  NotFoundError,
  TooManyRequestsError,
} from "./errors.js";

const PUBLIC = "consent-layer/public";
const SCOPES = "consent-layer/scopes";
const ALL_SCOPES: readonly TokenScope[] = ["gateway", "approver"];

/** Marks a route as reachable without a token (health checks). */
export const Public = () => SetMetadata(PUBLIC, true);
/** Which token scopes may call a route. A route without @Scopes or @Public is refused. */
export const Scopes = (...scopes: TokenScope[]) => SetMetadata(SCOPES, scopes);

export interface ScopedRequest {
  headers: Record<string, string | string[] | undefined>;
  /** Set by TokenGuard: the scope the token was verified for. */
  consentScope?: TokenScope;
}
interface HttpResponse {
  status(code: number): HttpResponse;
  json(body: unknown): void;
}

/**
 * Every route needs `Authorization: Bearer <token>` of one of its @Scopes, each verified with its
 * own secret. A valid token of another scope is a 403 (a gateway token cannot approve), anything
 * else a 401.
 */
export class TokenGuard implements CanActivate {
  constructor(
    private readonly secrets: Readonly<Record<TokenScope, Buffer>>,
    private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, targets)) return true;
    const allowed =
      this.reflector.getAllAndOverride<TokenScope[]>(SCOPES, targets) ?? [];
    const req = context.switchToHttp().getRequest<ScopedRequest>();
    const header = req.headers.authorization;
    const token =
      typeof header === "string" && header.startsWith("Bearer ")
        ? header.slice("Bearer ".length)
        : undefined;
    const verifies = (scope: TokenScope) =>
      verifyServiceToken(this.secrets[scope], token, scope);
    const scope = allowed.find(verifies);
    if (scope) {
      req.consentScope = scope;
      return true;
    }
    const other = ALL_SCOPES.find((s) => !allowed.includes(s) && verifies(s));
    if (other)
      throw new ForbiddenException(
        `A ${other} token is not allowed to do this`,
      );
    throw new UnauthorizedException("Invalid or expired token");
  }
}

/** Zod-validates external input; the error names paths and rules, never the values. */
export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new BadRequestException(z.prettifyError(result.error));
  return result.data;
}

/** First line only: a DrizzleQueryError's message goes on to list the query's parameter values. */
function safeMessage(err: unknown): string {
  if (!(err instanceof Error)) return "non-error thrown";
  const first = (text: string) => text.split("\n", 1)[0]?.slice(0, 300) ?? "";
  const cause =
    err.cause instanceof Error ? ` (${first(err.cause.message)})` : "";
  return `${err.name}: ${first(err.message)}${cause}`;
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
    } else {
      // Fail closed: the gateway treats 5xx as "API unreachable" and does not run the action.
      this.logger.error(safeMessage(err));
      res
        .status(503)
        .json({ message: "Consent Layer could not process this request" });
    }
  }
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
