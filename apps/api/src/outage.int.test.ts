import { once } from "node:events";
import { type AddressInfo, type Socket, connect, createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { ulid } from "ulid";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
} from "vitest";
import {
  DELAY_SENDS,
  READ_CALL,
  type TestApi,
  proposal,
  startTestApi,
} from "../test/harness.js";

/**
 * Postgres or Redis goes away while the API runs. Nothing may be allowed, approved or run because
 * of it, and the API goes on by itself when the service is back.
 */

type Mode = "up" | "gone" | "hangs";
/** Stands in front of a service, and can take it away. */
async function proxy(target: URL) {
  let mode: Mode = "up";
  const pairs = new Set<[Socket, Socket]>();
  const server = createServer((client) => {
    if (mode === "gone") return client.destroy();
    const upstream = connect(Number(target.port), target.hostname);
    const pair: [Socket, Socket] = [client, upstream];
    pairs.add(pair);
    for (const [a, b] of [pair, [upstream, client]] as const) {
      a.on("error", () => undefined);
      a.on("close", () => {
        b.destroy();
        pairs.delete(pair);
      });
      a.pipe(b);
      if (mode === "hangs") a.pause();
    }
    return undefined;
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as AddressInfo).port);
  return {
    url: url.toString(),
    set: (next: Mode) => {
      mode = next;
      for (const pair of pairs)
        for (const socket of pair) {
          if (next === "gone") socket.destroy();
          else if (next === "hangs") socket.pause();
          else socket.resume();
        }
    },
    close: () => {
      for (const [a] of pairs) a.destroy();
      server.close();
    },
  };
}
type Proxy = Awaited<ReturnType<typeof proxy>>;

const within = async (check: () => Promise<boolean>, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100))
    if (await check()) return;
  throw new Error("It did not come back.");
};

describe("Postgres", () => {
  let t: TestApi;
  let db: Proxy;
  beforeAll(async () => {
    const url = new URL(inject("ownerUrl"));
    url.username = inject("runtimeUser");
    url.password = inject("runtimePassword");
    db = await proxy(url);
    t = await startTestApi({ env: { databaseUrl: db.url } });
    await t.reset();
  });
  afterAll(async () => {
    await t.close();
    db.close();
  });

  it.each<Mode>(["gone", "hangs"])(
    "%s: nothing is allowed, approved or run, and then it goes on",
    async (mode) => {
      const waiting = await t.propose();
      const approved = await t.propose({
        params: { to: "other@example.com", n: mode },
      });
      expect((await t.approve(approved.id)).status).toBe(200);
      const { params } = await t.service.params(waiting.id);
      expect(params).toBeDefined();

      db.set(mode);
      const read = proposal(READ_CALL);
      const replies = await Promise.all([
        t.call("GET", "/health"),
        t.call("POST", "/actions", read),
        t.call("POST", "/actions", proposal()),
        t.call("POST", "/executions/claim", {
          gateway_id: read.gateway_id,
          servers: ["mail"],
          wait_ms: 0,
        }),
        t.user("POST", `/actions/${waiting.id}/approve`, {
          content_hash: "0".repeat(64),
        }),
        t.user("POST", "/kill-switch", { on: false }),
      ]);
      // No decision, no action and no change: only errors.
      expect(replies.map((r) => r.status)).toEqual(Array(6).fill(503));
      expect(JSON.stringify(replies)).not.toMatch(
        /ALLOW|executing|consent_app/,
      );

      db.set("up");
      await within(async () => (await t.call("GET", "/health")).status === 200);
      // What was asked meanwhile is not recorded as allowed.
      const { rows } = await t.sql.query<{ id: string; status: string }>(
        "select id, status from actions where id = $1",
        [read.id],
      );
      expect(rows).toEqual([]);
      expect((await t.get(waiting.id)).status).toBe("pending_approval");
      // The approved one still runs, once.
      expect((await t.claim()).actions.map((a) => a.id)).toEqual([approved.id]);
      expect((await t.proposeRaw(READ_CALL)).decision).toBe("ALLOW");
    },
    60_000,
  );
});

describe("Postgres stops answering in the middle", () => {
  let t: TestApi;
  let db: Proxy;
  let owner: pg.Client;
  beforeAll(async () => {
    const url = new URL(inject("ownerUrl"));
    url.username = inject("runtimeUser");
    url.password = inject("runtimePassword");
    db = await proxy(url);
    t = await startTestApi({ env: { databaseUrl: db.url } });
    owner = new pg.Client({ connectionString: inject("ownerUrl") });
    await owner.connect();
  });
  beforeEach(async () => {
    await t.reset();
    await t.rules({ policies: [], limits: [] });
  });
  afterAll(async () => {
    await owner.end();
    await t.close();
    db.close();
  });

  it("of a transaction: no other request commits it", async () => {
    await t.user("POST", "/kill-switch", { on: true });
    // The change is made, and waits for the audit log's lock. The answer to that never comes.
    await owner.query("select pg_advisory_lock($1)", [0x434c0003]);
    const off = t.user("POST", "/kill-switch", { on: false });
    await sleep(1500);
    db.set("hangs");
    await sleep(200);
    await owner.query("select pg_advisory_unlock($1)", [0x434c0003]);
    expect((await off).status).toBe(503);
    db.set("up");
    for (const n of [1, 2, 3])
      expect(
        (await t.proposeRaw({ ...READ_CALL, params: { n } })).kill_switch,
      ).toBe(true);
    const { rows } = await owner.query("select kill_switch from settings");
    expect(rows).toEqual([{ kill_switch: true }]);
  }, 60_000);

  it("of more transactions than the pool has connections: it goes on", async () => {
    const claim = () =>
      t.call("POST", "/executions/claim", {
        gateway_id: ulid(),
        servers: ["mail"],
        wait_ms: 0,
      });
    await Promise.all(Array.from({ length: 40 }, claim));
    db.set("hangs");
    const stuck = await Promise.all(Array.from({ length: 25 }, claim));
    expect(new Set(stuck.map((r) => r.status))).toEqual(new Set([503]));
    db.set("up");
    await within(async () => (await claim()).status === 200, 5000);
    const after = await Promise.all(Array.from({ length: 40 }, claim));
    expect(new Set(after.map((r) => r.status))).toEqual(new Set([200]));
  }, 60_000);
});

describe("Redis", () => {
  it.each<Mode>(["gone", "hangs"])(
    "%s: decisions work, a delayed action runs after its time and not before, and the API stops",
    async (mode) => {
      const redis = await proxy(new URL(inject("redisUrl")));
      const t = await startTestApi({
        env: { redisUrl: redis.url },
        realTimers: true,
      });
      try {
        await t.reset();
        const manifest = { ...proposal().manifest, undo_window_sec: 1 };
        const manifests = [manifest, READ_CALL.manifest];
        await t.rules({ policies: [DELAY_SENDS], limits: [], manifests });
        redis.set(mode);
        expect((await t.proposeRaw(READ_CALL)).decision).toBe("ALLOW");
        const staged = await t.proposeRaw({ manifest });
        expect(staged.status).toBe("staged");
        await t.sweep();
        expect((await t.claim()).actions).toEqual([]);
        await sleep(1100);
        // The timer is lost. The sweep, once a minute, finds the action.
        await t.sweep();
        expect((await t.claim()).actions.map((a) => a.id)).toEqual([staged.id]);
      } finally {
        const start = Date.now();
        await t.close();
        redis.close();
        expect(Date.now() - start).toBeLessThan(8000);
      }
    },
    60_000,
  );
});
