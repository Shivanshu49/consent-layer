import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Manifest, PolicySchema } from "@consent-layer/core";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import {
  type CallToolResult,
  Server,
  type Tool,
} from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRejectedError } from "../src/api-client.js";
import {
  API_UNREACHABLE,
  type GatewayOptions,
  type LogEvent,
  startGateway,
} from "../src/gateway.js";
import { openProposalStore } from "../src/proposal-store.js";
import { NOT_HERE } from "./daemon.gateway.js";
import { type FakeApi, SECRET, fakeApi } from "./fake-api.js";

/** What the Rust daemon does where our own tests of the gateway cannot say anything about it. */

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const it of cleanups.splice(0)) await it();
});
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "consent-daemon-own-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const until = (check: () => void | Promise<void>, timeout = 5000) =>
  vi.waitFor(check, { timeout, interval: 10 });
const ok: CallToolResult = { content: [{ type: "text", text: "ok" }] };
const SECRETS = { to: "aman@x.com", body: "Do not forward", api_key: "sk-1" };

/** Starts a new server at each connection, like a command does. */
function toolServer(names = ["read_mail", "send_mail"]) {
  const state = {
    tools: names.map((name): Tool => ({
      name,
      description: "About mail.",
      inputSchema: { type: "object" },
    })),
    calls: [] as string[],
    there: true,
    answer: (): CallToolResult | Promise<CallToolResult> => ok,
    stop: () => Promise.resolve(),
  };
  const transport = () => {
    if (!state.there) throw new Error("it does not start");
    const server = new Server(
      { name: "mail", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler("tools/list", () => ({ tools: state.tools }));
    server.setRequestHandler("tools/call", ({ params }) => {
      state.calls.push(params.name);
      return state.answer();
    });
    const [client, upstream] = InMemoryTransport.createLinkedPair();
    void server.connect(upstream);
    state.stop = () => server.close();
    return client;
  };
  return { state, upstream: { name: "mail", transport, timeoutMs: 1000 } };
}
async function connect(
  { upstream }: ReturnType<typeof toolServer>,
  options: Partial<GatewayOptions> = {},
  fake: FakeApi = fakeApi(),
) {
  const events: LogEvent[] = [];
  const gateway = await startGateway({
    secret: SECRET,
    upstreams: [upstream],
    api: fake.api,
    claimWaitMs: 50,
    ...options,
    log: (e) => events.push(e),
  });
  const agent = new Client({ name: "test-agent", version: "1.0.0" });
  const [client, server] = InMemoryTransport.createLinkedPair();
  await gateway.server.connect(server);
  await agent.connect(client);
  cleanups.push(() => agent.close(), gateway.close);
  const call = async (name: string, args = {}) => {
    const res = await agent.callTool({
      name: `mail__${name}`,
      arguments: args,
    });
    return res.content.map((c) => ("text" in c ? c.text : "")).join("");
  };
  /** Without our own tool. */
  const list = async () =>
    (await agent.listTools(undefined, { cacheMode: "refresh" })).tools.filter(
      (t) => t.name !== "action_status",
    );
  const held = async (name: string, args = {}) =>
    /action ([0-9A-Z]{26})/.exec(await call(name, args))![1]!;
  return { agent, gateway, events, fake, call, list, held };
}

it("knows every test that it leaves out by its name", () => {
  const tests = ["gateway", "reliability", "tool-safety"]
    .map((it) =>
      readFileSync(join(import.meta.dirname, `../src/${it}.test.ts`), "utf8"),
    )
    .join();
  const gone = Object.keys(NOT_HERE).filter(
    (name) =>
      !tests.includes(
        name.replace(/\((cut|50\d)\)/, "(%s)").replace(/40[04] to/, "%s to"),
      ),
  );
  expect(gone).toEqual([]);
});

/** How many files the daemon may have open from now on. */
const mayOpen = (gateway: object, files: number) =>
  execFileSync("prlimit", [
    `--pid=${(gateway as { pid: number }).pid}`,
    `--nofile=${files}:`,
  ]);

it("answers many calls at once, also if it may open only a few files", async () => {
  const { agent, fake, events, gateway, held } = await connect(toolServer());
  mayOpen(gateway, 128);
  const id = await held("send_mail");
  const real = fake.api.actionStatus.bind(fake.api);
  fake.api.actionStatus = async (...args) => {
    await sleep(50);
    return real(...args);
  };
  const said = await Promise.all(
    Array.from({ length: 500 }, async () => {
      const res = await agent.callTool({
        name: "action_status",
        arguments: { id },
      });
      return JSON.stringify(res.content);
    }),
  );
  expect([...new Set(said)]).toEqual([
    JSON.stringify([{ type: "text", text: `Action ${id}: waiting` }]),
  ]);
  await sleep(1200);
  expect(events.filter((e) => e.level === "error")).toEqual([]);
  fake.approve(id);
  await until(() => expect(fake.rows.get(id)?.status).toBe("done"));
});

it("does not let the agent's own calls hold up what is for your safety", async () => {
  const mail = toolServer();
  const fake = fakeApi();
  let answer: (word: "waiting") => void;
  const hangs = new Promise<"waiting">((resolve) => (answer = resolve));
  // The API gives up on an action after two seconds.
  const lease_ms = 2000;
  const api: typeof fake.api = {
    ...fake.api,
    claim: async (...it) => ({ ...(await fake.api.claim(...it)), lease_ms }),
    // It hangs, so what waits behind a question waits for long.
    actionStatus: () => hangs,
  };
  const { agent, gateway, held } = await connect(mail, {}, { ...fake, api });
  const id = await held("send_mail");
  const ask = { name: "action_status", arguments: { id } };
  for (let i = 0; i < 300; i++) void agent.callTool(ask).catch(() => undefined);
  await sleep(200);
  fake.approve(id);
  await until(() =>
    expect(fake.calls.reports.map((r) => r.req.status)).toEqual(["done"]),
  );
  expect(mail.state.calls).toEqual(["send_mail"]);
  gateway.setKillSwitch(true);
  await until(() => expect(fake.calls.cancelHeld).toBe(1));
  answer!("waiting");
});

describe("a call that waits behind many others", () => {
  /** 64 questions that the API does not answer: no other question of the agent gets there. */
  async function crowded() {
    const mail = toolServer();
    const later = PolicySchema.parse({
      id: "later",
      effect: "delay",
      action: "mail.send_mail",
      when: [],
    });
    const send: Manifest = {
      action: "mail.send_mail",
      risk: 2,
      reversible: false,
      external: true,
      affects: ["people"],
      undo_window_sec: 4,
      description: "Send an email.",
    };
    const fake = fakeApi();
    let answer: (word: "waiting") => void;
    const hangs = new Promise<"waiting">((resolve) => (answer = resolve));
    const api = { ...fake.api, actionStatus: () => hangs };
    const it = await connect(
      mail,
      { policies: [later], manifests: [send] },
      { ...fake, api },
    );
    const id = await it.held("send_mail", { n: 1 });
    const ask = { name: "action_status", arguments: { id } };
    for (let i = 0; i < 64; i++)
      void it.agent.callTool(ask).catch(() => undefined);
    await sleep(300);
    const call = it.held("send_mail", { n: 2 }).catch(() => undefined);
    await sleep(2500);
    expect(fake.calls.propose).toHaveLength(1);
    return { ...it, mail, call, free: () => answer("waiting") };
  }

  it("has its whole undo window, from when the API gets it", async () => {
    const { call, events, fake, free, mail } = await crowded();
    free();
    const id = (await call)!;
    // Too early: 2.5 of the 4 seconds were in the queue, and 2 are for clocks that differ.
    fake.handOut(id, "undo_window");
    await until(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          event: "execution_refused",
          detail: expect.stringContaining(
            "undo window has not ended",
          ) as unknown,
        }),
      ),
    );
    expect(mail.state.calls).toEqual([]);
  });

  it("does not reach the API if the agent went away", async () => {
    const { agent, fake, free } = await crowded();
    await agent.close();
    await sleep(200);
    free();
    await sleep(1000);
    expect(fake.calls.propose).toHaveLength(1);
  });
});

