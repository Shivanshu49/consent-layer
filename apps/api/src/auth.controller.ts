import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Inject,
  Post,
  Req,
} from "@nestjs/common";
import { Enrollments } from "./enrollments.js";
import { BearerOnly, Effect, Scopes, type ScopedRequest } from "./http.js";
import { StepUps } from "./step-up.js";

export const WEB_ORIGIN = "consent-layer/web-origin";

/**
 * Enrolment and recovery for the approvals app. Bearer-only: a code adds a credential, so only the
 * approver key's holder may get one, never a browser session (which an agent could be driving).
 */
@Controller()
export class AuthController {
  constructor(
    private readonly enrollments: Enrollments,
    private readonly stepUps: StepUps,
    @Inject(WEB_ORIGIN) private readonly webOrigin: string,
  ) {}

  /**
   * A passkey challenge for one loosening operation (`{op, target, content_hash?}`); answer it
   * and send the result as `step_up` with that operation. Sessions only.
   */
  @Post("step-up")
  @HttpCode(200)
  @Scopes("approver")
  @Effect("none")
  stepUp(@Req() req: ScopedRequest, @Body() body: unknown) {
    if (!req.consentSession)
      throw new BadRequestException("Approver tokens need no step-up");
    return this.stepUps.begin(req.consentSession, body);
  }

  /** A one-time link that adds a passkey: `<web origin>/enroll#<code>` (the fragment stays in the browser). */
  @Post("enrollments")
  @HttpCode(200)
  @Scopes("approver")
  @BearerOnly()
  async issue(@Req() req: ScopedRequest) {
    const { code, expires_at } = await this.enrollments.issue(req.consentVia);
    return { url: `${this.webOrigin}/enroll#${code}`, expires_at };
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
