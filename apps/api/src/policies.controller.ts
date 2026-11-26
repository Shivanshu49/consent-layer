import {
  ConfirmRevisionSchema,
  RevisionUploadSchema,
  Ulid,
} from "@consent-layer/core";
import { Body, Controller, Get, HttpCode, Param, Post } from "@nestjs/common";
import { ActionsService } from "./actions.service.js";
import { Scopes, parse } from "./http.js";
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
  effective() {
    return this.policies.effective();
  }

  @Get("policies/revisions")
  @Scopes("approver")
  list() {
    return this.policies.list();
  }

  @Get("policies/revisions/:id")
  @Scopes("approver")
  get(@Param("id") id: string) {
    return this.policies.get(parse(Ulid, id));
  }

  @Post("policies/revisions/:id/confirm")
  @HttpCode(200)
  @Scopes("approver")
  confirm(@Param("id") id: string, @Body() body: unknown) {
    return this.policies.confirm(
      parse(Ulid, id),
      parse(ConfirmRevisionSchema, body).content_hash,
    );
  }

  @Post("policies/revisions/:id/reject")
  @HttpCode(200)
  @Scopes("approver")
  reject(@Param("id") id: string) {
    return this.policies.reject(parse(Ulid, id));
  }

  @Get("gateways")
  @Scopes("approver")
  listGateways() {
    return this.policies.listGateways();
  }

  @Post("gateways/:id/confirm")
  @HttpCode(200)
  @Scopes("approver")
  confirmGateway(@Param("id") id: string) {
    return this.policies.confirmGateway(parse(Ulid, id));
  }

  /** Un-confirms a gateway and cancels what it has held. */
  @Post("gateways/:id/revoke")
  @HttpCode(200)
  @Scopes("approver")
  revokeGateway(@Param("id") id: string) {
    return this.actions.revokeGateway(parse(Ulid, id));
  }
}
