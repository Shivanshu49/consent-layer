import {
  type EffectivePolicies,
  type OwnManifests,
  ReviewedContentSchema,
  ReviewedRulesSchema,
  RevisionUploadSchema,
  Ulid,
} from "@consent-layer/core";
import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import { z } from "zod";
import { ActionsService } from "./actions.service.js";
import {
  BearerOnly,
  Effect,
  Scopes,
  type ScopedRequest,
  StepUp,
  parse,
  routeId,
} from "./http.js";
import { PoliciesService } from "./policies.service.js";
import { PolicyCompiler } from "./policy-compiler.js";
import { TrustService } from "./trust.service.js";

export const Page = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  after: Ulid.optional(),
});
const Pending = Page.extend({ status: z.literal("pending") });

/**
 * An older gateway refuses a whole reply that has your manifests or an `ask` policy, and would have
 * no rules at all. It does not need them: the API decides each call with them.
 */
const forGateway = (
  req: ScopedRequest,
  reply: OwnManifests &
    Partial<Pick<EffectivePolicies, "trusted">> &
    Pick<EffectivePolicies, "policies">,
): object =>
  req.consentOlder
    ? {
        ...reply,
        policies: reply.policies.filter((it) => it.effect !== "ask"),
        manifests: undefined,
        aliases: undefined,
        trusted: undefined,
      }
    : reply;

/**
 * Policies and limits (P1.4b). Gateways upload their config as a pending revision and read the
 * rules in force; only the approver reviews and confirms revisions and gateways.
 */
@Controller()
export class PoliciesController {
  constructor(
    private readonly policies: PoliciesService,
    private readonly actions: ActionsService,
    private readonly compiler: PolicyCompiler,
    private readonly trust: TrustService,
  ) {}

  @Post("policies/compile")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @Scopes("approver")
  @BearerOnly()
  compile(@Body() body: unknown) {
    return this.compiler.compile(body);
  }

  @Post("policies/revisions")
  @HttpCode(200)
  @Scopes("gateway")
  async upload(@Body() body: unknown, @Req() req: ScopedRequest) {
    const upload = parse(RevisionUploadSchema, body);
    return forGateway(req, await this.policies.upload(upload));
  }

  @Get("policies/effective")
  @Scopes("gateway", "approver")
  @Effect("none")
  async effective(@Req() req: ScopedRequest) {
    return forGateway(req, {
      ...(await this.policies.effective()),
      trusted: await this.trust.keys(),
    });
  }

  @Get("policies/revisions")
  @Scopes("approver")
  @Effect("none")
  list(@Query() query: Record<string, unknown>) {
    if (!Object.keys(query).length) return this.policies.list();
    if (query.status === undefined) {
      const { limit, after } = parse(Page, query);
      return this.policies.list(limit, after);
    }
    const { limit, after } = parse(Pending, query);
    return this.policies.pendingPage(limit, after);
  }

  @Get("policies/revisions/:id")
  @Scopes("approver")
  @Effect("none")
  get(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.policies.get(parse(Ulid, id), Boolean(req.consentSession));
  }

  @Post("policies/revisions/:id/confirm")
  @HttpCode(200)
  @Scopes("approver")
  @StepUp({ op: "confirm_revision", target: routeId, hash: true })
  confirm(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.policies.confirm(
      parse(Ulid, id),
      parse(ReviewedRulesSchema, req.body),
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
  @StepUp({ op: "reject_revision", target: routeId, hash: true })
  reject(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.policies.reject(
      parse(Ulid, id),
      parse(ReviewedRulesSchema, req.body),
      req.consentVia,
    );
  }

  @Get("gateways")
  @Scopes("approver")
  @Effect("none")
  listGateways(@Query() query: Record<string, unknown>) {
    if (!Object.keys(query).length) return this.policies.listGateways();
    const { limit, after } = parse(Page, query);
    return this.policies.listGateways(limit, after);
  }

  @Post("gateways/:id/confirm")
  @HttpCode(200)
  @Scopes("approver")
  @StepUp({ op: "confirm_gateway", target: routeId, hash: true })
  confirmGateway(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.policies.confirmGateway(
      parse(Ulid, id),
      req.consentVia,
      parse(ReviewedContentSchema, req.body).content_hash,
    );
  }

  /**
   * Un-confirms a gateway and cancels what it has held. Loosens too: from then on it is counted
   * on its own, no longer against the limits it shared, so a session needs a passkey proof.
   */
  @Post("gateways/:id/revoke")
  @HttpCode(200)
  @Scopes("approver")
  @StepUp({ op: "revoke_gateway", target: routeId, hash: true })
  revokeGateway(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.actions.revokeGateway(
      parse(Ulid, id),
      req.consentVia,
      parse(ReviewedContentSchema, req.body).content_hash,
    );
  }
}
