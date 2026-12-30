/**
 * Our own tests of the gateway, with the Rust daemon in place of ours: it runs as a program, talks
 * to the test's API over HTTP and to the test's tool servers over stdio.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import {
  type AddressInfo,
  type Socket,
  createServer as listen,
} from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import {
  ClaimRequestSchema,
  ProposeRequestSchema,
  ReportRequestSchema,
  RevisionUploadSchema,
  ToolUploadSchema,
  WithdrawRequestSchema,
} from "@consent-layer/core";
import type { Transport } from "@modelcontextprotocol/client";
import { beforeEach, vi } from "vitest";
import { ApiRejectedError, type ConsentApi } from "../src/api-client.js";
import type { GatewayOptions, LogEvent, Upstream } from "../src/gateway.js";
import { proves } from "./proves.js";

const BIN = process.env.DAEMON_BIN!;
/** Passes a tool server that the test has in memory on: its command is this. */
const RELAY = `
const it = require("node:net").connect(process.argv[1]);
it.on("close", () => process.exit(1)).on("error", () => undefined);
process.stdin.pipe(it).pipe(process.stdout);`;

/** Both ways between lines of JSON and a transport of the MCP SDK. */
async function join2(transport: Transport, from: Readable, to: Writable) {
  transport.onmessage = (message) =>
    void to.write(JSON.stringify(message) + "\n");
  await transport.start();
  createInterface(from).on(
    "line",
    (line) =>
      void transport.send(JSON.parse(line) as never).catch(() => undefined),
  );
}

/** The tests go on at once, as after a call of our own gateway: the daemon needs a moment. */
const pause = (ms: number) =>
  void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The test's API as a server, with the real schemas of the requests. */
function serve(api: ConsentApi, secret: Buffer, claimWaitMs: number) {
  const answer = async (
    path: string,
    body: unknown,
    signal: AbortSignal,
  ): Promise<unknown> => {
    const [, id = "", what, gateway = ""] =
      /^\/actions\/([0-9A-Z]{26})\/(result|withdraw|status)(?:\?gateway_id=([0-9A-Z]{26}))?$/.exec(
        path,
      ) ?? [];
    switch (what ?? path) {
      case "/actions":
        return api.propose(ProposeRequestSchema.parse(body));
      case "/executions/claim":
        return api.claim(
          { ...ClaimRequestSchema.parse(body), wait_ms: claimWaitMs },
          signal,
        );
      case "result":
        return api.report(id, ReportRequestSchema.parse(body));
      case "withdraw":
        return api.withdraw(id, WithdrawRequestSchema.parse(body)?.reason);
      case "status":
        return { status: await api.actionStatus(id, gateway) };
      case "/actions/cancel-held":
        return api.cancelHeld();
      case "/policies/revisions":
        return api.uploadRevision(RevisionUploadSchema.parse(body));
      case "/tools/definitions":
        return api.uploadTools(ToolUploadSchema.parse(body));
      case "/kill-switch":
        return { kill_switch: await api.killSwitch() };
      case "/policies/effective":
        return api.effectivePolicies();
      default:
        throw new ApiRejectedError(404, `no ${path}`);
    }
  };
  return createServer((req, res) => {
    proves(secret, req, res);
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    const read: Buffer[] = [];
    req.on("data", (it: Buffer) => read.push(it));
    req.on("end", () => {
      const sent = Buffer.concat(read).toString();
      Promise.resolve()
        .then(() =>
          answer(req.url!, sent && (JSON.parse(sent) as unknown), gone.signal),
        )
        .then(
          (said) => res.end(JSON.stringify(said ?? { ok: true })),
          (err: unknown) => {
            // A test turns it off, or a request that the real API would refuse.
            if (err instanceof Error && err.name === "ApiUnreachableError")
              return res.destroy();
            res.statusCode = err instanceof ApiRejectedError ? err.status : 400;
            if (!(err instanceof ApiRejectedError)) console.error(err);
            res.end(JSON.stringify({ message: String(err) }));
          },
        );
    });
  });
}

