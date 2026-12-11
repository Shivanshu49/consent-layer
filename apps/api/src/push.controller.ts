import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Req,
} from "@nestjs/common";
import { z } from "zod";
import {
  DeviceProof,
  Effect,
  Scopes,
  type ScopedRequest,
  parse,
} from "./http.js";
import { Push } from "./push.js";
import { pushEndpointAllowed } from "./web-push.js";

const PUSH_SERVICE =
  "This browser's push service isn't supported. Use Chrome or Firefox on Android, or Safari on iPhone from the Home Screen (docs/phone.md).";

const Subscription = z.strictObject({ endpoint: z.string().max(2048) });

/** Web push for the paired phone (P2.1b2b): empty pushes, the phone asks what is waiting. */
@Controller("push")
export class PushController {
  constructor(private readonly push: Push) {}

  /** The VAPID public key the phone subscribes with. */
  @Get("key")
  @Scopes("approver")
  @Effect("none")
  key() {
    return { key: this.push.publicKey };
  }

  /** The phone's push endpoint, from its device-proven session only. */
  @Post("subscriptions")
  @HttpCode(200)
  @Scopes("approver")
  @Effect("none")
  @DeviceProof()
  async subscribe(@Body() body: unknown, @Req() req: ScopedRequest) {
    const { endpoint } = parse(Subscription, body);
    // The approver key's token passes @DeviceProof without one, but it is no phone.
    if (!req.consentDevice)
      throw new BadRequestException(
        "Only a paired phone can turn notifications on.",
      );
    if (!pushEndpointAllowed(endpoint))
      throw new BadRequestException({
        message: PUSH_SERVICE,
        code: "PUSH_SERVICE",
      });
    await this.push.subscribe(
      req.consentDevice.passkeyId,
      endpoint,
      req.consentVia,
    );
    return { ok: true };
  }

  /** What the phone's notification says: the count and the newest ask's names. */
  @Get("waiting")
  @Scopes("approver")
  @Effect("none")
  @DeviceProof()
  waiting() {
    return this.push.waiting();
  }
}
