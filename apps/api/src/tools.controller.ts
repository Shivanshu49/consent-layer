import {
  ReviewedContentSchema,
  ToolUploadSchema,
  Ulid,
} from "@consent-layer/core";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import {
  Effect,
  Scopes,
  type ScopedRequest,
  StepUp,
  parse,
  routeId,
} from "./http.js";
import { Page } from "./policies.controller.js";
import { ToolsService } from "./tools.service.js";

/** Tool definitions (M3): gateways upload what their servers offer, you confirm what changed. */
@Controller("tools")
export class ToolsController {
  constructor(private readonly tools: ToolsService) {}

  @Post("definitions")
  @HttpCode(200)
  @Scopes("gateway")
  upload(@Body() body: unknown) {
    return this.tools.upload(parse(ToolUploadSchema, body));
  }

  @Get("reviews")
  @Scopes("approver")
  @Effect("none")
  list(@Query() query: Record<string, unknown>) {
    const { limit, after } = parse(Page, query);
    return this.tools.list(limit, after);
  }

  @Get("reviews/:id")
  @Scopes("approver")
  @Effect("none")
  get(@Param("id") id: string) {
    return this.tools.get(parse(Ulid, id));
  }

  /** Loosens: calls of these tools no longer wait only because of their definition. */
  @Post("reviews/:id/confirm")
  @HttpCode(200)
  @Scopes("approver")
  @StepUp({ op: "confirm_tools", target: routeId, hash: true })
  confirm(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.tools.confirm(
      parse(Ulid, id),
      parse(ReviewedContentSchema, req.body).content_hash,
      req.consentVia,
    );
  }
}