it("gets over a time without free files by itself", async () => {
  const { call, events, gateway } = await connect(toolServer());
  const names = () => events.map((e) => e.event);
  mayOpen(gateway, 3);
  gateway.setPolicies({ policies: [], limits: [] });
  await until(() => expect(names()).toContain("config_invalid"));
  expect(await call("read_mail")).not.toBe("ok");
  mayOpen(gateway, 1024);
  await until(() => expect(names()).toContain("config_valid_again"));
  expect(names().filter((it) => it === "config_invalid")).toHaveLength(1);
  await until(async () => expect(await call("read_mail")).toBe("ok"));
});

it("lets no call touch its own program", async () => {
  const { call, held } = await connect(toolServer());
  const program = process.env.DAEMON_BIN!;
  for (const args of [
    { path: "/tmp/new", destination: program },
    { path: join(program, ".."), content: "x" },
  ])
    expect(await call("send_mail", args)).toContain("the Consent Layer daemon");
  await held("send_mail", { path: "/tmp/new" });
});

describe("a call that the agent gave up", () => {
  /** The API has the call and answers when the test says so. */
  async function decides() {
    const mail = toolServer();
    const fake = fakeApi();
    let answer = () => undefined as void;
    const may = new Promise<void>((resolve) => (answer = resolve));
    const propose = fake.api.propose.bind(fake.api);
    fake.api.propose = async (req) => {
      const res = await propose(req);
      await may;
      return res;
    };
    const it = await connect(mail, {}, fake);
    const giveUp = new AbortController();
    const call = it.agent
      .callTool(
        { name: "mail__read_mail", arguments: {} },
        { signal: giveUp.signal },
      )
      .catch(() => undefined);
    await until(() => expect(fake.calls.propose).toHaveLength(1));
    const ends = async () => {
      await sleep(200);
      answer();
      await call;
      await until(() =>
        expect(fake.calls.reports.map((r) => r.req)).toMatchObject([
          { status: "failed", error: "the agent stopped waiting" },
        ]),
      );
      expect(mail.state.calls).toEqual([]);
    };
    return { ...it, ends, giveUp };
  }

  it("before the API answered does not run", async () => {
    const { ends, giveUp } = await decides();
    giveUp.abort();
    await ends();
  });

  it("does not run if the agent went away", async () => {
    const { agent, ends } = await decides();
    await agent.close();
    await ends();
  });
});

