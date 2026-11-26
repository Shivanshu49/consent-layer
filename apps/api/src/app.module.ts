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
import { AuditController } from "./audit.controller.js";
import { AuditLog } from "./audit.js";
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
    audit?: AuditLog,
  ): DynamicModule {
    return {
      module: AppModule,
      controllers: [
        HealthController,
        ActionsController,
        PoliciesController,
        AuditController,
      ],
      providers: [
        { provide: ActionsService, useValue: service },
        { provide: PoliciesService, useValue: policies },
        { provide: AuditLog, useValue: audit },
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
  audit: AuditLog;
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
  const { db, close: closeDb } = await openDb(
    env.databaseUrl,
    env.migrationDatabaseUrl,
  );
  const bull = timers ? undefined : new BullTimers(env.redisUrl);
  const audit = new AuditLog(db, env.auditKey, now, env.auditAnchorFile);
  const policies = new PoliciesService(db, audit, now);
  const limiter = new ProposalRateLimiter(env.rates, now);
  const service = new ActionsService(
    db,
    env,
    timers ?? bull!,
    policies,
    limiter,
    audit,
    now,
  );
  const worker = bull ? startTimerWorker(env.redisUrl, service) : undefined;
  const logger = new Logger("Sweep");
  const sweep = setInterval(() => {
    service
      .sweep()
      .then(() => audit.checkpointIfDue())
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
      audit,
    ),
    { logger: logLevels },
  );
  // Tool params (file contents, email bodies) can exceed the 100 kB default.
  app.useBodyParser("json", { limit: "5mb" });
  app.use(bodyErrorHandler);

  return {
    app,
    service,
    audit,
    close: async () => {
      clearInterval(sweep);
      await service.flushRefusals().catch(() => undefined);
      await audit.settled();
      service.close();
      await app.close();
      await worker?.close();
      await bull?.close();
      await closeDb();
    },
  };
}
