import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { type GatewayOptions, type LogEvent, startGateway } from "./gateway.js";
import { loadRegistry } from "./registry.js";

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
  const state = { body: first, status: 200, requests: [] as string[] };
  const server = createServer((req, res) => {
    state.requests.push(`${req.method} ${req.url}`);
    res.writeHead(state.status, { location: "http://127.0.0.1:9/" });
    res.end(state.body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => server.close());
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
    const wrong = await load(web.url);
    expect(wrong.state().unclear).toContain("does not match public_key");
    expect(wrong.events).toMatchObject([{ event: "registry_unavailable" }]);
    for (const [status, body] of [
      [500, ""],
      [302, ""],
      [200, "<html>"],
      [200, "x".repeat(10_000_001)],
    ] as const) {
      Object.assign(web.state, { status, body });
      expect((await load(web.url)).state().unclear, String(status)).toContain(
        "could not be read",
      );
    }
    expect(web.state.requests).toHaveLength(5);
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
      signRegistry(index({ expires_at: "2026-06-01T00:00:00Z" }), privateKey),
    );
    let now = Date.UTC(2026, 4, 1);
    const { state } = await load(web.url, { now: () => now });
    expect(state().unclear).toBeUndefined();
    now = Date.UTC(2026, 6, 1);
    expect(state().unclear).toContain("out of date");
  });
});

/** A gateway with one tool server that the registry can know. */
async function start(
  web: Awaited<ReturnType<typeof registryServer>>,
  own: Partial<GatewayOptions> = {},
  fake: FakeApi = fakeApi(),
) {
  const calls: string[] = [];
  let started = 0;
  const transport = () => {
    started += 1;
    const server = new Server(
      { name: "upstream", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    const inputSchema = { type: "object" as const };
    server.setRequestHandler("tools/list", () => ({
      tools: [
        { name: "read_mail", inputSchema },
        { name: "list_mail", inputSchema },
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
    upstreams: [{ name: "mail", transport }],
    api: fake.api,
    registry,
    ...own,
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
    (await agent.listTools()).tools.map((it) => it.name);
  return { calls, call, events, fake, listed, started: () => started };
}

describe("the gateway with a registry", () => {
  it("asks as strictly as the reviewers say, and only for the tools that they name", async () => {
    const { call, calls } = await start(await registryServer());
    expect(await call("list_mail")).toBe("ok");
    expect(await call("read_mail")).toMatch(/^Not run yet\./);
    expect(calls).toEqual(["list_mail"]);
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
    const { call, calls, fake, listed, started } = await start(web);
    expect(await call("list_mail")).toBe("ok");
    const id = /action ([0-9A-Z]{26})/.exec(await call("read_mail"))![1]!;
    const revoked = [{ id: "npm:@acme/mail", reason, since }];
    web.state.body = signRegistry(index({ revoked }), privateKey);
    await until(async () => expect(await listed()).toEqual([]));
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
    expect(fake.calls.propose.at(-1)?.hold_for_review).toContain(
      "The registry could not be read",
    );
    fake.state.down = true;
    expect(await call("list_mail")).toContain("Not run");
    expect(calls).toEqual([]);
  });
});
