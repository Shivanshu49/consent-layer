import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type ClaimResponse,
  ClaimResponseSchema,
  type KillSwitchResponse,
  KillSwitchResponseSchema,
  type Manifest,
  type Policy,
  type OwnManifests,
  type PolicySet,
  type ProposeRequest,
  type ProposeResponse,
  ProposeResponseSchema,
  RevisionViewSchema,
  SERVICE_TOKEN_TTL_MS,
  gatewayHash,
  heldParamsHash,
  requestBinding,
  approverPublicKey,
  protectedChecks,
  signServiceToken,
  toolHash,
} from "@consent-layer/core";
import pg from "pg";
import { ulid } from "ulid";
import { inject, vi } from "vitest";
import type { ActionView, Timers } from "../src/actions.service.js";
import { createApi } from "../src/app.module.js";
import { migrateDb } from "../src/db.js";
import type { ChatOptions } from "../src/chat.js";
import type { SsoOptions } from "../src/sso.js";
import type { ApiEnv } from "../src/env.js";
import type { LLMProvider } from "../src/policy-compiler.js";
import type { PushTransport } from "../src/push.js";
import { newVapidKey, parseVapidKey } from "../src/web-push.js";

/** Where the approvals app is served in tests (the passkey origin). */
export const WEB_ORIGIN = "http://localhost:3000";
export const GATEWAY = ulid();
export const OTHER_GATEWAY = ulid();
export const BODY = "Quarterly numbers attached, do not forward";

export const SEND: Manifest = {
  action: "gmail.send",
  risk: 2,
  reversible: false,
  external: true,
  affects: ["people"],
  params_preview: ["to", "subject"],
  description: "Send an email.",
};
export const READ: Manifest = {
  action: "gmail.read",
  risk: 0,
  reversible: true,
  external: false,
  affects: ["data"],
  description: "Read mail.",
};
/** Your own manifests, as `setRules` confirms them: without that they make nothing looser. */
export const OWN: OwnManifests = {
  manifests: [SEND, READ],
  aliases: {
    "mail.send_email": SEND.action,
    "mail.list_messages": READ.action,
  },
};
/** A read call: its own tool and params, so it never matches a held send. */
export const READ_CALL = {
  manifest: READ,
  tool: "list_messages",
  params: { folder: "inbox" },
} satisfies Partial<ProposeRequest>;
export const DELAY_SENDS: Policy = {
  id: "undo-sends",
  effect: "delay",
  action: "gmail.send",
  when: [],
};

export const proposal = (
  over: Partial<ProposeRequest> = {},
): ProposeRequest => ({
  id: ulid(),
  gateway_id: GATEWAY,
  agent: "test-agent",
  server: "mail",
  tool: "send_email",
  manifest: SEND,
  manifest_source: "local",
  params: { to: "bob@example.com", subject: "Hi", body: BODY },
  provenance: "agent",
  kill_switch: false,
  protected_paths: { base_dir: "/work", home_dir: "/home/test", paths: [] },
  ...over,
});

/** Records what would have been scheduled; tests call fire/expire themselves. */
export class StubTimers implements Timers {
  readonly calls: { name: "fire" | "expire"; id: string; at: Date }[] = [];
  fire(id: string, at: Date) {
    this.calls.push({ name: "fire", id, at });
    return Promise.resolve();
  }
  expire(id: string, at: Date) {
    this.calls.push({ name: "expire", id, at });
    return Promise.resolve();
  }
}

export interface Reply {
  status: number;
  body: unknown;
}

/**
 * Starts the API without its own sweep. That runs once a minute of real time, so on a slow machine
 * it falls into a test and runs or expires what the test has just moved the clock past. A test that
 * wants a sweep calls `t.sweep()`.
 */
async function listen(app: Awaited<ReturnType<typeof createApi>>["app"]) {
  const spy = vi.spyOn(globalThis, "setInterval");
  await app.listen(0, "127.0.0.1");
  const sweeps = spy.mock.results.filter(
    (_, i) => spy.mock.calls[i]?.[1] === 60_000,
  );
  spy.mockRestore();
  if (sweeps.length !== 1) throw new Error("Did not find the API's own sweep");
  clearInterval(sweeps[0]!.value as NodeJS.Timeout);
}