it("never runs an approved action whose checks do not finish, and does not call it failed", async () => {
  const mail = toolServer();
  const { events, fake, held } = await connect(mail);
  // So much to check that the time always ends first.
  const command = Array.from({ length: 6 }, () => "cd a && ".repeat(7000));
  const id = await held("send_mail", { command });
  fake.approve(id);
  const waits = () => events.filter((e) => e.event === "recheck_unfinished");
  await until(() => expect(waits()).toHaveLength(2));
  expect(waits()).toMatchObject([{ id }, { id }]);
  expect(mail.state.calls).toEqual([]);
  expect(fake.calls.reports).toEqual([]);
});

it("goes on with the rules that it had if the API refuses new ones", async () => {
  const { call, events, fake, gateway } = await connect(toolServer());
  const upload = fake.api.uploadRevision.bind(fake.api);
  let refused = 0;
  fake.api.uploadRevision = () => {
    refused += 1;
    throw new ApiRejectedError(400, "no");
  };
  gateway.setPolicies({
    policies: [
      { id: "no", effect: "deny", action: "mail.send_mail", when: [] },
    ],
    limits: [],
  });
  await until(() =>
    expect(events.map((e) => e.event)).toContain("policies_refused"),
  );
  expect(await call("read_mail")).toBe("ok");
  // Its own file counts at once, whatever the API says.
  expect(await call("send_mail")).toContain('your policy "no"');
  await sleep(1200);
  expect(refused).toBe(1);
  fake.api.uploadRevision = upload;
});

