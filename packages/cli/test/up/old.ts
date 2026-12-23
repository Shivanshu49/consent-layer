import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  constants,
  copyFileSync,
  cpSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  gatewayHash,
  readKeyFile,
  requestBinding,
  signServiceToken,
} from "@consent-layer/core";
import {
  KIND,
  clean,
  command,
  engine,
  env,
  freePort,
  home,
  keys,
  named,
  rows,
  run,
  stack,
  until,
} from "./harness.ts";

// The real v0.1.0: its tag, installed and built in the folder V010. Its containers get this test's
// project name, so its volumes are this test's too.
const V010 = process.env.V010!;
assert.ok(V010, "V010 must name a built checkout of the tag v0.1.0");
const manifest = JSON.parse(
  readFileSync(join(V010, "package.json"), "utf8"),
) as { version: string; scripts: Record<string, string> };

export const PGDATA = `${stack.name}_pgdata`;
export const REDISDATA = `${stack.name}_redisdata`;
export const TAKE_OVER = `take over ${PGDATA} ${REDISDATA}`;
export const OLD_POSTGRES = "docker.io/library/postgres:16-alpine";
export const DATABASE = {
  POSTGRES_USER: "owner@home",
  CONSENT_DB_APP_USER: "app+user",
  POSTGRES_DB: "data.v1-consent",
};

/** What its `.env` would say. The ports of the API and the app are the ones of the harness. */
let ports: NodeJS.ProcessEnv;
let oldEnv: NodeJS.ProcessEnv;
export async function prepareOld() {
  try {
    copyFileSync(
      join(V010, ".env.example"),
      join(V010, ".env"),
      constants.COPYFILE_EXCL,
    );
  } catch {
    // Another test made it.
  }
  ports ??= {
    POSTGRES_PORT: String(await freePort()),
    REDIS_PORT: String(await freePort()),
    API_PORT: env.API_PORT,
    CONSENT_WEB_ORIGINS: env.CONSENT_WEB_ORIGINS,
  };
  oldEnv = {
    ...DATABASE,
    ...ports,
    REDIS_URL: `redis://127.0.0.1:${ports.REDIS_PORT}`,
    COMPOSE_PROJECT_NAME: stack.name,
    CONSENT_API_URL: `http://127.0.0.1:${ports.API_PORT}`,
    ...(KIND === "podman"
      ? { DOCKER_HOST: `unix://${process.env.XDG_RUNTIME_DIR}/podman/podman.sock` } // prettier-ignore
      : {}),
  };
}

const sh = (script: string, more: NodeJS.ProcessEnv = {}) =>
  run("sh", ["-c", `cd "$V010" && ${script}`], undefined, { ...oldEnv, ...more, V010 }); // prettier-ignore
export const infraUp = async (more: NodeJS.ProcessEnv = {}) => {
  // Never the real volumes, whatever the environment does to compose.
  const { code, out } = await sh(
    "docker compose --env-file .env -f infra/docker-compose.yml config --volumes --format json; docker compose --env-file .env -f infra/docker-compose.yml config --format json",
  );
  assert.equal(code, 0, out);
  const config = JSON.parse(out.slice(out.indexOf("{"))) as {
    volumes: Record<string, { name: string }>;
  };
  assert.deepEqual(
    Object.values(config.volumes)
      .map(({ name }) => name)
      .sort(),
    [PGDATA, REDISDATA],
  );
  return sh(manifest.scripts["infra:up"]!, more);
};
export const infraDown = () => sh(manifest.scripts["infra:down"]!);
/** One of v0.1.0's commands, as `pnpm consent:<name>`, in a terminal if it asks for `word`. */
export const consent = (name: string, ...args: string[]) =>
  sh(`${manifest.scripts[`consent:${name}`]} ${args.join(" ")}`);
export const oldCommand = (name: string) => ({
  script: `cd "$V010" && ${manifest.scripts[`consent:${name}`]}`,
  extra: { ...oldEnv, V010 },
});