/**
 * Until all three workers that check a call are ready (as core's test/warm-checks.ts). Before that,
 * a burst of calls on a busy machine gets ASK ("checks are busy"), whatever the policies say.
 */
async function warmChecks() {
  const read = () =>
    protectedChecks({ action: "fs.read", params: { path: "a" }, risk: 0 });
  while (
    (await Promise.all([read(), read(), read()])).some((c) => c.unfinished)
  );
}

/** A real API on a random port, against the shared test containers, with a settable clock. */
/** URL for `database` as `user` (the owner's host and port). */
function urlFor(database: string, user?: { name: string; password: string }) {
  const url = new URL(inject("ownerUrl"));
  url.pathname = `/${database}`;
  if (user) {
    url.username = user.name;
    url.password = user.password;
  }
  return url.toString();
}

export async function startTestApi({
  env: overrides = {},
  realTimers = false,
  freshDatabase = false,
  pushTransport,
  chatOptions,
  ssoOptions,
  llm,
}: {
  env?: Partial<ApiEnv>;
  realTimers?: boolean;
  /** A database of its own (for tests that tamper with the audit log). */
  freshDatabase?: boolean;
  /** Where the API's pushes go; the real fetch by default (no test subscribes). */
  pushTransport?: PushTransport;
  chatOptions?: ChatOptions;
  ssoOptions?: SsoOptions;
  llm?: LLMProvider;
} = {}) {
  let database = new URL(inject("ownerUrl")).pathname.slice(1);
  if (freshDatabase) {
    database = `t_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: inject("ownerUrl") });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();
  }
  const runtime = {
    name: inject("runtimeUser"),
    password: inject("runtimePassword"),
  };
  // approver.key: the user's terminal has it, the API only its public key.
  const approverSecret = randomBytes(32);
  const env: ApiEnv = {
    // The API runs as the runtime role; migrations (and the grants) as the owner.
    databaseUrl: urlFor(database, runtime),
    migrationDatabaseUrl: urlFor(database),
    redisUrl: inject("redisUrl"),
    port: 0,
    host: "127.0.0.1",
    dataKey: randomBytes(32),
    serviceSecret: randomBytes(32),
    approverPublicKey: approverPublicKey(approverSecret),
    auditKey: randomBytes(32),
    sessionSecret: randomBytes(32),
    forwarderSecret: randomBytes(32),
    vapidKey: parseVapidKey(newVapidKey()),
    webOrigins: [WEB_ORIGIN],
    rpId: "localhost",
    // An anchor file of its own per test API.
    auditAnchorFile: join(
      mkdtempSync(join(tmpdir(), "consent-anchor-")),
      "audit-checkpoints.log",
    ),
    trustModelSocket: join(
      mkdtempSync(join(tmpdir(), "consent-model-")),
      "trust-model.sock",
    ),
    askExpiryMs: 3_600_000,
    leaseMs: 600_000,
    // Generous for the test gateway (confirmed); the defaults for unconfirmed ones.
    rates: {
      confirmedPerMin: 100_000,
      unconfirmedPerMin: 20,
      unconfirmedGlobalPerMin: 60,
    },
    ...overrides,
  };
  // As in containers: the migration step runs first, and the API never gets the owner's URL.
  if (env.container) {
    await migrateDb(env.databaseUrl, urlFor(database));
    delete env.migrationDatabaseUrl;
  }
  let now = Date.now();
  const timers = new StubTimers();
  const api = await createApi(env, {
    logLevels: ["error", "warn"],
    llm,
    chatOptions,
    ssoOptions,
    ...(pushTransport ? { pushTransport } : {}),
    ...(realTimers ? {} : { timers, now: () => now }),
  });
  await listen(api.app);
  await api.sweep();
  await warmChecks();
  const base = await api.app.getUrl();
  // The owner: tests inspect (and tamper with) the database through it.
  const sql = new pg.Pool({ connectionString: urlFor(database) });

  // Approver tokens are bound to their one request, as the CLIs sign them.
  const tokens = {
    gateway: () => signServiceToken(env.serviceSecret, "gateway"),
    /** As the gateway of v0.1.0 signs its requests. */
    old: () => {
      // One reading: a token that lives 1 ms too long is refused.
      const iat = Date.now();
      const payload = Buffer.from(
        JSON.stringify({
          sub: "gateway",
          iat,
          exp: iat + SERVICE_TOKEN_TTL_MS,
        }),
      ).toString("base64url");
      const mac = createHmac("sha256", env.serviceSecret)
        .update(`consent-layer/token/v1/gateway\n${payload}`)
        .digest("base64url");
      return `${payload}.${mac}`;
    },
    approver: (method: string, path: string, body?: unknown) =>
      signServiceToken(
        approverSecret,
        "approver",
        Date.now(),
        requestBinding(method, path, body),
      ),
  };
  /** As the gateway by default; pass a token (or null for none) to test the guard. */
  const call = async (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    token: string | null = tokens.gateway(),
  ): Promise<Reply> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  };
  /** As the user: approve, deny, cancel, read, kill switch. */
  const user = (method: "GET" | "POST", path: string, body?: unknown) =>
    call(method, path, body, tokens.approver(method, path, body));
  const ok = async (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    as: "gateway" | "approver" = "gateway",
  ) => {
    const reply = await call(
      method,
      path,
      body,
      as === "approver"
        ? tokens.approver(method, path, body)
        : tokens.gateway(),
    );
    if (reply.status !== 200)
      throw new Error(
        `${method} ${path}: ${reply.status} ${JSON.stringify(reply.body)}`,
      );
    return reply.body;
  };

  const proposeRaw = async (
    over: Partial<ProposeRequest> = {},
  ): Promise<ProposeResponse> =>
    ProposeResponseSchema.parse(await ok("POST", "/actions", proposal(over)));
  /** What a yes to a change of the rules names: its content, and the rules that it replaces. */
  const reviewed = async ({ content_hash }: { content_hash: string }) => ({
    content_hash,
    against: (
      (await ok("GET", "/policies/effective", undefined, "approver")) as {
        confirmed_revision: string | null;
      }
    ).confirmed_revision,
  });
  let activeRules = "";
  const setRules = async (rules: PolicySet, gateway_id = GATEWAY) => {
    const set = { ...OWN, ...rules };
    const key = JSON.stringify(set);
    if (key === activeRules) return;
    const revision = RevisionViewSchema.parse(
      await ok("POST", "/policies/revisions", { gateway_id, ...set }),
    );
    if (revision.status === "pending")
      await ok(
        "POST",
        `/policies/revisions/${revision.id}/confirm`,
        await reviewed(revision),
        "approver",
      );
    activeRules = key;
  };

  return {
    env,
    /** What approver.key holds: the user's, never given to the API. */
    approverSecret,
    /** The API's base URL, e.g. http://127.0.0.1:41234. */
    base,
    service: api.service,
    audit: api.audit,
    /** The runtime role's own connection (what the API uses), to test its privileges. */
    runtimeUrl: env.databaseUrl,
    /** The runtime role's name, to revoke and grant its privileges in tests. */
    runtimeRole: runtime.name,
    /** One run of the API's once-a-minute sweep. */
    sweep: () => api.sweep(),
    timers,
    tokens,
    call,
    user,
    reviewed,
    approve: async (id: string) => {
      const { params } = await api.service.params(id);
      return user("POST", `/actions/${id}/approve`, {
        content_hash: heldParamsHash(params),
      });
    },
    changeGateway: async (id: string, op: "confirm" | "revoke") => {
      const { body } = await user("GET", "/gateways");
      const gateway = (body as Parameters<typeof gatewayHash>[0][]).find(
        (g) => g.id === id,
      );
      if (!gateway) throw new Error("Unknown test gateway");
      return user("POST", `/gateways/${id}/${op}`, {
        content_hash: gatewayHash(gateway),
      });
    },
    clock: {
      now: () => now,
      advance: (ms: number) => {
        now += ms;
      },
    },
    /** Uploads a revision as the test gateway and confirms it as the approver. */
    rules: setRules,
    /**
     * Proposes as the test gateway, with `policies`/`limits` as the confirmed rules (none if not
     * given): what a proposal carried before P1.4b. Use proposeRaw to keep the current rules.
     */
    propose: async ({
      policies,
      limits,
      manifests = OWN.manifests!,
      ...over
    }: Partial<ProposeRequest> &
      Partial<PolicySet> = {}): Promise<ProposeResponse> => {
      await setRules({
        policies: policies ?? [],
        limits: limits ?? [],
        manifests,
      });
      return proposeRaw(over);
    },
    proposeRaw,
    /** The definition of send_email as a gateway uploads it: the first one is known at once. */
    define: async (description = "Sends.", server = "mail") => {
      const tool = { name: "send_email", description };
      const { review } = (await ok("POST", "/tools/definitions", {
        ...{ gateway_id: OTHER_GATEWAY, server, tools: [tool] },
      })) as { review: string | null };
      return { review, tool_hash: toolHash(tool) };
    },
    get: async (id: string) =>
      (await ok("GET", `/actions/${id}`, undefined, "approver")) as ActionView,
    claim: async (gateway_id = GATEWAY, wait_ms = 0): Promise<ClaimResponse> =>
      ClaimResponseSchema.parse(
        await ok("POST", "/executions/claim", {
          gateway_id,
          servers: ["mail"],
          wait_ms,
        }),
      ),
    /** Claims until nothing is left (one claim hands out at most 10). */
    claimAll: async (gateway_id = GATEWAY): Promise<string[]> => {
      const all: string[] = [];
      for (;;) {
        const { actions } = ClaimResponseSchema.parse(
          await ok("POST", "/executions/claim", {
            gateway_id,
            servers: ["mail"],
            wait_ms: 0,
          }),
        );
        if (actions.length === 0) return all.sort();
        all.push(...actions.map((a) => a.id));
      }
    },
    killSwitch: async (on: boolean): Promise<KillSwitchResponse> =>
      KillSwitchResponseSchema.parse(
        await ok("POST", "/kill-switch", { on }, "approver"),
      ),
    /** Raw row, to check what is really stored. */
    row: async (id: string) => {
      const { rows } = await sql.query<{
        status: string;
        params_ciphertext: Buffer | null;
        params_nonce: Buffer | null;
        gateway_id: string | null;
        status_reason: string | null;
      }>("select * from actions where id = $1", [id]);
      if (!rows[0]) throw new Error(`no row ${id}`);
      return rows[0];
    },
    sql,
    /**
     * Race barrier: holds the row lock on `id`, queues the ops behind it one by one (each seen
     * waiting in pg_stat_activity before the next starts), then releases them all at once. They
     * genuinely compete for the lock, and Postgres' FIFO lock queue grants it in `ops` order.
     */
    contend: async <T>(id: string, ops: (() => Promise<T>)[]): Promise<T[]> => {
      const client = await sql.connect();
      const waiting = async (n: number) => {
        for (let i = 0; i < 200; i += 1) {
          // The lock holder's transaction can miss connections opened after its first snapshot.
          const { rows } = await sql.query<{ n: number }>(
            "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()",
          );
          if ((rows[0]?.n ?? 0) >= n) return;
          await sleep(5);
        }
        throw new Error(`only some of ${n} ops queued on the lock`);
      };
      try {
        await client.query("begin");
        await client.query("select 1 from actions where id = $1 for update", [
          id,
        ]);
        const running: Promise<T>[] = [];
        for (const [i, op] of ops.entries()) {
          const started = op();
          // Attach a handler now; the result is awaited below.
          started.catch(() => undefined);
          running.push(started);
          await waiting(i + 1);
        }
        await client.query("commit");
        return await Promise.all(running);
      } catch (err) {
        await client.query("rollback");
        throw err;
      } finally {
        client.release();
      }
    },
    reset: async () => {
      await sql.query(
        "truncate actions, approvals, organisation, members, undo_calls, trust, policy_revisions, gateways, tool_pins, tool_reviews, tool_servers",
      );
      await sql.query(
        "truncate push_subscriptions, auth_session, auth_passkey, auth_password, auth_verification, auth_rate_limit, auth_enrollment_codes, auth_step_ups, device_requests_seen, approver_tokens_seen",
      );
      await sql.query("update settings set kill_switch = false");
      // The test gateway is one the user has confirmed: it shares the user's limits.
      await sql.query(
        "insert into gateways (id, confirmed_at, first_seen_at, last_seen_at) values ($1, now(), now(), now())",
        [GATEWAY],
      );
      activeRules = "";
      timers.calls.length = 0;
      // Forward, never back: each test starts in a fresh rate-limit minute.
      now = Math.max(Date.now(), now) + 120_000;
    },
    close: async () => {
      await api.close();
      await sql.end();
    },
  };
}
export type TestApi = Awaited<ReturnType<typeof startTestApi>>;
