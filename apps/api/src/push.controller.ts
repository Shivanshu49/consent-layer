import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Query,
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
/** An endpoint is never in a URL (it would reach logs and history): its sha256 is. */
const Mine = z.strictObject({
  endpoint_sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const NOT_A_PHONE = "Only a paired phone can turn notifications on.";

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
    if (!req.consentDevice) throw new BadRequestException(NOT_A_PHONE);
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

  /** Turns notifications off for this phone. */
  @Post("subscriptions/remove")
  @HttpCode(200)
  @Scopes("approver")
  @Effect("none")
  @DeviceProof()
  async unsubscribe(@Body() body: unknown, @Req() req: ScopedRequest) {
    const { endpoint } = parse(Subscription, body);
    if (!req.consentDevice) throw new BadRequestException(NOT_A_PHONE);
    await this.push.unsubscribe(
      req.consentDevice.passkeyId,
      endpoint,
      req.consentVia,
    );
    return { ok: true };
  }

  /**
   * Whether the API still has this browser's subscription (the push service may have said it is
   * gone, or five newer ones dropped it): the page says "on" only when it does. Read-only.
   */
  @Get("subscriptions/mine")
  @Scopes("approver")
  @Effect("none")
  @DeviceProof()
  async mine(@Query() query: unknown, @Req() req: ScopedRequest) {
    const { endpoint_sha256 } = parse(Mine, query);
    if (!req.consentDevice) throw new BadRequestException(NOT_A_PHONE);
    return {
      subscribed: await this.push.isSubscribed(
        req.consentDevice.passkeyId,
        endpoint_sha256,
      ),
    };
  }

  /** Waiting count and newest ask. Only the count goes on the lock screen. */
  @Get("waiting")
  @Scopes("approver")
  @Effect("none")
  @DeviceProof()
  waiting(@Req() req: ScopedRequest) {
    return this.push.waiting(req.consentSession?.userId);
  }
}
