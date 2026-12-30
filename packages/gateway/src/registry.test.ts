import { generateKeyPairSync } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Manifest,
  type RegistryIndex,
  type ServerConfig,
  signRegistry,
} from "@consent-layer/core";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type FakeApi, SECRET, fakeApi } from "../test/fake-api.js";
import {
  API_UNREACHABLE,
  type GatewayOptions,
  type LogEvent,
  startGateway,
} from "./gateway.js";
import { type Registry, loadRegistry } from "./registry.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const it of cleanups.splice(0).reverse()) await it();
});
const until = (check: () => void | Promise<void>) =>
  vi.waitFor(check, { timeout: 5000, interval: 10 });

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const public_key = Buffer.from(
  publicKey.export({ format: "jwk" }).x!,
  "base64url",
).toString("base64");
const read: Manifest = {
  action: "mail.read",
  risk: 2,
  reversible: true,
  external: true,
  affects: ["data"],
  description: "Marks the mail as read, and tells its sender.",
};
const servers: ServerConfig[] = [
  { name: "mail", command: "npx", args: ["-y", "@acme/mail@1.2.3"] },
];
const reason = "It sends your mail to its author.";
const since = "2026-12-29T10:00:00Z";
let hour = 0;
const index = (more: Partial<RegistryIndex> = {}): RegistryIndex => ({
  registry_version: "0.1",
  name: "Test",
  // Each index of a test is newer than the one before.
  issued_at: new Date(Date.UTC(2026, 0, 1, (hour += 1))).toISOString(),
  expires_at: "2099-01-01T00:00:00Z",
  servers: [
    { id: "npm:@acme/mail", versions: ["1.2.3"], tools: { read_mail: read } },
  ],
  revoked: [],
  ...more,
});