let api: ChildProcess | undefined;
let web: ChildProcess | undefined;
let said = "";
function start(cwd: string, file: string, args: string[]) {
  const child = spawn(file, args, {
    cwd,
    env: { ...env, ...oldEnv, NEXT_TELEMETRY_DISABLED: "1", DO_NOT_TRACK: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (data: Buffer) => (said += String(data)));
  child.stderr.on("data", (data: Buffer) => (said += String(data)));
  return child;
}
const health = (url: string) =>
  fetch(url, { signal: AbortSignal.timeout(2000) }).then(
    ({ ok }) => ok,
    () => false,
  );
export const apiUrl = () => `http://127.0.0.1:${ports.API_PORT}`;
export const origin = () => ports.CONSENT_WEB_ORIGINS!;
export async function startOld({ app = false } = {}) {
  said = "";
  api = start(V010, process.execPath, ["--env-file=.env", "apps/api/dist/main.js"]); // prettier-ignore
  if (app)
    web = start(join(V010, "apps", "web"), "node_modules/.bin/next", [
      ...["start", "-H", "127.0.0.1", "-p", new URL(origin()).port],
    ]);
  await until(
    "v0.1.0 to answer",
    async () =>
      (await health(`${apiUrl()}/health`)) &&
      (!app || (await health(`${origin()}/api/health`))),
  ).catch((error: unknown) => {
    console.log(said.slice(-3000));
    throw error;
  });
}
export async function stopOld() {
  for (const child of [web, api]) {
    if (!child || child.exitCode !== null) continue;
    const ended = new Promise((done) => child.once("exit", done));
    child.kill("SIGTERM");
    await ended;
  }
  api = web = undefined;
}

type Reply = { status: number; body: unknown };
interface Signer {
  signServiceToken: typeof signServiceToken;
}
/** v0.1.0 signs approver tokens in another way. */
let oldSigner: Signer | undefined;
export const useOldKeys = async () => {
  oldSigner = (await import(
    pathToFileURL(join(V010, "packages/core/dist/secrets.js")).href
  )) as Signer;
};
export const useNewKeys = () => (oldSigner = undefined);
/** Straight to the API with a key file, as the commands and the gateway do. */
export async function call(
  scope: "approver" | "gateway",
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<Reply> {
  const file = scope === "approver" ? "approver.key" : "service.key";
  const token = (oldSigner?.signServiceToken ?? signServiceToken)(
    readKeyFile(file, join(keys(), file)),
    scope,
    Date.now(),
    scope === "approver" ? requestBinding(method, path, body) : undefined,
  );
  const reply = await fetch(`${apiUrl()}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await reply.text();
  return { status: reply.status, body: text ? JSON.parse(text) : null };
}
export async function ok(...args: Parameters<typeof call>) {
  const { status, body } = await call(...args);
  assert.ok(status < 300, `${args[1]} ${args[2]}: ${JSON.stringify(body)}`);
  return body;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function ulid(): string {
  let time = "";
  for (let t = Date.now(), i = 0; i < 10; i += 1, t = Math.floor(t / 32))
    time = CROCKFORD[t % 32]! + time;
  return time + [...randomBytes(16)].map((b) => CROCKFORD[b % 32]).join("");
}
const GATEWAY = ulid();
/** Emails to this domain wait for the undo window. Every other one waits for an approval. */
export const LATER = "@later.example";

/** Your own rules, confirmed: emails to LATER are delayed, and ten a minute at most to one address. */
export async function confirmRules() {
  const revision = (await ok("gateway", "POST", "/policies/revisions", {
    gateway_id: GATEWAY,
    policies: [
      {
        ...{ id: "undo-later", effect: "delay", action: "fixture.send_*" },
        when: [{ param: "to", op: "ends_with", value: LATER }],
      },
      {
        ...{ id: "no-rivals", effect: "deny", action: "fixture.send_email" },
        when: [{ param: "to", op: "ends_with", value: "@rival.example" }],
      },
    ],
    limits: [{ id: "few", action: "fixture.send_email", max: 40, per: "hour" }],
  })) as { id: string; content_hash: string };
  await ok("approver", "POST", `/policies/revisions/${revision.id}/confirm`, {
    content_hash: revision.content_hash,
  });
  await confirmGateways();
}
/** Without this a gateway may propose only 20 calls a minute. */
export async function confirmGateways() {
  const all = (await ok("approver", "GET", "/gateways")) as (Parameters<
    typeof gatewayHash
  >[0] & { confirmed_at?: string | null })[];
  for (const it of all)
    if (!it.confirmed_at)
      await ok("approver", "POST", `/gateways/${it.id}/confirm`, {
        content_hash: gatewayHash(it),
      });
}
/** A call as a gateway proposes it. Risk 0 runs at once, and is in the audit log. */
export async function propose(risk: 0 | 2, to = `${ulid()}@example.com`) {
  const name = risk ? "send_email" : "read_inbox";
  return (await ok("gateway", "POST", "/actions", {
    id: ulid(),
    gateway_id: GATEWAY,
    ...{ agent: "agent", server: "fixture", tool: name },
    manifest: {
      ...{ action: `fixture.${name}`, risk, reversible: false },
      ...{ external: true, affects: ["people"], params_preview: ["to"] },
      description: "Email.",
    },
    ...{ manifest_source: "local", params: { to, text: "é ✓ \u0001" } },
    ...{ provenance: "agent", kill_switch: false },
    protected_paths: { base_dir: "/work", home_dir: "/home/me", paths: [] },
  })) as { id: string; status: string };
}
/** More than one checkpoint: there is one for every 100 events. */
export async function manyEvents(count: number) {
  for (let left = count; left > 0; left -= 20)
    await Promise.all(
      Array.from({ length: Math.min(left, 20) }, () => propose(0)),
    );
}

export type Tables = Map<string, string[]>;
/** What only time changes is left out: how an action ends, and when a gateway was last seen. */
const STAYS: Record<string, string> = {
  "public.actions":
    "to_jsonb(_row) - array['status', 'status_reason', 'error', 'params_ciphertext', 'params_nonce', 'key_version', 'dedupe_key', 'gateway_id', 'updated_at', 'approved_at', 'finished_at', 'expires_at', 'lease_expires_at']",
  "public.gateways": "to_jsonb(_row) - 'last_seen_at'",
};
/** A hash of every row in every table, read in a Postgres container that runs. */
export function snapshot(database = DATABASE.POSTGRES_DB): Tables {
  const psql = (sql: string) =>
    rows(
      engine(
        ...["exec", "--user=postgres", named("postgres"), "psql", "-XqAt"],
        ...["-U", DATABASE.POSTGRES_USER, "-d", database, "-c", sql],
      ),
    );
  const names = psql(
    "select format('%I.%I', schemaname, tablename) from pg_tables where schemaname not in ('pg_catalog', 'information_schema') order by 1",
  );
  assert.ok(names.length > 10, String(names));
  const all = names.map((name): [string, string[]] => [
    name,
    psql(
      `select md5((${STAYS[name] ?? "_row"})::text) from ${name} _row order by 1`,
    ),
  ]);
  // These wait for an hour, longer than any test: with everything that they need to run.
  const waiting = psql(
    "select md5(_row::text) from public.actions _row where status = 'pending_approval' order by 1",
  );
  return new Map([...all, ["waiting actions", waiting]]);
}
/** With our name, and without a volume of its own: tests that run now look for strange ones. */
export const HELPER = [
  ...["run", "--rm", "--network=none", "--entrypoint=sh"],
  ...[`--name=${stack.name}-helper`, "--tmpfs=/var/lib/postgresql/data"],
];
/** Every file on a volume with its owner, mode, time and contents, and the volume's labels. */
export const contents = (name: string) =>
  engine("volume", "inspect", "--format={{json .Labels}}", name) +
  engine(
    ...HELPER,
    `--mount=type=volume,src=${name},dst=/v,readonly`,
    OLD_POSTGRES,
    "-c",
    "cd /v && find . -exec stat -c '%n %u:%g %a %Y %s' {} + | sort && find . -type f -exec sha256sum {} + | sort",
  );

/** Keeps the stopped v0.1.0 of now: its key files and both volumes. */
const PRISTINE = [PGDATA, REDISDATA].map((name) => [name, `${name}-pristine`]);
let labels: string[][];
export function keepOld() {
  labels = PRISTINE.map(([name]) =>
    Object.entries(
      JSON.parse(
        engine("volume", "inspect", "--format={{json .Labels}}", name!),
      ) as Record<string, string>,
    ).map(([key, value]) => `--label=${key}=${value}`),
  );
  for (const [name, kept] of PRISTINE) {
    engine("volume", "create", kept!);
    copyVolume(name!, kept!);
  }
  cpSync(keys(), join(home, "pristine"), { recursive: true, preserveTimestamps: true }); // prettier-ignore
}
const copyVolume = (from: string, to: string) =>
  engine(
    ...HELPER,
    `--mount=type=volume,src=${from},dst=/from,readonly`,
    `--mount=type=volume,src=${to},dst=/to`,
    ...[OLD_POSTGRES, "-c", "cp -a /from/. /to/"],
  );
/** Puts that v0.1.0 back, also after a finished upgrade. */
export function backToOld() {
  clean();
  PRISTINE.forEach(([name, kept], i) => {
    engine("volume", "create", ...labels[i]!, name!);
    copyVolume(kept!, name!);
  });
  rmSync(keys(), { recursive: true, force: true });
  cpSync(join(home, "pristine"), keys(), { recursive: true, preserveTimestamps: true }); // prettier-ignore
  useNewKeys();
}
export function dropKept() {
  const there = rows(engine("volume", "ls", "--format={{.Name}}"));
  for (const [, kept] of PRISTINE)
    if (there.includes(kept!)) engine("volume", "rm", kept!);
}

/** A used v0.1.0 without a phone, stopped as the docs say. Its rows. */
export async function usedOld(): Promise<Tables> {
  await prepareOld();
  await useOldKeys();
  const setup = oldCommand("setup");
  const made = await run("sh", ["-c", setup.script], undefined, setup.extra);
  assert.equal(made.code, 0, made.out);
  const up = await infraUp();
  assert.equal(up.code, 0, up.out);
  await startOld();
  await confirmRules();
  await propose(2);
  await propose(2, `one${LATER}`);
  await manyEvents(110);
  await stopOld();
  const before = snapshot();
  const down = await infraDown();
  assert.equal(down.code, 0, down.out);
  keepOld();
  return before;
}
/** v0.1.0 starts on its volumes again, as it says itself, and has every row. */
export async function oldWorks(before: Tables) {
  const up = await infraUp();
  assert.equal(up.code, 0, up.out);
  assert.deepEqual(lost(before, snapshot()), []);
  await useOldKeys();
  await startOld();
  const report = (await ok("approver", "GET", "/audit/verify")) as {
    valid: boolean;
  };
  assert.ok(report.valid, JSON.stringify(report));
  await stopOld();
  useNewKeys();
  const down = await infraDown();
  assert.equal(down.code, 0, down.out);
}
/** The new version runs, has every row, and left nothing of the backup behind. */
export async function newWorks(before: Tables) {
  const status = await run(command, ["status"]);
  assert.equal(status.code, 0, status.out);
  assert.deepEqual(lost(before, snapshot()), []);
  const report = (await ok("approver", "GET", "/audit/verify")) as {
    valid: boolean;
  };
  assert.ok(report.valid, JSON.stringify(report));
  const names = rows(engine("volume", "ls", "--format={{.Name}}"))
    .filter(
      (it) => it.startsWith(`${stack.name}_`) && !it.endsWith("-pristine"),
    ) // prettier-ignore
    .sort();
  assert.deepEqual(names, [PGDATA, REDISDATA]);
  assert.deepEqual(
    readdirSync(join(keys(), "backups")).filter((it) => it.startsWith(".")),
    [],
  );
}

/** The API of either version removes rows here when their time is over, or renews them. */
const MOVING =
  /approver_tokens_seen|device_requests_seen|auth_verification|auth_step_ups/;
/** The rows of before that are not there any more, as `table: number`. */
export const lost = (before: Tables, after: Tables) =>
  [...before].flatMap(([table, all]) => {
    const now = new Set(after.get(table));
    const gone = all.filter((row) => !now.has(row)).length;
    return gone && !MOVING.test(table) ? [`${table}: ${gone}`] : [];
  });
