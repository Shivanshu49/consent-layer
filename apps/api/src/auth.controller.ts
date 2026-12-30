import { Ulid } from "@consent-layer/core";
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  UnauthorizedException,
} from "@nestjs/common";
import { z } from "zod";
import { ENROLLMENT_REFUSED, Enrollments } from "./enrollments.js";
import {
  BearerOnly,
  DeviceProof,
  Effect,
  Public,
  Scopes,
  type ScopedRequest,
  parse,
} from "./http.js";
import { PasswordSchema, Passwords } from "./password.js";
import { StepUps } from "./step-up.js";

export const WEB_ORIGIN = "consent-layer/web-origin";

const RedeemSchema = z.strictObject({
  code: z.string().max(200),
  /** A phone's device key (SPKI, base64url); checked by the enrolment, which says what is wrong. */
  device_key: z.string().max(1_000).optional(),
});
const IssueSchema = z.strictObject({
  channel: z.enum(["desktop", "phone"]).optional(),
  /** Whose passkey it adds: a member's id. The owner's without it. */
  member: Ulid.optional(),
});
const ActivateSchema = z.strictObject({
  pairing_code: z.string().max(20).optional(),
});
/** Better Auth's own ids: short random strings. */
const PasskeyId = z.string().regex(/^[\w-]{1,100}$/);

/**
 * Enrolment and recovery for the approvals app. Bearer-only: a code adds a credential, so only the
 * approver key's holder may get one, never a browser session (which an agent could be driving).
 */
@Controller()
export class AuthController {
  constructor(
    private readonly enrollments: Enrollments,
    private readonly passwords: Passwords,
    private readonly stepUps: StepUps,
    @Inject(WEB_ORIGIN) private readonly webOrigin: string,
  ) {}

  /**
   * A challenge for one loosening operation (`{op, target, content_hash?}`), for a paired phone
   * only (its request proof): answer it with the phone's passkey and device key and send the
   * result as `step_up` with that operation. Sessions only.
   */
  @Post("step-up")
  @HttpCode(200)
  @Scopes("approver")
  @Effect("none")
  @DeviceProof()
  stepUp(@Req() req: ScopedRequest, @Body() body: unknown) {
    if (!req.consentSession)
      throw new BadRequestException("Approver tokens need no step-up");
    return this.stepUps.begin(req.consentSession, body, req.consentDevice);
  }

  /**
   * A one-time link that adds a passkey: `<web origin>/enroll#<code>`, or `<web origin>/pair#<code>`
   * to pair a phone (`{channel: "phone"}`). The fragment stays in the browser.
   */
  @Post("enrollments")
  @HttpCode(200)
  @Scopes("approver")
  @BearerOnly()
  async issue(@Req() req: ScopedRequest, @Body() body: unknown) {
    const { channel = "desktop", member } = parse(IssueSchema, body ?? {});
    const { id, code, expires_at } = await this.enrollments.issue(
      req.consentVia,
      channel,
      member,
    );
    const page = channel === "phone" ? "pair" : "enroll";
    return { id, url: `${this.webOrigin}/${page}#${code}`, expires_at };
  }

  /** What `pnpm consent:enroll` polls: has the link added a passkey, and what does it say it is? */
  @Get("enrollments/:id")
  @Scopes("approver")
  @BearerOnly()
  status(@Param("id") id: string) {
    return this.enrollments.status(parse(Ulid, id));
  }

  /**
   * The terminal's yes: the link's new passkey may sign in and confirm from now on. A phone's needs
   * `{pairing_code}`, the code the phone shows.
   */
  @Post("enrollments/:id/activate")
  @HttpCode(200)
  @Scopes("approver")
  @BearerOnly()
  activate(
    @Param("id") id: string,
    @Req() req: ScopedRequest,
    @Body() body: unknown,
  ) {
    const { pairing_code } = parse(ActivateSchema, body ?? {});
    return this.enrollments.activate(
      parse(Ulid, id),
      req.consentVia,
      pairing_code,
    );
  }

  /** The terminal's no: the link's new passkey is deleted. */
  @Post("enrollments/:id/discard")
  @HttpCode(200)
  @Scopes("approver")
  @BearerOnly()
  discard(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.enrollments.discard(parse(Ulid, id), req.consentVia);
  }

  /** `pnpm consent:enroll --password`: sets the password, or replaces the one of before. */
  @Post("password")
  @HttpCode(200)
  @Scopes("approver")
  @BearerOnly()
  async setPassword(@Body() body: unknown, @Req() req: ScopedRequest) {
    await this.passwords.set(parse(PasswordSchema, body), req.consentVia);
    return { ok: true };
  }

  /** `pnpm consent:passkeys list`: every passkey, active or waiting. */
  @Get("passkeys")
  @Scopes("approver")
  @BearerOnly()
  passkeys() {
    return this.enrollments.list();
  }

  /**
   * `pnpm consent:passkeys remove <id>` (or `revoke`): removes one passkey, with a phone's device
   * key, and ends every session.
   */
  @Post("passkeys/:id/revoke")
  @HttpCode(200)
  @Scopes("approver")
  @BearerOnly()
  revoke(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.enrollments.revoke(parse(PasskeyId, id), req.consentVia);
  }

  /**
   * The enrolment page trades the link's code for a handle valid five minutes, which the passkey
   * ceremony then carries (Better Auth puts it in a query string and keeps it in plain text, so
   * the code itself never goes there). Public: the code is the credential. Spends the code.
   */
  @Post("enrollments/redeem")
  @HttpCode(200)
  @Public()
  async redeem(@Body() body: unknown) {
    const { code, device_key } = parse(RedeemSchema, body);
    const opened = await this.enrollments.exchange(code, device_key);
    if (!opened) throw new UnauthorizedException(ENROLLMENT_REFUSED);
    return opened;
  }

  /** A lost or stolen device: removes every passkey and session, voids unused codes. */
  @Post("enrollments/reset")
  @HttpCode(200)
  @Scopes("approver")
  @BearerOnly()
  reset(@Req() req: ScopedRequest) {
    return this.enrollments.reset(req.consentVia);
  }
}
