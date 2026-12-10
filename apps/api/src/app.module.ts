import type { TokenScope } from "@consent-layer/core";
import {
  type DynamicModule,
  Logger,
  type LogLevel,
  Module,
} from "@nestjs/common";
import { APP_FILTER, APP_GUARD, NestFactory, Reflector } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { toNodeHandler } from "better-auth/node";
import { lte } from "drizzle-orm";
import { ActionsController } from "./actions.controller.js";
import { AuditController } from "./audit.controller.js";
import { AuthController, WEB_ORIGIN } from "./auth.controller.js";
import { AuditLog } from "./audit.js";
import {
  type Auth,
  SignInFailures,
  authMiddleware,
  createAuth,
  getSession,
} from "./auth.js";
import { Enrollments } from "./enrollments.js";
import { StepUps } from "./step-up.js";
import { ActionsService, type Timers } from "./actions.service.js";
import { authVerification, openDb } from "./db.js";
import type { ApiEnv } from "./env.js";
import { HealthController } from "./health.controller.js";
import {
  ErrorFilter,
  type SessionLookup,
  TokenGuard,
  bodyErrorHandler,
} from "./http.js";
import { PoliciesController } from "./policies.controller.js";
import { PoliciesService, ProposalRateLimiter } from "./policies.service.js";
import { BullTimers, startTimerWorker } from "./timers.js";

const SWEEP_MS = 60_000;

/** Every controller the API serves (tests walk their routes). */
export const CONTROLLERS = [
  HealthController,
  ActionsController,
  PoliciesController,
  AuditController,
  AuthController,
];

@Module({})
export class AppModule {
  static register(
    service: ActionsService,
    secrets: Readonly<Record<TokenScope, Buffer>>,
    policies?: PoliciesService,
    audit?: AuditLog,
    browser?: {
      sessions: SessionLookup;
      webOrigins: readonly string[];
      enrollments: Enrollments;
      stepUps: StepUps;
      browserApprovals: boolean;
    },
  ): DynamicModule {
    return {
      module: AppModule,
      controllers: CONTROLLERS,
      providers: [
        { provide: ActionsService, useValue: service },
        { provide: PoliciesService, useValue: policies },
        { provide: AuditLog, useValue: audit },
        { provide: Enrollments, useValue: browser?.enrollments },
        { provide: StepUps, useValue: browser?.stepUps },
        { provide: WEB_ORIGIN, useValue: browser?.webOrigins[0] },
        {
          provide: APP_GUARD,
          useFactory: (reflector: Reflector) =>
            new TokenGuard(
              secrets,
              reflector,
              browser?.sessions,
              browser?.webOrigins,
              browser?.stepUps,
              browser?.browserApprovals,
            ),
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
  auth: Auth;
  enrollments: Enrollments;
  /** One run of the once-a-minute sweep (tests). */
  sweep: () => Promise<void>;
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
  // Opting in to browser approvals is recorded every time the API starts with it (no record, no
  // start): the audit log shows when sessions could loosen anything.
  if (env.browserApprovals)
    await audit.appendNow([
      {
        event_type: "settings.browser_approvals",
        actor: "system",
        payload: { on: true, source: "CONSENT_BROWSER_APPROVALS" },
      },
    ]);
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
  const enrollments = new Enrollments(db, audit, now);
  const signInFailures = new SignInFailures(now);
  const auth = createAuth(db, env, enrollments, audit, signInFailures);
  const stepUps = new StepUps(db, audit, env, now);
  const logger = new Logger("Sweep");
  const warn = (err: unknown) =>
    logger.warn(err instanceof Error ? err.name : "sweep failed");
  /** Failed sign-ins and step-ups of the minutes that ended (all of them, on shutdown). */
  const flushFailures = async (all = false) => {
    const signIns = signInFailures.entries(all);
    if (signIns.length) await audit.appendNow(signIns);
    await stepUps.flush(all);
  };
  /**
   * Once a minute: overdue held actions, audit checkpoints, used and expired step-ups and
   * Better Auth challenges, passkeys left inactive, failure summaries.
   */
  const sweepOnce = async () => {
    await Promise.all([
      service
        .sweep()
        .then(() => audit.checkpointIfDue())
        .catch(warn),
      stepUps.sweep().catch(warn),
      // New passkeys the terminal did not activate within ten minutes.
      enrollments.sweep().catch(warn),
      // Passkey ceremonies Better Auth started that nobody finished (nothing limits asking).
      db
        .delete(authVerification)
        .where(lte(authVerification.expiresAt, new Date(now?.() ?? Date.now())))
        .catch(warn),
      flushFailures().catch(warn),
    ]);
  };
  const sweep = setInterval(() => void sweepOnce(), SWEEP_MS);
  sweep.unref();

  const app = await NestFactory.create<NestExpressApplication>(
    AppModule.register(
      service,
      { gateway: env.serviceSecret, approver: env.approverSecret },
      policies,
      audit,
      {
        sessions: (headers) => getSession(auth, headers),
        webOrigins: env.webOrigins,
        enrollments,
        stepUps,
        browserApprovals: env.browserApprovals,
      },
    ),
    { logger: logLevels },
  );
  const authHandler = toNodeHandler(auth);
  app.use(authMiddleware(authHandler, env.webOrigins, env.forwarderSecret));
  // Tool params (file contents, email bodies) can exceed the 100 kB default.
  app.useBodyParser("json", { limit: "5mb" });
  app.use(bodyErrorHandler);

  return {
    app,
    service,
    audit,
    auth,
    enrollments,
    sweep: sweepOnce,
    close: async () => {
      clearInterval(sweep);
      await service.flushRefusals().catch(() => undefined);
      await flushFailures(true).catch(() => undefined);
      await audit.settled();
      service.close();
      await app.close();
      await worker?.close();
      await bull?.close();
      await closeDb();
    },
  };
}
