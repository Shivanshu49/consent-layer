import { ReviewedContentSchema, Ulid } from "@consent-layer/core";
import {
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import { ActionsService } from "./actions.service.js";
import {
  Effect,
  Scopes,
  type ScopedRequest,
  StepUp,
  parse,
  routeId,
} from "./http.js";
import { Page } from "./policies.controller.js";
import { TrustService } from "./trust.service.js";

/** Learned trust (M7): kinds of calls that need no question, once you confirmed it. */
@Controller("trust")
export class TrustController {
  constructor(
    private readonly trust: TrustService,
    private readonly actions: ActionsService,
  ) {}

  @Get()
  @Scopes("approver")
  @Effect("none")
  list(@Query() query: Record<string, unknown>) {
    const { limit, after } = parse(Page, query);
    return this.trust.list(limit, after);
  }

  @Get(":id")
  @Scopes("approver")
  @Effect("none")
  get(@Param("id") id: string) {
    return this.trust.get(parse(Ulid, id));
  }

  /** Loosens: such calls wait for their undo window and not for you. */
  @Post(":id/confirm")
  @HttpCode(200)
  @Scopes("approver")
  @StepUp({ op: "confirm_trust", target: routeId, hash: true })
  confirm(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.trust.confirm(
      parse(Ulid, id),
      parse(ReviewedContentSchema, req.body).content_hash,
      req.consentVia,
    );
  }

  /** You are asked again. What waits only because of this trust is cancelled. */
  @Post(":id/reset")
  @HttpCode(200)
  @Scopes("approver")
  @Effect("tightens")
  reset(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.actions.resetTrust(parse(Ulid, id), req.consentVia);
  }
}
