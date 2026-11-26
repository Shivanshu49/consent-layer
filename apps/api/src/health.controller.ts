import { Controller, Get, ServiceUnavailableException } from "@nestjs/common";
import { ActionsService } from "./actions.service.js";
import { Public } from "./http.js";

@Controller("health")
export class HealthController {
  constructor(private readonly actions: ActionsService) {}

  /** Up only if Postgres answers: without it nothing can be held or decided. */
  @Public()
  @Get()
  async check(): Promise<{ status: "ok" }> {
    try {
      await this.actions.ping();
    } catch {
      throw new ServiceUnavailableException({ status: "unavailable" });
    }
    return { status: "ok" };
  }
}
