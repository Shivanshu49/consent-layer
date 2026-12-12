import {
  ReviewedContentSchema,
  RevisionUploadSchema,
  Ulid,
} from "@consent-layer/core";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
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
  terminalHash,
} from "./http.js";
import { PoliciesService } from "./policies.service.js";

/**
 * Policies and limits (P1.4b). Gateways upload their config as a pending revision and read the
 * rules in force; only the approver reviews and confirms revisions and gateways.
 */
@Controller()
export class PoliciesController {
  constructor(
    private readonly policies: PoliciesService,
    private readonly actions: ActionsService,
  ) {}

  @Post("policies/revisions")
  @HttpCode(200)
  @Scopes("gateway")
  upload(@Body() body: unknown) {
    return this.policies.upload(parse(RevisionUploadSchema, body));
  }

  @Get("policies/effective")
  @Scopes("gateway", "approver")
  @Effect("none")
  effective() {
    return this.policies.effective();
  }

  @Get("policies/revisions")
  @Scopes("approver")
  @Effect("none")
  list() {
    return this.policies.list();
  }

  @Get("policies/revisions/:id")
  @Scopes("approver")
  @Effect("none")
  get(@Param("id") id: string) {
    return this.policies.get(parse(Ulid, id));
  }

  @Post("policies/revisions/:id/confirm")
  @HttpCode(200)
  @Scopes("approver")
  @StepUp({ op: "confirm_revision", target: routeId, hash: true })
  confirm(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.policies.confirm(
      parse(Ulid, id),
      parse(ReviewedContentSchema, req.body).content_hash,
      req.consentVia,
    );
  }

  /**
   * Loosens: a pending revision's denies and limits apply at once, so dismissing it drops them
   * (and brings back delays it removed). A session needs a passkey proof.
   */
  @Post("policies/revisions/:id/reject")
  @HttpCode(200)
  @Scopes("approver")
  @StepUp({ op: "reject_revision", target: routeId })
  reject(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.policies.reject(
      parse(Ulid, id),
      req.consentVia,
      terminalHash(req),
    );
  }

  @Get("gateways")
  @Scopes("approver")
  @Effect("none")
  listGateways() {
    return this.policies.listGateways();
  }

  @Post("gateways/:id/confirm")
  @HttpCode(200)
  @Scopes("approver")
  @StepUp({ op: "confirm_gateway", target: routeId })
  confirmGateway(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.policies.confirmGateway(
      parse(Ulid, id),
      req.consentVia,
      terminalHash(req),
    );
  }

  /**
   * Un-confirms a gateway and cancels what it has held. Loosens too: from then on it is counted
   * on its own, no longer against the limits it shared, so a session needs a passkey proof.
   */
  @Post("gateways/:id/revoke")
  @HttpCode(200)
  @Scopes("approver")
  @StepUp({ op: "revoke_gateway", target: routeId })
  revokeGateway(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.actions.revokeGateway(
      parse(Ulid, id),
      req.consentVia,
      terminalHash(req),
    );
  }
}
