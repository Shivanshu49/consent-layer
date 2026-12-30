import {
  ACTION_STATUSES,
  ClaimRequestSchema,
  KillSwitchRequestSchema,
  ProposeRequestSchema,
  ReplayRequestSchema,
  ReportRequestSchema,
  Ulid,
  WithdrawRequestSchema,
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
import {
  BearerOnly,
  DeviceProof,
  Effect,
  Scopes,
  type ScopedRequest,
  StepUp,
  isRecord,
  parse,
  routeId,
  terminalHash,
} from "./http.js";

const ListQuery = z.strictObject({
  status: z.enum(ACTION_STATUSES).optional(),
  /** Exact match: one agent's actions. */
  agent: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /** Newest first; `after` is the last id of the previous page (the next page is older). */
  after: Ulid.optional(),
});

const StatusQuery = z.strictObject({ gateway_id: Ulid });

const EraseSchema = z.strictObject({
  /** "now": by the API's own clock. */
  before: z.union([z.literal("now"), z.iso.datetime({ offset: true })]),
});

interface ClosableResponse {
  on(event: "close", listener: () => void): unknown;
}

/**
 * Scopes: the gateway proposes, claims, reports, withdraws its own lost proposals, reads one word
 * about its own action and can only stop things (kill switch on). Approving, denying, cancelling,
 * reading and turning the kill switch off need the approver's token, whose secret the gateway
 * never holds.
 */
@Controller()
export class ActionsController {
  constructor(private readonly actions: ActionsService) {}

  // --- gateway ------------------------------------------------------------------------------

  /** Decide and record one tools/call. */
  @Post("actions")
  @HttpCode(200)
  @Scopes("gateway")
  propose(@Body() body: unknown, @Req() req: ScopedRequest) {
    return this.actions.propose(
      parse(ProposeRequestSchema, body),
      req.consentOlder,
    );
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

  /**
   * A held proposal the gateway will not run (the agent was told so): its reply was lost, it could
   * not record it, or its own deny policies refuse it. Cancelled if still held.
   */
  @Post("actions/:id/withdraw")
  @HttpCode(200)
  @Scopes("gateway")
  withdraw(@Param("id") id: string, @Body() body: unknown) {
    const { reason } = parse(WithdrawRequestSchema, body ?? {});
    return this.actions.withdraw(parse(Ulid, id), reason);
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

  /** For the agent: did the action that this gateway proposed end, and how? Nothing else of it. */
  @Get("actions/:id/status")
  @Scopes("gateway")
  status(@Param("id") id: string, @Query() query: unknown) {
    return this.actions.outcome(
      parse(Ulid, id),
      parse(StatusQuery, query).gateway_id,
    );
  }

  /** Long-poll: actions that are due to run. */
  @Post("executions/claim")
  @HttpCode(200)
  @Scopes("gateway")
  claim(
    @Body() body: unknown,
    @Res({ passthrough: true }) res: ClosableResponse,
    @Req() req: ScopedRequest,
  ) {
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    return this.actions.claim(
      parse(ClaimRequestSchema, body),
      gone.signal,
      req.consentOlder,
    );
  }

  // --- the user (approver) --------------------------------------------------------------------

  @Get("actions")
  @Scopes("approver")
  @Effect("none")
  list(@Query() query: unknown, @Req() req: ScopedRequest) {
    const { status, limit, after, agent } = parse(ListQuery, query);
    const person = req.consentSession?.userId;
    return this.actions.list(status, limit, after, agent, person);
  }

  /** Every agent that has an action, for the app's filter. */
  @Get("agents")
  @Scopes("approver")
  @Effect("none")
  agents() {
    return this.actions.agents();
  }

  /** The last 24 hours in numbers, for the mobile app. */
  @Get("digest")
  @Scopes("approver")
  @Effect("none")
  digest() {
    return this.actions.digest();
  }

  @Get("actions/:id")
  @Scopes("approver")
  @Effect("none")
  get(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.actions.get(parse(Ulid, id), req.consentSession?.userId);
  }

  /**
   * A held action's params, every one of them, decrypted for a trusted display (the approver key's
   * holder, or a paired phone with its device proof), only known credential formats masked: the
   * trusted display shows what you approve. Never a session alone: the desktop browser is not a
   * trusted display, and this is the one place params are readable.
   */
  @Get("actions/:id/params")
  @Scopes("approver")
  @Effect("none")
  @DeviceProof()
  params(@Param("id") id: string) {
    return this.actions.params(parse(Ulid, id));
  }

  @Post("actions/:id/cancel")
  @HttpCode(200)
  @Scopes("approver")
  @Effect("tightens")
  cancel(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.actions.cancel(parse(Ulid, id), req.consentVia);
  }

  /**
   * Asks for the reverse of an action that is done. It runs nothing and loosens nothing: the
   * gateway proposes the call, and that action waits for your approval.
   */
  @Post("actions/:id/revert")
  @HttpCode(200)
  @Scopes("approver")
  @Effect("none")
  @DeviceProof("optional")
  revert(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.actions.revert(parse(Ulid, id), req.consentVia);
  }

  @Post("actions/:id/approve")
  @HttpCode(200)
  @Scopes("approver")
  @StepUp({ op: "approve", target: routeId, shown: true })
  approve(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.actions.approve(
      parse(Ulid, id),
      req.consentVia,
      terminalHash(req) ?? req.consentShown,
      req.consentDevice?.passkeyId,
    );
  }

  /**
   * Any session may deny (it only tightens, like the kill switch on). A phone sends its device
   * proof, so the audit names it; a proof that is sent must verify.
   */
  @Post("actions/:id/deny")
  @HttpCode(200)
  @Scopes("approver")
  @Effect("tightens")
  @DeviceProof("optional")
  deny(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.actions.deny(
      parse(Ulid, id),
      req.consentVia,
      req.consentDevice?.passkeyId,
    );
  }

  // --- kill switch: anyone may stop, only the approver may resume ----------------------------

  /** Terminal only: nobody can bring it back, so a browser must not do it. */
  @Post("data/erase")
  @HttpCode(200)
  @Scopes("approver")
  @BearerOnly()
  erase(@Body() body: unknown, @Req() req: ScopedRequest) {
    const { before } = parse(EraseSchema, body);
    return this.actions.erase(
      before === "now" ? undefined : new Date(before),
      req.consentVia,
    );
  }

  @Get("kill-switch")
  @Scopes("gateway", "approver")
  @Effect("none")
  getKillSwitch(@Req() req: ScopedRequest) {
    return this.actions.getKillSwitch(req.consentSession);
  }

  @Post("kill-switch")
  @HttpCode(200)
  @Scopes("gateway", "approver")
  @StepUp({
    op: "kill_switch_off",
    target: () => "kill-switch",
    when: (req) => isRecord(req.body) && req.body.on === false,
  })
  setKillSwitch(@Req() req: ScopedRequest) {
    // The guard took any step-up proof out of req.body: read it there, not via @Body().
    const { on } = parse(KillSwitchRequestSchema, req.body);
    if (!on && req.consentScope !== "approver")
      throw new ForbiddenException(
        "Only the approver can turn the kill switch off",
      );
    return this.actions.setKillSwitch(
      on,
      req.consentScope === "approver" ? "user" : "agent",
      req.consentVia,
    );
  }
}
