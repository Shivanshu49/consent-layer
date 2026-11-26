import type { TokenScope } from "@consent-layer/core";
import {
  type DynamicModule,
  Logger,
  type LogLevel,
  Module,
} from "@nestjs/common";
import { APP_FILTER, APP_GUARD, NestFactory, Reflector } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { ActionsController } from "./actions.controller.js";
import { ActionsService, type Timers } from "./actions.service.js";
import { openDb } from "./db.js";
import type { ApiEnv } from "./env.js";
import { HealthController } from "./health.controller.js";
import { ErrorFilter, TokenGuard, bodyErrorHandler } from "./http.js";
import { PoliciesController } from "./policies.controller.js";
import { PoliciesService, ProposalRateLimiter } from "./policies.service.js";
import { BullTimers, startTimerWorker } from "./timers.js";

const SWEEP_MS = 60_000;

@Module({})
export class AppModule {
  static register(
    service: ActionsService,
    secrets: Readonly<Record<TokenScope, Buffer>>,
    policies?: PoliciesService,
  ): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController, ActionsController, PoliciesController],
      providers: [
        { provide: ActionsService, useValue: service },
        { provide: PoliciesService, useValue: policies },
        {
          provide: APP_GUARD,
          useFactory: (reflector: Reflector) =>
            new TokenGuard(secrets, reflector),
          inject: [Reflector],
        },
        { provide: APP_FILTER, useClass: ErrorFilter },
      ],
    };
  }
}

export interface Api {
  app: NestExpressApplication;
  service: ActionsService;
  close: () => Promise<void>;
}

/**
 * Builds the API: migrates Postgres, starts the BullMQ worker (unless `timers` is given, as in
 * tests) and the once-a-minute sweep. Call `app.listen()` to serve.
 */
export async function createApi(
  env: ApiEnv,
  {
    timers,
    now,
    logLevels = ["error", "warn", "log"],
  }: { timers?: Timers; now?: () => number; logLevels?: LogLevel[] } = {},
): Promise<Api> {
  const { db, close: closeDb } = await openDb(env.databaseUrl);
  const bull = timers ? undefined : new BullTimers(env.redisUrl);
  const policies = new PoliciesService(db, now);
  const limiter = new ProposalRateLimiter(env.rates, now);
  const service = new ActionsService(
    db,
    env,
    timers ?? bull!,
    policies,
    limiter,
    now,
  );
  const worker = bull ? startTimerWorker(env.redisUrl, service) : undefined;
  const logger = new Logger("Sweep");
  const sweep = setInterval(() => {
    service
      .sweep()
      .catch((err: unknown) =>
        logger.warn(err instanceof Error ? err.name : "sweep failed"),
      );
  }, SWEEP_MS);
  sweep.unref();

  const app = await NestFactory.create<NestExpressApplication>(
    AppModule.register(
      service,
      { gateway: env.serviceSecret, approver: env.approverSecret },
      policies,
    ),
    { logger: logLevels },
  );
  // Tool params (file contents, email bodies) can exceed the 100 kB default.
  app.useBodyParser("json", { limit: "5mb" });
  app.use(bodyErrorHandler);

  return {
    app,
    service,
    close: async () => {
      clearInterval(sweep);
      service.close();
      await app.close();
      await worker?.close();
      await bull?.close();
      await closeDb();
    },
  };
}
