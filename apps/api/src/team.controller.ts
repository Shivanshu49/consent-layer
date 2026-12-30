import { Ulid } from "@consent-layer/core";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
} from "@nestjs/common";
import {
  BearerOnly,
  Effect,
  Scopes,
  type ScopedRequest,
  parse,
} from "./http.js";
import { ActionsService } from "./actions.service.js";
import { AddSchema, RoleSchema, StartSchema, Team } from "./team.service.js";

/** The people of the team (docs/teams.md). Everybody in it sees them, and only the terminal changes them. */
@Controller("team")
export class TeamController {
  constructor(
    private readonly team: Team,
    private readonly actions: ActionsService,
  ) {}

  @Get()
  @Scopes("approver")
  @Effect("none")
  show() {
    return this.team.show();
  }

  /** The last 30 days in numbers, for the team's page. */
  @Get("overview")
  @Scopes("approver")
  @Effect("none")
  async overview() {
    const { since, ...rest } = await this.team.overview();
    return { ...(await this.actions.digest(since)), ...rest };
  }

  @Post()
  @HttpCode(200)
  @Scopes("approver")
  @BearerOnly()
  async start(@Body() body: unknown, @Req() req: ScopedRequest) {
    await this.team.start(parse(StartSchema, body).name, req.consentVia);
    return { ok: true };
  }

  @Post("members")
  @HttpCode(200)
  @Scopes("approver")
  @BearerOnly()
  add(@Body() body: unknown, @Req() req: ScopedRequest) {
    return this.team.add(parse(AddSchema, body), req.consentVia);
  }

  @Post("members/:id/role")
  @HttpCode(200)
  @Scopes("approver")
  @BearerOnly()
  async role(
    @Param("id") id: string,
    @Body() body: unknown,
    @Req() req: ScopedRequest,
  ) {
    const { role } = parse(RoleSchema, body);
    await this.team.setRole(parse(Ulid, id), role, req.consentVia);
    return { ok: true };
  }

  @Post("members/:id/remove")
  @HttpCode(200)
  @Scopes("approver")
  @BearerOnly()
  remove(@Param("id") id: string, @Req() req: ScopedRequest) {
    return this.team.remove(parse(Ulid, id), req.consentVia);
  }

  @Post("members/:id/erase")
  @HttpCode(200)
  @Scopes("approver")
  @BearerOnly()
  async erase(@Param("id") id: string, @Req() req: ScopedRequest) {
    await this.team.erase(parse(Ulid, id), req.consentVia);
    return { ok: true };
  }
}
