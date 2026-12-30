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
import { lt, lte } from "drizzle-orm";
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
import { Chat, type ChatOptions } from "./chat.js";
import { DeviceKeys } from "./device.js";
import { Enrollments } from "./enrollments.js";
import { Passwords } from "./password.js";
import { StepUps } from "./step-up.js";
import { ActionsService, type Timers } from "./actions.service.js";
import {
  type Db,
  approverTokensSeen,
  authSession,
  authVerification,
  rateCounters,
  openDb,
  openRuntimeDb,
} from "./db.js";
import type { ApiEnv } from "./env.js";
import { HealthController } from "./health.controller.js";
import {
  ErrorFilter,
  type SessionLookup,
  TokenGuard,
  bodyErrorHandler,
  hashBody,
  requestLog,
  signReplies,
} from "./http.js";
import { JsonLog } from "./log.js";
import { PoliciesController } from "./policies.controller.js";
import { type LLMProvider, PolicyCompiler } from "./policy-compiler.js";
import { PushController } from "./push.controller.js";
import { Push, type PushTransport } from "./push.js";
import { PoliciesService, ProposalRateLimiter } from "./policies.service.js";
import { BullTimers, closeSoon, startTimerWorker } from "./timers.js";
import { Team } from "./team.service.js";
import { TeamController } from "./team.controller.js";
import { ToolsController } from "./tools.controller.js";
import { ToolsService } from "./tools.service.js";
import { Sso, type SsoOptions } from "./sso.js";
import { TrustController } from "./trust.controller.js";
import { TrustService } from "./trust.service.js";

const SWEEP_MS = 60_000;

/** Every controller the API serves (tests walk their routes). */
export const CONTROLLERS = [
  HealthController,
  ActionsController,
  PoliciesController,
  ToolsController,
  TrustController,
  AuditController,
  AuthController,
  PushController,
  TeamController,
];