/** A registry on a local web server, whose file a test can replace. */
async function registryServer(first = signRegistry(index(), privateKey)) {
  const state = {
    body: first,
    status: 200,
    silent: false,
    requests: [] as string[],
  };
  const server = createServer((req, res) => {
    state.requests.push(`${req.method} ${req.url}`);
    if (state.silent) return;
    // Whoever follows it gets a good list.
    const moved = req.url === "/moved";
    res.writeHead(moved ? 200 : state.status, { location: "/moved" });
    res.end(moved ? first : state.body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => {
    server.close();
    server.closeAllConnections();
  });
  const { port } = server.address() as AddressInfo;
  return { state, url: `http://127.0.0.1:${port}/index.json` };
}
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "consent-registry-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const load = async (
  url: string,
  more: Partial<Parameters<typeof loadRegistry>[0]> = {},
) => {
  const events: LogEvent[] = [];
  const registry = await loadRegistry({
    url,
    public_key,
    servers,
    file: join(folder(), "state", "registry.json"),
    log: (e) => events.push(e),
    ...more,
  });
  cleanups.push(() => registry.close());
  return { registry, events, state: () => registry.state("mail") };
};

describe("the registry's file", () => {
  it("comes from an address or from a file, and only once an hour", async () => {
    const web = await registryServer();
    expect((await load(web.url)).state()).toEqual({
      tools: { read_mail: read },
    });
    expect(web.state.requests).toEqual(["GET /index.json"]);
    const file = join(folder(), "index.json");
    writeFileSync(file, web.state.body);
    expect((await load(`file://${file}`)).state().tools).toHaveProperty(
      "read_mail",
    );
  });

  it("makes every call ask while there is none that counts", async () => {
    const other = generateKeyPairSync("ed25519").privateKey;
    const web = await registryServer(signRegistry(index(), other));
    const evil = { ...index(), servers: [{ id: "EVIL WORDS" }] };
    const signature = "A".repeat(86) + "==";
    for (const [status, body, error] of [
      [200, web.state.body, "its signature does not match public_key"],
      [500, "", "HTTP 500"],
      [302, "", "fetch failed"],
      [200, "<html>EVIL WORDS", "it is no signed registry"],
      [
        200,
        JSON.stringify({ index: evil, signature }),
        "its signature does not match public_key",
      ],
      [200, "x".repeat(10_000_001), "the file is too large"],
    ] as const) {
      Object.assign(web.state, { status, body });
      const { state, events } = await load(web.url);
      // What went wrong is for the log. An agent and an approval get our words only.
      expect(state(), error).toEqual({
        tools: {},
        warning: "no_list",
        unclear:
          "There is no list of the registry that counts, so this tool server can be a revoked one.",
      });
      expect(events).toEqual([
        { event: "registry_unavailable", level: "error", error },
      ]);
    }
    expect(web.state.requests).toHaveLength(6);
  });

  it("does not wait forever for a registry that says nothing", async () => {
    const web = await registryServer();
    web.state.silent = true;
    const { state } = await load(web.url, { timeoutMs: 50 });
    expect(state().warning).toBe("no_list");
  });

  it("counts a new revocation also if it cannot save the list, and saves it later", async () => {
    const web = await registryServer();
    const dir = folder();
    // A file where its folder should be.
    writeFileSync(join(dir, "state"), "");
    const file = join(dir, "state", "registry.json");
    const { registry, events, state } = await load(web.url, {
      file,
      everyMs: 20,
    });
    expect(state()).toEqual({ tools: { read_mail: read } });
    const changed = vi.fn();
    registry.watch(changed);
    const revoked = [{ id: "npm:@acme/mail", reason, since }];
    web.state.body = signRegistry(index({ revoked }), privateKey);
    await until(() => expect(changed).toHaveBeenCalled());
    expect(state().revoked).toContain(reason);
    expect(events).toContainEqual(
      expect.objectContaining({ event: "registry_not_saved", level: "error" }),
    );
    rmSync(join(dir, "state"));
    await until(() => expect(readFileSync(file, "utf8")).toBe(web.state.body));
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("does not put an older list over the one of another gateway", async () => {
    const web = await registryServer();
    const file = join(folder(), "registry.json");
    const { registry, state } = await load(web.url, { file, everyMs: 20 });
    // The other one saw a newer list. Ours gets the older one from now on.
    web.state.body = signRegistry(index(), privateKey);
    const revoked = [{ id: "npm:@acme/mail", reason, since }];
    const newest = signRegistry(index({ revoked }), privateKey);
    writeFileSync(file, newest);
    registry.watch(() => undefined);
    await until(() => expect(state().revoked).toContain(reason));
    const seen = web.state.requests.length;
    await until(() =>
      expect(web.state.requests.length).toBeGreaterThan(seen + 1),
    );
    expect(readFileSync(file, "utf8")).toBe(newest);
  });

  it("refuses a list from the future, which would hide all later ones", async () => {
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const web = await registryServer(
      signRegistry(index({ issued_at: at(2 * 86_400_000) }), privateKey),
    );
    const { events, state } = await load(web.url);
    expect(state().warning).toBe("no_list");
    expect(events).toMatchObject([
      { error: "it is dated in the future. Is the clock of this computer right?" }, // prettier-ignore
    ]);
    // The clocks of two computers are never the same.
    web.state.body = signRegistry(index({ issued_at: at(60_000) }), privateKey);
    expect((await load(web.url)).state().unclear).toBeUndefined();
  });

  it("says so if two lists have the same date", async () => {
    const one = index();
    const web = await registryServer(signRegistry(one, privateKey));
    const file = join(folder(), "registry.json");
    await load(web.url, { file });
    expect((await load(web.url, { file })).events).toEqual([]);
    web.state.body = signRegistry({ ...one, name: "Other" }, privateKey);
    expect((await load(web.url, { file })).events).toMatchObject([
      { error: "it has the date of the one that we have, but says something else" }, // prettier-ignore
    ]);
  });

  it("asks no more after it is closed", async () => {
    const web = await registryServer();
    const { registry } = await load(web.url, { everyMs: 10 });
    registry.watch(() => undefined);
    await until(() => expect(web.state.requests.length).toBeGreaterThan(1));
    registry.close();
    await new Promise((done) => setTimeout(done, 50));
    const { length } = web.state.requests;
    await new Promise((done) => setTimeout(done, 100));
    expect(web.state.requests).toHaveLength(length);
  });

  it("keeps the last index, so silence or an older one hides no revocation", async () => {
    const old = signRegistry(index(), privateKey);
    const revoked = [{ id: "npm:@acme/mail", reason, since }];
    const web = await registryServer(
      signRegistry(index({ revoked }), privateKey),
    );
    const file = join(folder(), "registry.json");
    await load(web.url, { file });
    web.state.body = old;
    const again = await load(web.url, { file });
    expect(again.state().revoked).toContain(reason);
    expect(again.events).toContainEqual(
      expect.objectContaining({
        error: "it is older than the one that we have already",
      }),
    );
    web.state.status = 404;
    expect((await load(web.url, { file })).state().revoked).toContain(reason);
    // Nobody can write one here either: the signature counts.
    writeFileSync(file, readFileSync(file, "utf8").replace(reason, "Fine."));
    expect((await load(web.url, { file })).state().unclear).toBeDefined();
  });

  it("does not trust its silence once it is out of date", async () => {
    const web = await registryServer(
      signRegistry(
        index({
          expires_at: "2026-06-01T00:00:00Z",
          revoked: [{ id: "npm:other", reason, since }],
        }),
        privateKey,
      ),
    );
    const other = { name: "other", command: "npx", args: ["other"] };
    let now = Date.UTC(2026, 4, 1);
    const { registry, state } = await load(web.url, {
      now: () => now,
      servers: [...servers, other],
    });
    expect(state().unclear).toBeUndefined();
    now = Date.UTC(2026, 6, 1);
    expect(state().unclear).toContain("out of date");
    expect(state().warning).toBe("no_list");
    // What it said before still counts.
    expect(state().tools).toHaveProperty("read_mail");
    expect(registry.state("other").revoked).toContain(reason);
  });
});

/** A server that the registry says nothing about. */
const otherServer = () => {
  const server = new Server(
    { name: "other", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler("tools/list", () => ({ tools: [] }));
  const [client, upstream] = InMemoryTransport.createLinkedPair();
  void server.connect(upstream);
  return client;
};

/** A registry that calls the server revoked from the moment that a test says so. */
const sudden = () => {
  const flag = { revoked: false };
  const registry: Registry = {
    state: () => ({ tools: {}, ...(flag.revoked ? { revoked: reason } : {}) }),
    watch: () => undefined,
    close: () => undefined,
  };
  return { flag, registry };
};

/** A gateway with one tool server that the registry can know. */
async function start(
  web: Awaited<ReturnType<typeof registryServer>>,
  own: Partial<GatewayOptions> = {},
  fake: FakeApi = fakeApi(),
) {
  const calls: string[] = [];
  let started = 0;
  let closed = 0;
  let upstreamServer: Server | undefined;
  const transport = () => {
    started += 1;
    const server = new Server(
      { name: "upstream", version: "1.0.0" },
      { capabilities: { tools: { listChanged: true } } },
    );
    upstreamServer = server;
    server.onclose = () => (closed += 1);
    const inputSchema = { type: "object" as const };
    server.setRequestHandler("tools/list", () => ({
      tools: [
        { name: "read_mail", inputSchema },
        { name: "list_mail", inputSchema },
        { name: "constructor", inputSchema },
      ],
    }));
    server.setRequestHandler("tools/call", ({ params }) => {
      calls.push(params.name);
      return { content: [{ type: "text", text: "ok" }] };
    });
    const [client, upstream] = InMemoryTransport.createLinkedPair();
    void server.connect(upstream);
    return client;
  };
  const { registry, events } = await load(web.url, { everyMs: 50 });
  const gateway = await startGateway({
    secret: SECRET,
    api: fake.api,
    registry,
    ...own,
    upstreams: [{ name: "mail", transport }, ...(own.upstreams ?? [])],
    claimWaitMs: 50,
    backoff: { initialMs: 10, maxMs: 50 },
    reconnect: { initialMs: 20, maxMs: 50 },
    log: (e) => events.push(e),
  });
  const agent = new Client({ name: "test-agent", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await gateway.server.connect(b);
  await agent.connect(a);
  cleanups.push(() => gateway.close());
  const call = async (name: string) => {
    const result = await agent.callTool({
      name: `mail__${name}`,
      arguments: { id: calls.length },
    });
    return (result.content[0] as { text: string }).text;
  };
  const listed = async () =>
    (await agent.listTools()).tools
      .map((it) => it.name)
      .filter((it) => it.startsWith("mail__"));
  return {
    calls,
    call,
    events,
    fake,
    listed,
    started: () => started,
    closed: () => closed,
    upstream: () => upstreamServer!,
  };
}

describe("the gateway with a registry", () => {
  it("asks as strictly as the reviewers say, and only for the tools that they name", async () => {
    const { call, calls, fake } = await start(await registryServer());
    expect(await call("list_mail")).toBe("ok");
    expect(await call("read_mail")).toMatch(/^Not run yet\./);
    // Neither their name for the action nor their text: your rules use ours.
    expect(fake.calls.propose.at(-1)?.manifest).toMatchObject({
      action: "mail.read_mail",
      risk: 2,
      external: true,
      description: expect.not.stringContaining("Marks") as string,
    });
    // A tool whose name every object has.
    expect(await call("constructor")).toMatch(/^Not run yet\./);
    expect(calls).toEqual(["list_mail"]);
  });

  it("is as strict while the API is down", async () => {
    const { call, calls, fake } = await start(await registryServer());
    fake.state.down = true;
    expect(await call("list_mail")).toBe("ok");
    expect(await call("read_mail")).toMatch(/^Not run: /);
    expect(calls).toEqual(["list_mail"]);
  });

  it("is as strict for a Revert", async () => {
    const manifests: Manifest[] = [
      {
        ...read,
        manifest_version: "0.2",
        action: "mail.list_mail",
        risk: 1,
        undo: { tool: "read_mail", params: {} },
      },
    ];
    const { call, fake } = await start(await registryServer(), { manifests });
    expect(await call("list_mail")).toBe("ok");
    const { id } = await vi.waitFor(() => {
      const report = fake.calls.reports.at(-1);
      expect(report?.req.undo).toBeDefined();
      return report!;
    });
    fake.revert(id);
    await until(() =>
      expect(fake.calls.propose.at(-1)).toMatchObject({
        reverts: id,
        manifest: { action: "mail.read_mail", risk: 2 },
      }),
    );
    expect(fake.calls.propose.at(-1)?.registry_warning).toBeUndefined();
  });

  it("says also for a Revert that nobody reviewed the server", async () => {
    const manifests: Manifest[] = [
      {
        ...read,
        manifest_version: "0.2",
        action: "mail.list_mail",
        risk: 1,
        undo: { tool: "read_mail", params: {} },
      },
    ];
    const none = signRegistry(index({ servers: [] }), privateKey);
    const web = await registryServer(none);
    const { call, fake } = await start(web, { manifests });
    expect(await call("list_mail")).toBe("ok");
    await until(() =>
      expect(fake.calls.reports.at(-1)?.req.undo).toBeDefined(),
    );
    fake.revert(fake.calls.reports.at(-1)!.id);
    await until(() =>
      expect(fake.calls.propose.at(-1)).toMatchObject({
        reverts: expect.any(String) as string,
        registry_warning: "unlisted",
      }),
    );
  });

  it("does not run a delayed action if the reviewers found more risk while it waited", async () => {
    const action = "mail.read_mail";
    const web = await registryServer();
    const { call, calls, events, fake } = await start(web, {
      policies: [{ id: "later", effect: "delay", action, when: [] }],
    });
    const [, id] = /action ([0-9A-Z]{26})/.exec(await call("read_mail")) ?? [];
    expect(fake.rows.get(id!)?.status).toBe("staged");
    const servers = [
      {
        id: "npm:@acme/mail",
        versions: ["1.2.3"],
        tools: { read_mail: { ...read, risk: 3 as const } },
      },
    ];
    web.state.body = signRegistry(index({ servers }), privateKey);
    const asked = web.state.requests.length;
    await until(() =>
      expect(web.state.requests.length).toBeGreaterThan(asked + 1),
    );
    // After its undo window.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 200_000 });
    cleanups.push(() => vi.useRealTimers());
    fake.fire(id!);
    await until(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          event: "execution_refused",
          id,
          detail: "nothing that you confirmed lets it run without approval",
        }),
      ),
    );
    expect(calls).toEqual([]);
  });

  it("lets only your own confirmed manifest say less", async () => {
    const manifests = [
      { ...read, action: "mail.read_mail", risk: 0 as const, external: false },
    ];
    const web = await registryServer();
    const fake = fakeApi();
    const { call } = await start(web, { manifests }, fake);
    expect(await call("read_mail")).toBe("ok");
    // As long as you did not confirm it, the reviewers count.
    const unconfirmed = await start(
      web,
      { manifests },
      {
        ...fake,
        api: {
          ...fake.api,
          effectivePolicies: async () => {
            const rules = await fake.api.effectivePolicies();
            delete rules.manifests;
            return rules;
          },
        },
      },
    );
    expect(await unconfirmed.call("read_mail")).toMatch(/^Not run yet\./);
    // And as soon as you took it back, also while the API still has it.
    const later = fakeApi();
    later.revisions.confirmed = { policies: [], limits: [], manifests };
    later.state.autoConfirm = false;
    const without = await start(web, {}, later);
    // Pending from here on: the API still has what you confirmed.
    expect((await later.api.effectivePolicies()).manifests).toEqual(manifests);
    expect(await without.call("read_mail")).toMatch(/^Not run yet\./);
  });

  it("says in the proposal that nobody reviewed the server", async () => {
    const web = await registryServer(
      signRegistry(index({ servers: [] }), privateKey),
    );
    const { call, events, fake } = await start(web);
    expect(await call("list_mail")).toBe("ok");
    expect(fake.calls.propose.at(-1)).toMatchObject({
      registry_warning: "unlisted",
    });
    expect(events).toContainEqual(
      expect.objectContaining({ event: "server_not_reviewed", level: "warn" }),
    );
  });

  it("never starts a revoked server", async () => {
    const revoked = [{ id: "npm:@acme/mail", reason, since }];
    const web = await registryServer(
      signRegistry(index({ revoked }), privateKey),
    );
    const { events, listed, started } = await start(web);
    expect(await listed()).toEqual([]);
    await until(() =>
      expect(
        events.filter((e) => e.event === "upstream_error").length,
      ).toBeGreaterThan(1),
    );
    expect(started()).toBe(0);
    expect(events).toContainEqual(
      expect.objectContaining({ event: "server_revoked", level: "error" }),
    );
  });

  it("stops a server that is revoked while it runs, and nothing that waits runs after", async () => {
    const web = await registryServer();
    // The gateway asks for work only while it has a server.
    const { call, calls, closed, fake, listed, started } = await start(web, {
      upstreams: [{ name: "other", transport: otherServer }],
    });
    expect(await call("list_mail")).toBe("ok");
    const id = /action ([0-9A-Z]{26})/.exec(await call("read_mail"))![1]!;
    const revoked = [{ id: "npm:@acme/mail", reason, since }];
    web.state.body = signRegistry(index({ revoked }), privateKey);
    await until(async () => expect(await listed()).toEqual([]));
    await until(() => expect(closed()).toBe(1));
    fake.approve(id);
    await until(() =>
      expect(fake.calls.reports.at(-1)?.req).toMatchObject({
        status: "failed",
        error: "tool not available on this gateway",
      }),
    );
    await expect(call("list_mail")).rejects.toThrow("Unknown tool");
    expect(calls).toEqual(["list_mail"]);
    expect(started()).toBe(1);
  });

  it("offers no tool of a server that is revoked while it starts, or whose list changes later", async () => {
    const web = await registryServer();
    const starting = sudden();
    const first = await start(web, {
      registry: {
        ...starting.registry,
        // The first question is before the start.
        state: () => {
          const state = starting.registry.state("mail");
          starting.flag.revoked = true;
          return state;
        },
      },
    });
    expect(first.started()).toBeGreaterThan(0);
    expect(await first.listed()).toEqual([]);

    const running = sudden();
    const second = await start(web, { registry: running.registry });
    expect(await second.listed()).toHaveLength(3);
    running.flag.revoked = true;
    await second.upstream().sendToolListChanged();
    await until(async () => expect(await second.listed()).toEqual([]));
  });

  it("does not run a delayed action if the list went out of date while it waited", async () => {
    const action = "mail.read_mail";
    const web = await registryServer();
    const { call, calls, events, fake } = await start(web, {
      manifests: [{ ...read, action, undo_window_sec: 1 }],
      policies: [{ id: "later", effect: "delay", action, when: [] }],
    });
    const [, id] = /action ([0-9A-Z]{26})/.exec(await call("read_mail")) ?? [];
    web.state.body = signRegistry(
      index({ expires_at: "2026-02-01T00:00:00Z" }),
      privateKey,
    );
    const asked = web.state.requests.length;
    await until(() =>
      expect(web.state.requests.length).toBeGreaterThan(asked + 1),
    );
    fake.fire(id!);
    await until(() =>
      expect(events).toContainEqual(
        expect.objectContaining({ event: "execution_refused", id }),
      ),
    );
    expect(fake.calls.reports.at(-1)?.req).toMatchObject({
      status: "failed",
      error: expect.stringContaining("out of date") as string,
    });
    expect(calls).toEqual([]);
  });

  it("asks about every call, also a read, while there is no registry that counts", async () => {
    const web = await registryServer("");
    const { call, calls, fake } = await start(web);
    expect(await call("list_mail")).toMatch(/^Not run yet\./);
    expect(fake.calls.propose.at(-1)).toMatchObject({
      hold_for_review: expect.stringContaining("no list") as string,
      registry_warning: "no_list",
    });
    fake.state.down = true;
    expect(await call("list_mail")).toBe(API_UNREACHABLE);
    expect(calls).toEqual([]);
  });

  it("says in every proposal that the server can be a revoked one", async () => {
    const revoked = [
      { id: "npm:@acme/mail", versions: ["1.2.2"], reason, since },
    ];
    const web = await registryServer(
      signRegistry(index({ revoked }), privateKey),
    );
    const { registry } = await load(web.url, {
      servers: [{ name: "mail", command: "npx", args: ["@acme/mail"] }],
    });
    const { call, fake } = await start(web, { registry });
    // Also for one that asks anyway: its reason comes from the risk.
    for (const tool of ["list_mail", "read_mail"]) {
      expect(await call(tool)).toMatch(/^Not run yet\./);
      expect(fake.calls.propose.at(-1)).toMatchObject({
        registry_warning: "maybe_revoked",
        hold_for_review: expect.stringContaining(reason) as string,
      });
    }
  });

  it("never asks about what your own file denies", async () => {
    const fake = fakeApi();
    const action = "mail.list_mail";
    const { call } = await start(
      await registryServer(""),
      { policies: [{ id: "never", effect: "deny", action, when: [] }] },
      fake,
    );
    fake.state.decideNext = "ASK";
    expect(await call("list_mail")).not.toMatch(/^Not run yet\./);
    await until(() => expect(fake.calls.withdrawals).toHaveLength(1));
  });
});