async function startDaemon(options: GatewayOptions) {
  const dir = mkdtempSync(join(tmpdir(), "consent-daemon-"));
  const keys = join(dir, ".config", "consent-layer");
  mkdirSync(join(keys, "tools"), { recursive: true, mode: 0o700 });
  const secret = (path: string, text: string) =>
    writeFileSync(join(keys, path), text, { mode: 0o600 });
  secret("service.key", options.secret.toString("base64"));

  const open = new Set<Socket>();
  const relay = async ({ name, transport, timeoutMs, secrets }: Upstream) => {
    const path = join(dir, `${name}.sock`);
    const server = listen((socket) => {
      open.add(socket.on("error", () => undefined));
      Promise.resolve()
        .then(async () => {
          const it = typeof transport === "function" ? transport() : transport;
          it.onclose = () => socket.destroy();
          socket.on("close", () => void it.close());
          await join2(it, socket, socket);
        })
        .catch(() => socket.destroy());
    }).listen(path);
    await once(server, "listening");
    secrets?.forEach((it, i) => secret(`tools/${name}.${i}`, it));
    return {
      server,
      config: {
        name,
        command: process.execPath,
        args: ["-e", RELAY, path],
        env: Object.fromEntries(
          (secrets ?? []).map((_, i) => [`T${i}`, { file: `${name}.${i}` }]),
        ),
        timeout_sec: Math.max(1, Math.round((timeoutMs ?? 60_000) / 1000)),
      },
    };
  };
  const relays = await Promise.all(options.upstreams.map(relay));
  const api = serve(
    options.api,
    options.secret,
    options.claimWaitMs ?? 25_000,
  ).listen(0, "127.0.0.1");
  await once(api, "listening");

  // Where a store that the test made has its file: the daemon reads the same one.
  const stored = options.proposals as { file?: string } | undefined;
  const state_dir =
    (stored?.file && dirname(stored.file)) ?? join(dir, "state");
  mkdirSync(state_dir, { recursive: true, mode: 0o700 });
  if (options.gatewayId)
    writeFileSync(join(state_dir, "gateway-id"), options.gatewayId);
  if (options.manifests) {
    mkdirSync(join(dir, "manifests"));
    options.manifests.forEach((it, i) =>
      writeFileSync(join(dir, "manifests", `${i}.json`), JSON.stringify(it)),
    );
  }
  const config = {
    servers: relays.map((it) => it.config),
    api_url: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    state_dir,
    ...(options.manifests ? { manifests_dir: "manifests" } : {}),
    aliases: options.aliases ?? {},
    kill_switch: options.kill_switch ?? false,
    policies: options.policies ?? [],
    limits: options.limits ?? [],
    my_domains: options.my_domains ?? [],
    provenance: options.provenance ?? {},
  };
  const file = join(dir, "consent.config.json");
  const save = () => writeFileSync(file, JSON.stringify(config));
  save();
  /** Written, and a second later the daemon has it. */
  const change = (next: Partial<typeof config>) => {
    Object.assign(config, next);
    save();
    pause(1300);
  };

  const child = spawn(
    BIN,
    ["--config", file, "--cwd", options.protectedPaths?.base_dir ?? dir],
    { env: { PATH: process.env.PATH, HOME: dir }, stdio: "pipe" },
  );
  const exited = once(child, "exit");
  child.stdin.on("error", () => undefined);
  await new Promise<void>((resolve, reject) => {
    createInterface(child.stderr).on("line", (line) => {
      if (process.env.SHOW_LOG) console.error(line);
      const event = JSON.parse(line) as LogEvent;
      options.log?.(event);
      if (event.event === "gateway_ready") resolve();
    });
    void exited.then(() => reject(new Error("the daemon did not start")));
  });
  return {
    pid: child.pid!,
    server: {
      connect: (it: Transport) => {
        it.onclose = () => child.stdin.end();
        return join2(it, child.stdout, child.stdin);
      },
    },
    setKillSwitch: (kill_switch: boolean) => change({ kill_switch }),
    setPolicies: (set: Pick<typeof config, "policies" | "limits">) =>
      change({ policies: set.policies, limits: set.limits }),
    close: async () => {
      child.kill();
      pause(200);
      await exited;
      open.forEach((it) => it.destroy());
      relays.forEach((it) => it.server.close());
      api.closeAllConnections();
      api.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

vi.mock("../src/gateway.js", async (original) => ({
  ...(await original<object>()),
  API_UNREACHABLE:
    "Not run: Consent Layer API unreachable. Nothing runs until it is back.",
  startGateway: startDaemon,
}));

const offline =
  "without the API it runs nothing, and keeps no records for later";
const log = "its log never has a parameter";
const inside = "the test puts something into the gateway's process";
const circuits = "it makes no pauses, so it asks the API each time";
const seconds = "it counts in whole seconds, and the test in milliseconds";
const remote = "it refuses a server with a `url` at the start";
/**
 * The tests that cannot say anything about the daemon, by their names, and why. What the daemon
 * does instead is in daemon.own.ts, and docs/daemon.md says it.
 */
export const NOT_HERE: Record<string, string> = {
  "redacts every param when the tool has no local manifest": log,
  "shows params_preview params from an aliased local manifest, never the body or a key":
    log,
  "rejects an unknown tool without an ActionRecord, but logs the attempt redacted":
    log,
  "keeps written content out of its log, even for a write it denies (a .env file)":
    log,
  "records failed with the error when the upstream connection is gone":
    "the agent gets a result with an error, not an error of the protocol",
  "refuses params that nobody can hash, and still takes the next call":
    "it cannot read such a message, so it never answers it",
  "never runs a due action whose claim reply arrives after the file kill switch went on":
    "it drops that reply, so it cannot report the action",
  "lets nothing run, online or offline, and counts once it is confirmed":
    offline,
  "denies reading .env through a path param, online and offline, before anything else":
    "it finds the protected paths itself, and there are more",
  "runs the approved action once its checks finish, and never calls it forged":
    inside,
  "never runs it on unfinished checks, and gives up without reporting it failed":
    inside,
  "refuses an approved action when its local re-check fails closed": inside,
  "runs a read only if its record fits, and says so loudly when it does not":
    offline,
  "runs reads, refuses everything else with 'API unreachable', and replays both":
    offline,
  "drains persisted offline events and cancels held actions on startup restart":
    offline,
  "sends the numbers on, never its text, and only to an agent that asked":
    "it does not ask a tool for its progress",
  "ends after its time, says that it may have run, and never runs twice":
    seconds,
  "gets a pause, without asking the API or the user, and then one call that tries it":
    circuits,
  "gets a pause too if the agent waits no longer than the gateway": circuits,
  "is started again, with the tools that it has then": seconds,
  "runs an approved action once the server is back": seconds,
  "never run after the API gave up on them":
    "its config refuses such a long timeout_sec, as ours does",
  "cuts off a call that does not end, and reports that": seconds,
  "gets a new connection if it restarted and answers 404 to the old session":
    remote,
  "gets a new connection if it restarted and answers 400 to the old session":
    remote,
  "that refuses one call with a 400 keeps its connection, and the calls that run on it":
    remote,
  "that ran a call and then failed (cut): the agent hears that it may have run":
    remote,
  "that ran a call and then failed (502): the agent hears that it may have run":
    remote,
  "that ran a call and then failed (504): the agent hears that it may have run":
    remote,
  "that refused a call did not run it": remote,
  "without the API, runs a read only if you knew the definition": offline,
  "trusts nothing of a server that the API never answered for": offline,
  "keeps an answer that comes after the list changed again, also over a restart":
    offline,
  "does not offer a tool that nobody could review":
    "it cannot read a list with such a deep definition, so it offers none of its tools",
};
beforeEach(({ task, skip }) => {
  const why = NOT_HERE[task.name];
  if (why) skip(why);
});
