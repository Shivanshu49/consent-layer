import {
  ACTION_STATUSES,
  ClaimRequestSchema,
  KillSwitchRequestSchema,
  ProposeRequestSchema,
  ReplayRequestSchema,
  ReportRequestSchema,
  Ulid,
} from "@consent-layer/core";
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import { z } from "zod";
import { ActionsService } from "./actions.service.js";
import { Scopes, type ScopedRequest, parse } from "./http.js";

const ListQuery = z.strictObject({
  status: z.enum(ACTION_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

interface ClosableResponse {
  on(event: "close", listener: () => void): unknown;
}

/**
 * Scopes: the gateway proposes, claims, reports, withdraws its own lost proposals and can only
 * stop things (kill switch on). Approving, denying, cancelling, reading and turning the kill
 * switch off need the approver's token, whose secret the gateway never holds.
 */
@Controller()
export class ActionsController {
  constructor(private readonly actions: ActionsService) {}

  // --- gateway ------------------------------------------------------------------------------

  /** Decide and record one tools/call. */
  @Post("actions")
  @HttpCode(200)
  @Scopes("gateway")
  propose(@Body() body: unknown) {
    return this.actions.propose(parse(ProposeRequestSchema, body));
  }

  /** The gateway's config-file kill switch turned on. */
  @Post("actions/cancel-held")
  @HttpCode(200)
  @Scopes("gateway")
  cancelHeld() {
    return this.actions.cancelHeld();
  }

  /** Actions the gateway decided while the API was unreachable. */
  @Post("actions/replay")
  @HttpCode(200)
  @Scopes("gateway")
  replay(@Body() body: unknown) {
    const { gateway_id, actions } = parse(ReplayRequestSchema, body);
    return this.actions.replay(gateway_id, actions);
  }

  /** A proposal whose reply the gateway lost (the agent was told it did not run): cancel if held. */
  @Post("actions/:id/withdraw")
  @HttpCode(200)
  @Scopes("gateway")
  withdraw(@Param("id") id: string) {
    return this.actions.withdraw(parse(Ulid, id));
  }

  /** How an action the gateway ran ended. */
  @Post("actions/:id/result")
  @HttpCode(200)
  @Scopes("gateway")
  report(@Param("id") id: string, @Body() body: unknown) {
    return this.actions.report(
      parse(Ulid, id),
      parse(ReportRequestSchema, body),
    );
  }

  /** Long-poll: actions that are due to run. */
  @Post("executions/claim")
  @HttpCode(200)
  @Scopes("gateway")
  claim(
    @Body() body: unknown,
    @Res({ passthrough: true }) res: ClosableResponse,
  ) {
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    return this.actions.claim(parse(ClaimRequestSchema, body), gone.signal);
  }

  // --- the user (approver) --------------------------------------------------------------------

  @Get("actions")
  @Scopes("approver")
  list(@Query() query: unknown) {
    const { status, limit } = parse(ListQuery, query);
    return this.actions.list(status, limit);
  }

  @Get("actions/:id")
  @Scopes("approver")
  get(@Param("id") id: string) {
    return this.actions.get(parse(Ulid, id));
  }

  @Post("actions/:id/cancel")
  @HttpCode(200)
  @Scopes("approver")
  cancel(@Param("id") id: string) {
    return this.actions.cancel(parse(Ulid, id));
  }

  @Post("actions/:id/approve")
  @HttpCode(200)
  @Scopes("approver")
  approve(@Param("id") id: string) {
    return this.actions.approve(parse(Ulid, id));
  }

  @Post("actions/:id/deny")
  @HttpCode(200)
  @Scopes("approver")
  deny(@Param("id") id: string) {
    return this.actions.deny(parse(Ulid, id));
  }

  // --- kill switch: anyone may stop, only the approver may resume ----------------------------

  @Get("kill-switch")
  @Scopes("gateway", "approver")
  async getKillSwitch() {
    return { kill_switch: await this.actions.getKillSwitch() };
  }

  @Post("kill-switch")
  @HttpCode(200)
  @Scopes("gateway", "approver")
  setKillSwitch(@Body() body: unknown, @Req() req: ScopedRequest) {
    const { on } = parse(KillSwitchRequestSchema, body);
    if (!on && req.consentScope !== "approver")
      throw new ForbiddenException(
        "Only the approver can turn the kill switch off",
      );
    return this.actions.setKillSwitch(
      on,
      req.consentScope === "approver" ? "user" : "agent",
    );
  }
}