@Module({})
export class AppModule {
  static register(
    service: ActionsService,
    keys: Readonly<Record<TokenScope, Buffer>>,
    policies?: PoliciesService,
    audit?: AuditLog,
    browser?: {
      sessions: SessionLookup;
      webOrigins: readonly string[];
      enrollments: Enrollments;
      passwords: Passwords;
      stepUps: StepUps;
      devices: DeviceKeys;
      push: Push;
    },
    db?: Db,
    compiler = new PolicyCompiler(),
    tools?: ToolsService,
    trust?: TrustService,
    team?: Team,
  ): DynamicModule {
    return {
      module: AppModule,
      controllers: CONTROLLERS,
      providers: [
        { provide: ActionsService, useValue: service },
        { provide: PoliciesService, useValue: policies },
        { provide: ToolsService, useValue: tools },
        { provide: TrustService, useValue: trust },
        { provide: Team, useValue: team },
        { provide: PolicyCompiler, useValue: compiler },
        { provide: AuditLog, useValue: audit },
        { provide: Enrollments, useValue: browser?.enrollments },
        { provide: Passwords, useValue: browser?.passwords },
        { provide: StepUps, useValue: browser?.stepUps },
        { provide: Push, useValue: browser?.push },
        { provide: WEB_ORIGIN, useValue: browser?.webOrigins[0] },
        {
          provide: APP_GUARD,
          useFactory: (reflector: Reflector) =>
            new TokenGuard(
              keys,
              reflector,
              browser?.sessions,
              browser?.webOrigins,
              browser?.stepUps,
              browser?.devices,
              db,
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
 * Builds the API and migrates Postgres (not in a container: the migration step does). Call
 * `app.listen()` to start serving and run the timer worker, push recovery and the once-a-minute
 * sweep.
 */
export async function createApi(
  env: ApiEnv,
  {
    timers,
    now,
    logLevels = ["error", "warn", "log"],
    pushTransport,
    chatOptions,
    ssoOptions,
    llm,
  }: {
    timers?: Timers;
    now?: () => number;
    logLevels?: LogLevel[];
    /** Where pushes go (tests record them); fetch by default. */
    pushTransport?: PushTransport;
    /** Fake chat services and short waits, in tests only. */
    chatOptions?: ChatOptions;
    ssoOptions?: SsoOptions;
    llm?: LLMProvider;
  } = {},
): Promise<Api> {
  const { db, close: closeDb } = env.container
    ? await openRuntimeDb(env.databaseUrl)
    : await openDb(env.databaseUrl, env.migrationDatabaseUrl);
  const bull = timers ? undefined : new BullTimers(env.redisUrl);
  const audit = new AuditLog(db, env.auditKey, now, env.auditAnchorFile);
  const policies = new PoliciesService(db, audit, now);
  const tools = new ToolsService(db, audit, policies, now);
  const trust = new TrustService(
    db,
    audit,
    env.serviceSecret,
    env.trustModelSocket,
    now,
  );
  const limiter = new ProposalRateLimiter(db, "proposals", env.rates, now);
  const push = new Push(
    db,
    audit,
    env.vapidKey,
    Math.round(env.askExpiryMs / 1000),
    now,
    pushTransport,
  );
  const service = new ActionsService(
    db,
    env,
    timers ?? bull!,
    policies,
    tools,
    trust,
    limiter,
    audit,
    now,
    (exceptPasskeyId) => {
      push.notify(exceptPasskeyId);
      chat?.notify();
    },
  );
  const chat =
    env.chat && new Chat(db, service, env.chat, env.webOrigins, chatOptions);
  const enrollments = new Enrollments(db, audit, now);
  const signInFailures = new SignInFailures(now);
  const passwords = new Passwords(db, audit, env.dataKey, now);
  const sso =
    env.sso &&
    new Sso(
      db,
      audit,
      env.sso,
      env.dataKey,
      env.webOrigins[0]!,
      now,
      ssoOptions,
    );
  const auth = createAuth(
    db,
    env,
    enrollments,
    audit,
    passwords,
    signInFailures,
    sso,
  );
  const stepUps = new StepUps(db, audit, env, now);
  const devices = new DeviceKeys(db, now);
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
   * Better Auth challenges, phone request proofs past their window, passkeys left inactive,
   * failure summaries.
   */
  const sweepOnce = async () => {
    await Promise.all([
      service
        .sweep()
        .then(() => audit.checkpointIfDue())
        .catch(warn),
      stepUps.sweep().catch(warn),
      devices.sweep().catch(warn),
      push.resume().catch(warn),
      // Token verification uses wall time, independent of the action timers.
      db
        .delete(approverTokensSeen)
        .where(lte(approverTokensSeen.expiresAt, new Date()))
        .catch(warn),
      db
        .delete(rateCounters)
        .where(
          lt(
            rateCounters.minute,
            Math.floor((now?.() ?? Date.now()) / 60_000) - 1,
          ),
        )
        .catch(warn),
      // New passkeys the terminal did not activate within ten minutes.
      enrollments.sweep().catch(warn),
      // Expired owner sessions no longer authenticate anything.
      db
        .delete(authSession)
        .where(lte(authSession.expiresAt, new Date(now?.() ?? Date.now())))
        .catch(warn),
      // Passkey ceremonies Better Auth started that nobody finished (nothing limits asking). It
      // sets and checks their expiry with wall time.
      db
        .delete(authVerification)
        .where(lte(authVerification.expiresAt, new Date()))
        .catch(warn),
      flushFailures().catch(warn),
    ]);
  };

  const app = await NestFactory.create<NestExpressApplication>(
    AppModule.register(
      service,
      { gateway: env.serviceSecret, approver: env.approverPublicKey },
      policies,
      audit,
      {
        sessions: (headers) => getSession(auth, db, headers),
        webOrigins: env.webOrigins,
        enrollments,
        passwords,
        stepUps,
        devices,
        push,
      },
      db,
      new PolicyCompiler(llm, now),
      tools,
      trust,
      new Team(db, audit, now),
    ),
    { logger: new JsonLog(logLevels) },
  );
  const authHandler = toNodeHandler(auth);
  // First, so every request leaves a line, also those Better Auth or the forwarder check answer.
  app.use(requestLog());
  app.use(signReplies(env.serviceSecret));
  app.use(
    authMiddleware(
      authHandler,
      env.webOrigins,
      env.forwarderSecret,
      env.container,
    ),
  );
  // Tool params (file contents, email bodies) can exceed the 100 kB default.
  app.useBodyParser("json", { limit: "5mb", verify: hashBody });
  app.use(bodyErrorHandler);

  // A recovered push or an overdue expiry can prompt an immediate GET /push/waiting.
  let worker: ReturnType<typeof startTimerWorker> | undefined;
  let sweep: NodeJS.Timeout | undefined;
  let activeSweep: Promise<void> = Promise.resolve();
  const runSweep = () => {
    const next = activeSweep.then(() => sweepOnce());
    activeSweep = next.catch(() => undefined);
    return next;
  };
  app.getHttpServer().once("listening", () => {
    void runSweep();
    if (bull) worker = startTimerWorker(env.redisUrl, service);
    sweep = setInterval(() => void runSweep(), SWEEP_MS).unref();
    chat?.start();
  });

  return {
    app,
    service,
    audit,
    auth,
    enrollments,
    sweep: runSweep,
    close: async () => {
      clearInterval(sweep);
      push.close();
      chat?.close();
      service.close();
      await app.close();
      await Promise.all([worker && closeSoon(worker), bull?.close()]);
      await activeSweep;
      await service.flushRefusals().catch(() => undefined);
      await flushFailures(true).catch(() => undefined);
      await audit.settled();
      await closeDb();
    },
  };
}