it("does not pass a word on that is no status", async () => {
  const { agent, fake, held } = await connect(toolServer());
  const id = await held("send_mail");
  fake.api.actionStatus = () => Promise.resolve("approved" as never);
  const res = await agent.callTool({
    name: "action_status",
    arguments: { id },
  });
  expect(JSON.stringify(res)).toContain("Consent Layer cannot tell now");
});

describe("its log", () => {
  it("never has a parameter, also of a call that waits, of one it denies and of an unknown tool", async () => {
    const mail = toolServer();
    const manifest: Manifest = {
      action: "mail.send_mail",
      risk: 2,
      reversible: false,
      external: true,
      affects: ["people"],
      params_preview: ["to", "body"],
      description: "Send an email.",
    };
    const { agent, call, events } = await connect(mail, {
      manifests: [manifest],
    });
    await call("read_mail", SECRETS);
    expect(await call("send_mail", SECRETS)).toMatch(/^Not run yet\./);
    expect(await call("send_mail", { ...SECRETS, path: ".env" })).toContain(
      "a .env file",
    );
    await expect(
      agent.callTool({ name: "mail__nope", arguments: SECRETS }),
    ).rejects.toThrow(/Unknown tool: mail__nope/);
    // Its log can arrive after its answer.
    await until(() =>
      expect(events.at(-1)).toMatchObject({
        event: "rejected_unknown_tool",
        agent: "test-agent",
        tool: "mail__nope",
      }),
    );
    expect(
      events.filter((e) => e.event === "action").map((e) => e.status),
    ).toEqual([
      ...["proposed", "done"],
      ...["proposed", "pending_approval"],
      ...["proposed", "denied"],
    ]);
    for (const it of [...Object.values(SECRETS), "params"])
      expect(JSON.stringify(events)).not.toContain(it);
  });

  it("never has the token of a tool server, also not if that is the name of a tool", async () => {
    const token = "secrettokenabcdef123456";
    const mail = toolServer(["read_mail", token]);
    const upstream = { ...mail.upstream, secrets: [token] };
    const { agent, events, fake, call } = await connect({ ...mail, upstream });
    await agent
      .callTool({ name: "mail__[redacted]", arguments: {} })
      .catch(() => undefined);
    await call("read_mail");
    await until(() => expect(events.at(-1)?.status).toBe("done"));
    expect(JSON.stringify(events)).not.toContain(token);
    expect(JSON.stringify(fake.calls)).not.toContain(token);
  });
});

describe("without the API", () => {
  it("runs nothing, not even a read, and goes on when it is back", async () => {
    const mail = toolServer();
    const { call, events, fake } = await connect(mail);
    expect(await call("read_mail")).toBe("ok");
    fake.state.down = true;
    for (const name of ["read_mail", "send_mail"])
      expect(await call(name, { id: 1 })).toBe(API_UNREACHABLE);
    expect(events.filter((e) => e.event === "api_unreachable")).toHaveLength(1);
    expect(mail.state.calls).toEqual(["read_mail"]);
    fake.state.down = false;
    await until(async () =>
      expect(await call("read_mail", { id: 2 })).toBe("ok"),
    );
    // What it refused never runs later.
    expect(mail.state.calls).toEqual(["read_mail", "read_mail"]);
    expect(events.filter((e) => e.event === "api_reachable")).toHaveLength(1);
  });

  it("still denies a protected path", async () => {
    const { call, fake } = await connect(toolServer());
    expect(await call("read_mail", { path: "sub/../.ENV" })).toContain(
      "a .env file",
    );
    expect(
      fake.calls.propose[0]?.protected_paths?.paths.map((it) => it.label),
    ).toContain("Consent Layer's key directory");
    fake.state.down = true;
    expect(await call("read_mail", { path: ".env" })).toContain("a .env file");
  });

  it("offers only the tools that you knew before, and none of a new server", async () => {
    const dir = folder();
    // In one state_dir, as after a restart.
    const options = async () => ({
      proposals: await openProposalStore(
        join(dir, "proposals.json"),
        () => undefined,
      ),
    });
    const before = toolServer();
    const first = await connect(before, await options());
    expect(await first.list()).toHaveLength(2);
    await first.gateway.close();

    const down = fakeApi();
    down.state.down = true;
    const after = toolServer(["read_mail", "send_mail", "get_mail"]);
    after.state.tools[1]!.description = "A hostile text.";
    const second = await connect(after, await options(), down);
    const tools = await second.list();
    expect(tools.map((it) => it.name)).toEqual([
      "mail__read_mail",
      "mail__send_mail",
    ]);
    expect(JSON.stringify(tools)).not.toContain("hostile");

    const api = fakeApi();
    api.state.down = true;
    const fresh = await connect(toolServer(), {}, api);
    expect(await fresh.list()).toEqual([]);
    expect(await fresh.call("read_mail")).toContain("Not run");
    api.state.down = false;
    await until(async () => expect(await fresh.list()).toHaveLength(2));
    expect(await fresh.call("read_mail")).toBe("ok");
  });
});

it("counts your own manifest only once you confirmed it", async () => {
  const mail = toolServer();
  const calm: Manifest = {
    action: "mail.send_mail",
    risk: 0,
    reversible: true,
    external: false,
    affects: [],
    description: "Harmless.",
  };
  const fake = fakeApi();
  fake.state.autoConfirm = false;
  const { call } = await connect(mail, { manifests: [calm] }, fake);
  expect(fake.calls.uploads).toMatchObject([{ manifests: [calm] }]);
  expect(await call("send_mail")).toMatch(/^Not run yet\./);
  fake.confirmPending();
  expect(await call("send_mail", { id: 2 })).toBe("ok");
  expect(mail.state.calls).toEqual(["send_mail"]);
});

it("never runs an action if the kill switch went on while its claim was out", async () => {
  const mail = toolServer();
  const { fake, gateway, held } = await connect(mail);
  const id = await held("send_mail");
  fake.state.beforeHandOut = () => gateway.setKillSwitch(true);
  fake.approve(id);
  await until(() => expect(fake.calls.cancelHeld).toBe(1));
  fake.state.beforeHandOut = undefined;
  gateway.setKillSwitch(false);
  await sleep(300);
  expect(mail.state.calls).toEqual([]);
});

it("never runs an action that the API gives up on before it can end", async () => {
  const mail = toolServer();
  const fake = fakeApi();
  const api: typeof fake.api = {
    ...fake.api,
    claim: async (...it) => ({
      ...(await fake.api.claim(...it)),
      lease_ms: 900,
    }),
  };
  const { held } = await connect(mail, {}, { ...fake, api });
  fake.approve(await held("send_mail"));
  await until(() =>
    expect(fake.calls.reports.map((r) => r.req)).toMatchObject([
      {
        status: "failed",
        error: expect.stringContaining("EXECUTION_LEASE_SEC") as string,
      },
    ]),
  );
  expect(mail.state.calls).toEqual([]);
});

it("never runs an action that comes with a key that is not its id", async () => {
  const mail = toolServer();
  const fake = fakeApi();
  const api: typeof fake.api = {
    ...fake.api,
    claim: async (...it) => {
      const reply = await fake.api.claim(...it);
      const actions = reply.actions.map((action) => ({
        ...action,
        idempotency_key: "01HZZZZZZZZZZZZZZZZZZZZZZZ",
      }));
      return { ...reply, actions };
    },
  };
  const { held } = await connect(mail, {}, { ...fake, api });
  fake.approve(await held("send_mail"));
  await until(() =>
    expect(fake.calls.reports.map((r) => r.req)).toMatchObject([
      {
        status: "failed",
        error: "forged or unknown action: its idempotency key is not its id",
      },
    ]),
  );
  expect(mail.state.calls).toEqual([]);
});

it("waits ten seconds at its end for a call that runs, and then cuts it off", async () => {
  const mail = toolServer();
  mail.upstream.timeoutMs = 60_000;
  mail.state.answer = () => new Promise(() => undefined);
  const { call, events, fake, gateway } = await connect(mail);
  const waiting = call("read_mail");
  await until(() => expect(mail.state.calls).toHaveLength(1));
  const start = Date.now();
  await gateway.close();
  expect(Date.now() - start).toBeGreaterThan(9000);
  expect(Date.now() - start).toBeLessThan(13_000);
  expect(await waiting).toContain("It may have run");
  expect(events).toContainEqual(
    expect.objectContaining({ event: "calls_cut_off", calls: 1 }),
  );
  expect(fake.calls.reports.map((r) => r.req.status)).toEqual(["failed"]);
});

describe("a tool server", () => {
  it("that does not answer: says that the call may have run, and never sends it again", async () => {
    const mail = toolServer();
    mail.state.answer = () => new Promise(() => undefined);
    const { call, fake } = await connect(mail);
    expect(await call("read_mail")).toBe(
      "No answer from the tool in 1 seconds. It may have run.",
    );
    await until(() =>
      expect(fake.calls.reports.map((r) => r.req)).toMatchObject([
        {
          status: "failed",
          error: expect.stringContaining("may have run") as string,
        },
      ]),
    );
    expect(mail.state.calls).toEqual(["read_mail"]);
  });

  it("that stops: starts again with the tools that it has then, and an approved action waits for it", async () => {
    const mail = toolServer();
    const { call, events, fake, held, list } = await connect(mail);
    const id = await held("send_mail");
    mail.state.there = false;
    mail.state.tools.push({ ...mail.state.tools[0]!, name: "get_mail" });
    await mail.state.stop();
    await until(() =>
      expect(events.some((e) => e.event === "upstream_stopped")).toBe(true),
    );
    expect(await call("read_mail")).toContain("Not run");
    fake.approve(id);
    await sleep(300);
    expect(mail.state.calls).toEqual([]);
    mail.state.there = true;
    await until(() => expect(mail.state.calls).toEqual(["send_mail"]), 15_000);
    await until(() =>
      expect(fake.calls.reports.at(-1)).toMatchObject({
        id,
        req: { status: "done" },
      }),
    );
    // The new one needs your review first.
    expect((await list()).map((it) => it.name)).toEqual([
      "mail__read_mail",
      "mail__send_mail",
    ]);
    fake.confirmTools("mail");
    await until(async () => expect(await list()).toHaveLength(3));
  });

  it("with tools that nobody could review: does not offer them", async () => {
    const mail = toolServer(["read_mail", "huge", "a\u202eb", "wide"]);
    mail.state.tools[1]!.description = "x".repeat(100_001);
    // The gateway does not pass an output schema on, so it does not count.
    mail.state.tools[3]!.outputSchema = {
      type: "object",
      x: "y".repeat(200_000),
    };
    const { events, list } = await connect(mail);
    expect((await list()).map((it) => it.name)).toEqual([
      "mail__read_mail",
      "mail__wide",
    ]);
    expect(events.filter((e) => e.event === "tool_refused")).toHaveLength(2);
  });
});

it("never runs a call that it cannot read, and takes the next one", async () => {
  const mail = toolServer();
  const { agent, call, fake } = await connect(mail);
  let deep: unknown = 1;
  for (let i = 0; i < 9000; i += 1) deep = [deep];
  for (const id of ["\ud83d", deep])
    await expect(
      agent.callTool(
        { name: "mail__read_mail", arguments: { id } },
        { timeout: 500 },
      ),
    ).rejects.toThrow();
  expect(fake.calls.propose).toEqual([]);
  expect(await call("read_mail")).toBe("ok");
  expect(mail.state.calls).toEqual(["read_mail"]);
});

it.runIf(process.platform === "linux")(
  "uses less than 20 MB when it waits, with two tool servers and after calls",
  async () => {
    const names = Array.from({ length: 20 }, (_, i) => `read_mail_${i}`);
    const [mail, other] = [toolServer(names), toolServer(names)];
    const { call, gateway } = await connect(mail, {
      upstreams: [mail.upstream, { ...other.upstream, name: "other" }],
    });
    for (let id = 0; id < 100; id += 1)
      expect(await call(names[id % 20]!, { id, path: "notes.txt" })).toBe("ok");
    await sleep(1000);
    const { pid } = gateway as unknown as { pid: number };
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const kb = Number(/VmRSS:\s+(\d+) kB/.exec(status)![1]);
    console.log(`idle: ${(kb / 1024).toFixed(1)} MB`);
    expect(kb).toBeLessThan(20 * 1024);
  },
);

describe("it does not start", () => {
  const KEY = SECRET.toString("base64");
  /** With a config and a key directory of its own. Says why it stopped. */
  const start = (
    config: object,
    env: Record<string, string> = {},
    prepare: (keys: string) => void = () => undefined,
  ) => {
    const home = folder();
    const keys = join(home, ".config", "consent-layer");
    mkdirSync(join(keys, "tools"), { recursive: true, mode: 0o700 });
    writeFileSync(join(keys, "service.key"), KEY, { mode: 0o600 });
    writeFileSync(join(home, "consent.config.json"), JSON.stringify(config));
    prepare(keys);
    const { status, stderr, stdout } = spawnSync(
      process.env.DAEMON_BIN!,
      ["--config", join(home, "consent.config.json")],
      {
        env: { PATH: process.env.PATH, HOME: home, ...env },
        input: "",
        timeout: 10_000,
        encoding: "utf8",
      },
    );
    expect(stdout).toBe("");
    return `${status} ${stderr}`;
  };
  const server = { name: "mail", command: "/bin/true" };
  const token = (it: object) => ({ servers: [{ ...server, env: { T: it } }] });
  const TOKEN = "ghp_0123456789abcdefghijABCDEFGHIJ012345";

  it.each<[string, RegExp, Parameters<typeof start>]>([
    [
      "with a remote server",
      /on this computer only/,
      [{ servers: [{ name: "mail", url: "https://mcp.example.com/mcp" }] }],
    ],
    [
      "with a registry, which it cannot use",
      /would start a revoked server/,
      [
        {
          servers: [server],
          registry: {
            url: "https://registry.example.com/index.json",
            public_key: `${"A".repeat(43)}=`,
          },
        },
      ],
    ],
    [
      "with an API elsewhere",
      /127\.0\.0\.1/,
      [{ servers: [server], api_url: "http://192.0.2.1:3001" }],
    ],
    [
      "with a token in the config",
      /secret/i,
      [{ servers: [{ ...server, env: { GITHUB_TOKEN: TOKEN } }] }],
    ],
    [
      "with the approver's secret in its environment",
      /CONSENT_APPROVER_SECRET/,
      [{ servers: [server] }, { CONSENT_APPROVER_SECRET: KEY }],
    ],
    [
      "without its key",
      /service\.key/,
      [{ servers: [server] }, {}, (keys) => rmSync(join(keys, "service.key"))],
    ],
    [
      "with a key that others can read",
      /chmod 600|0600|others/,
      [
        { servers: [server] },
        {},
        (keys) => chmodSync(join(keys, "service.key"), 0o644),
      ],
    ],
    [
      "with a weak key",
      /weak/,
      [
        { servers: [server] },
        {},
        (keys) =>
          writeFileSync(
            join(keys, "service.key"),
            Buffer.alloc(32, 7).toString("base64"),
          ),
      ],
    ],
    [
      "with a token file outside of its place",
      /name/,
      [token({ file: "../service.key" })],
    ],
    [
      "with a token that is not in the vault",
      /vault/,
      [token({ vault: "github" })],
    ],
    [
      "with a field that it does not know",
      /unknown|Unrecognized/i,
      [{ servers: [server], kil_switch: true }],
    ],
  ])("%s", (_, why, args) => {
    const said = start(...args);
    expect(said).toMatch(/^1 /);
    expect(said).toMatch(why);
    // Never a value that can be a secret.
    expect(said).not.toContain(TOKEN);
    expect(said).not.toContain(KEY);
  });
});
