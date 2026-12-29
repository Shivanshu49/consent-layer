import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Browser, Page } from "@playwright/test";
import {
  HERE,
  KIND,
  TARBALL,
  cl,
  command,
  engine,
  env,
  home,
  ids,
  keys,
  named,
  later,
  rows,
  run,
  stack,
  step,
  typed,
  until,
  onFailure,
} from "./harness.ts";
import {
  LATER,
  call,
  confirmGateways,
  confirmRules,
  manyEvents,
  ok,
} from "./api.ts";
import {
  DATABASE,
  OLD_POSTGRES,
  PGDATA,
  REDISDATA,
  TAKE_OVER,
  contents,
  infraDown,
  infraUp,
  lost,
  oldCommand,
  origin,
  prepareOld,
  snapshot,
  startOld,
  stopOld,
  useNewKeys,
  useOldKeys,
  type Tables,
} from "./old.ts";

// One person's whole way: a used v0.1.0 with a paired phone, then the new version on the same data.

let browser: Browser | undefined;
let phone: Page;
let gateway: Client | undefined;
let gatewayLog = "";
after(async () => {
  await gateway?.close().catch(() => {});
  await browser?.close();
  await stopOld();
});

/** The gateway that v0.1.0's `init` installed, started as an MCP client starts it. */
async function connect() {
  const { mcpServers } = JSON.parse(
    readFileSync(join(home, ".cursor", "mcp.json"), "utf8"),
  ) as {
    mcpServers: Record<
      string,
      { command: string; args: string[]; env: Record<string, string> }
    >;
  };
  const launch = mcpServers["consent-layer"]!;
  const transport = new StdioClientTransport({
    command: launch.command,
    args: launch.args,
    env: { PATH: env.PATH!, HOME: home, ...launch.env },
    cwd: home,
    stderr: "pipe",
  });
  transport.stderr?.on("data", (data: Buffer) => (gatewayLog += String(data)));
  gateway = new Client({ name: "mcp-client", version: "1" });
  await gateway.connect(transport);
}
async function email(
  to: string,
  name = "fixture__send_email",
): Promise<{ id: string; text: string }> {
  let text = "";
  // The gateway asks at most every 30 seconds whether the API is back. Until then it runs nothing,
  // and it still knows a kill switch that `allow` turned off in the meantime.
  await until("the gateway to see the API", async () => {
    text = JSON.stringify(
      await gateway!.callTool({
        name,
        arguments: { to },
      }),
    );
    return !/API unreachable|kill switch/i.test(text);
  });
  const id = /\b[0-9A-HJKMNP-TV-Z]{26}\b/.exec(text)?.[0];
  return { id: id ?? "", text };
}
const ran = () => {
  const log = join(home, "fixture.log");
  return existsSync(log) ? rows(readFileSync(log, "utf8")) : [];
};
const sent = (to: string) => ran().filter((line) => line === `sent ${to}`);
const waitFor = (to: string, seconds?: number) =>
  until(`the email to ${to}`, () => sent(to).length > 0, seconds).catch(
    (error: unknown) => {
      console.log(gatewayLog.slice(-3000));
      throw error;
    },
  );
interface Action {
  id: string;
  status: string;
  execute_at: string | null;
  status_reason: string | null;
}
const action = async (id: string) =>
  (await ok("approver", "GET", `/actions/${id}`)) as Action;
interface Audit {
  valid: boolean;
  problems: string[];
  checkpoints?: number;
}
const audit = async () =>
  (await ok("approver", "GET", "/audit/verify")) as Audit;

let held: { id: string };
let delayed: { id: string };
let recalled: { id: string };
let runsAt: number;
let before: Tables;

void step("v0.1.0, with names of its own and a paired phone", async () => {
  await prepareOld();
  await useOldKeys();
  const setup = oldCommand("setup");
  const made = await run("sh", ["-c", setup.script], undefined, setup.extra);
  assert.equal(made.code, 0, made.out);
  const up = await infraUp();
  assert.equal(up.code, 0, up.out);
  await startOld({ app: true });
  await confirmRules();

  const { chromium } = createRequire(
    join(process.env.V010!, "apps", "web", "package.json"),
  )("@playwright/test") as typeof import("@playwright/test");
  browser = await chromium.launch();
  const context = await browser.newContext({ baseURL: origin() });
  phone = await context.newPage();
  // Docker changes the network when it starts a container. Chromium then stops what it loads.
  const goto = phone.goto.bind(phone);
  phone.goto = async (...args) => {
    for (let tries = 1; ; tries++)
      try {
        return await goto(...args);
      } catch (err) {
        if (tries > 5 || !String(err).includes("ERR_NETWORK_CHANGED"))
          throw err;
      }
  };
  const seen: string[] = [];
  phone.on("console", (it) => seen.push(`${it.type()}: ${it.text()}`));
  phone.on("pageerror", (it) => seen.push(`error: ${it.message}`));
  phone.on("requestfailed", (it) => seen.push(`${it.failure()?.errorText}: ${it.url()}`)); // prettier-ignore
  phone.on("response", (it) => {
    if (!it.ok()) seen.push(`${it.status()}: ${it.url()}`);
  });
  // Without the part after #: that is a pairing code.
  onFailure.push(async () =>
    [
      ...seen.slice(-40),
      phone.url().split("#")[0],
      await phone.locator("body").innerText({ timeout: 2000 }),
    ].join("\n"),
  );
  const cdp = await context.newCDPSession(phone);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      ...{ protocol: "ctap2", transport: "internal", hasResidentKey: true },
      ...{ hasUserVerification: true, isUserVerified: true },
      automaticPresenceSimulation: true,
    },
  });
  // Its own init first: with a phone, a terminal can confirm nothing.
  mkdirSync(join(home, ".cursor"));
  writeFileSync(
    join(home, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        fixture: {
          command: process.execPath,
          args: [join(HERE, "fixture.mjs")],
          env: { FIXTURE_LOG: join(home, "fixture.log") },
        },
      },
    }),
  );
  const init = oldCommand("init");
  const installed = await typed("install", "sh", ["-c", init.script], undefined, init.extra); // prettier-ignore
  assert.equal(installed.code, 0, installed.out);
  await connect();
  await until("its rules to arrive", async () => {
    const all = (await ok("approver", "GET", "/gateways")) as unknown[];
    return all.length >= 2;
  });
  await confirmGateways();

  const { id, url } = (await ok("approver", "POST", "/enrollments", {
    channel: "phone",
  })) as { id: string; url: string };
  await phone.goto(url);
  await phone.getByRole("button", { name: "Pair this phone" }).click();
  const code = phone.getByText(/^[0-9A-Z]{4} [0-9A-Z]{4}$/);
  await code.waitFor();
  await ok("approver", "POST", `/enrollments/${id}/activate`, {
    pairing_code: await code.innerText(),
  });
  await phone.getByRole("button", { name: "Sign in" }).click();
  await phone.waitForURL(/:\d+\/$/);
  await manyEvents(130);
});

void step("one action waits for you, and two for their time", async () => {
  held = await email("held@example.com");
  delayed = await email(`runs${LATER}`);
  recalled = await email(`recalled${LATER}`, "fixture__send_slowly");
  assert.equal((await action(held.id)).status, "pending_approval");
  assert.equal((await action(delayed.id)).status, "staged");
  runsAt = Date.parse((await action(delayed.id)).execute_at!);
  assert.match((await email("me@rival.example")).text, /no-rivals|Blocked/);
  assert.deepEqual(ran(), []);
  const report = await audit();
  assert.ok(report.valid, JSON.stringify(report));
  assert.ok(existsSync(join(keys(), "audit-checkpoints.log")));
  assert.ok(statSync(join(keys(), "audit-checkpoints.log")).size > 0);
});

void step("up refuses while v0.1.0 runs, and changes nothing", async () => {
  const args = ["exec", "--yes", `--package=${TARBALL}`, "--", "consent-layer", "up", "--engine", KIND]; // prettier-ignore
  const up = await typed(TAKE_OVER, "npm", args);
  assert.equal(up.code, 1, up.out);
  assert.match(up.out, /uses Consent Layer's data .*pnpm infra:down/);
  assert.match(up.out, /Nothing was started or changed/);
  assert.ok(!up.out.includes("take over"), up.out);

  before = snapshot();
  await gateway!.close();
  await stopOld();
  const down = await infraDown();
  assert.equal(down.code, 0, down.out);
  const files = [contents(PGDATA), contents(REDISDATA)];
  // No terminal, and other words.
  const quiet = await run("npm", args);
  assert.equal(quiet.code, 1, quiet.out);
  assert.match(quiet.out, /so run it in a terminal/);
  const no = await typed("yes", "npm", args);
  assert.equal(no.code, 1, no.out);
  assert.match(no.out, /You did not confirm it\. Nothing was changed/);
  assert.deepEqual([contents(PGDATA), contents(REDISDATA)], files);
});

const backups = () => readdirSync(join(keys(), "backups")).sort();
void step("up takes it over after a checked backup", async () => {
  const files = readdirSync(keys(), { withFileTypes: true })
    .filter((it) => it.isFile() && it.name !== "audit-checkpoints.log") // prettier-ignore
    .map(({ name }) => [name, readFileSync(join(keys(), name), "utf8")]);
  const pristine = contents(PGDATA);
  let checked = "";
  const up = await typed(
    TAKE_OVER,
    "npm",
    ["exec", "--yes", `--package=${TARBALL}`, "--", "consent-layer", "up", "--engine", KIND], // prettier-ignore
    (line) => {
      // Up to here nothing has written to it.
      if (line.includes("Wrote the backup")) checked = contents(PGDATA);
    },
  );
  assert.equal(up.code, 0, up.out);
  assert.equal(checked, pristine);
  later();
  useNewKeys();
  assert.ok(up.out.includes(`${PGDATA} and ${REDISDATA}`), up.out);
  for (const [name, text] of files)
    assert.equal(readFileSync(join(keys(), name!), "utf8"), text, name);

  assert.deepEqual(lost(before, snapshot()), []);
  const [name, ...more] = backups();
  assert.deepEqual(more, []);
  const backup = join(keys(), "backups", name!);
  assert.ok(up.out.includes(backup), up.out);
  assert.equal(statSync(join(keys(), "backups")).mode & 0o777, 0o700);
  assert.equal(statSync(backup).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(backup).sort(), [
    "about.txt",
    "audit-checkpoints.log",
    "database.dump",
  ]);
  for (const file of readdirSync(backup))
    assert.equal(statSync(join(backup, file)).mode & 0o777, 0o600, file);
  const about = readFileSync(join(backup, "about.txt"), "utf8");
  const tables = [...before].filter(([name]) => name.includes("."));
  for (const [table, all] of tables)
    assert.ok(
      about.includes(`rows ${table.replaceAll('"', "")} ${all.length}\n`),
      `${table} ${all.length}\n${about}`,
    );
  const status = await cl("status");
  assert.equal(status.code, 0, status.out);
  assert.match(status.out, /Backups +1, .* MB together, in .*\/backups/);
  // The throwaway servers and volumes are gone.
  const left = rows(engine("volume", "ls", "--format={{.Name}}"));
  assert.deepEqual(left.filter((it) => it.startsWith(stack.name)).sort(), [
    PGDATA,
    REDISDATA,
  ]);
});

void step(
  "the passkey, the phone, the rules and the log still work",
  async () => {
    const report = await audit();
    assert.ok(report.valid, JSON.stringify(report));
    // The same session, and nobody else can approve while a phone is paired.
    await phone.goto("/");
    await phone.getByText("fixture.send_email").first().waitFor();
    const { status, body } = await call("approver", "POST", `/actions/${held.id}/approve`, {}); // prettier-ignore
    assert.ok(status >= 400, JSON.stringify(body));

    await connect();
    assert.deepEqual(sent("held@example.com"), []);
    await phone.goto(`/approvals/${held.id}`);
    await phone.getByRole("button", { name: "Approve" }).click();
    await waitFor("held@example.com");
    assert.match((await email("me@rival.example")).text, /no-rivals|Blocked/);
    const fresh = await email(`fresh${LATER}`);
    assert.equal((await action(fresh.id)).status, "staged");
    const gone = await typed("cancel", command, ["cancel", recalled.id]);
    assert.equal(gone.code, 0, gone.out);
    assert.equal((await action(recalled.id)).status, "cancelled");
    // A new sign-in with the old passkey.
    await phone.context().clearCookies();
    await phone.goto("/sign-in");
    await phone.getByRole("button", { name: "Sign in with a passkey" }).click();
    await phone.waitForURL(/:\d+\/$/);
  },
);

void step("the delayed action runs once, after its whole time", async () => {
  if (Date.now() < runsAt) assert.deepEqual(sent(`runs${LATER}`), []);
  await waitFor(`runs${LATER}`, 200);
  assert.ok(Date.now() >= runsAt, "it ran too early");
  await until("its result", async () => (await action(delayed.id)).status === "done"); // prettier-ignore
  assert.deepEqual(sent(`runs${LATER}`).length, 1);
  assert.deepEqual(sent(`recalled${LATER}`), []);
});

void step("v0.1.0 cannot start on it now", async () => {
  // What `docker system prune` does. The next `up` makes them again, also if all runs.
  engine("rm", `${stack.name}_postgres_1`, `${stack.name}_redis_1`);
  const up = await cl("up");
  assert.equal(up.code, 0, up.out);
  // The second one writes the names with `_`, as podman-compose does too.
  for (const more of [{}, { COMPOSE_COMPATIBILITY: "true" }]) {
    const { code, out } = await infraUp(more);
    assert.notEqual(code, 0, out);
    assert.match(out, /already in use/);
  }
  assert.equal((await cl("status")).code, 0);
  assert.equal(engine("inspect", "--format={{.State.Status}}", named("postgres")), "running"); // prettier-ignore
});

/** The block in docs/up.md, with only its first lines filled in. */
function steps(backup: string, change: (block: string) => string = (b) => b) {
  const text = readFileSync(join(HERE, "up.md"), "utf8");
  const [block, ...more] = [...text.matchAll(/^```sh\n(\([^]*?\n\))\n```$/gm)];
  assert.equal(more.length, 0);
  const script = block![1]!;
  // zsh does not take a comment that you paste.
  assert.doesNotMatch(script, /^\s*#/m);
  assert.ok(script.includes("\n  stack=consent-layer\n"));
  const ours = script.replace("\n  stack=consent-layer\n", `\n  stack=${stack.name}\n`); // prettier-ignore
  // Nothing in it may name the real volumes or containers.
  assert.doesNotMatch(ours.replaceAll("${stack}", "").replaceAll("$stack", ""), /consent-layer[_-](?:pgdata|redisdata|postgres)/); // prettier-ignore
  return run("sh", ["-c", `engine=${KIND}\nbackup=${backup}\n${change(ours)}`]);
}

/** What a restore changes on purpose. All else must be there again. */
const ON_PURPOSE =
  /^(?:public\.settings|public\.auth_session|waiting actions): /;
/** The restore ends every session and turns the kill switch on. */
async function allow() {
  assert.deepEqual(await ok("approver", "GET", "/kill-switch"), {
    kill_switch: true,
  });
  await phone.goto("/sign-in");
  await phone.getByRole("button", { name: "Sign in with a passkey" }).click();
  await phone.waitForURL(/:\d+\/$/);
  await phone.getByRole("button", { name: "Turn off kill switch" }).click();
  await until(
    "the kill switch to be off",
    async () =>
      ((await ok("approver", "GET", "/kill-switch")) as { kill_switch: boolean })
        .kill_switch === false, // prettier-ignore
  );
}

void step("the restore steps bring it back, as the docs say", async () => {
  const backup = join(keys(), "backups", backups()[0]!);
  // Something else uses the volume: no second server.
  const user = `${stack.name}-user`;
  engine("run", "--detach", `--name=${user}`, "--network=none", "--entrypoint=sleep", "--tmpfs=/var/lib/postgresql/data", `--mount=type=volume,src=${PGDATA},dst=/v,readonly`, OLD_POSTGRES, "600"); // prettier-ignore
  const used = await steps(backup);
  assert.equal(used.code, 1, used.out);
  assert.ok(used.out.includes(`Stop this first, it uses the data: ${user}`), used.out); // prettier-ignore
  assert.ok(!(named("postgres") in ids()));
  engine("kill", user);
  engine("rm", "--force", user);

  // Then it stops at the worst point: the names are changed, and the log is gone.
  const cut = await steps(backup, (block) =>
    block.replace(/^ {2}cp -p .*$/m, "  false"),
  );
  assert.notEqual(cut.code, 0, cut.out);
  assert.ok(!existsSync(join(keys(), "audit-checkpoints.log")));
  assert.equal(engine("inspect", "--format={{.State.Status}}", named("postgres")), "running"); // prettier-ignore
  // An `up` now would hide that. It says so instead.
  const early = await cl("up");
  assert.equal(early.code, 1, early.out);
  assert.match(early.out, /The database has audit checkpoints, but/);

  const restore = await steps(backup);
  assert.equal(restore.code, 0, restore.out);
  const gone = lost(before, snapshot());
  assert.deepEqual(
    gone.filter((it) => !ON_PURPOSE.test(it)),
    [],
  );
  assert.ok((await audit()).valid);
  // The backup has all three as waiting. One ran since, one was approved, and one was cancelled.
  for (const { id } of [held, delayed, recalled]) {
    const now = await action(id);
    assert.equal(now.status, "cancelled");
    assert.equal(now.status_reason, "restored from a backup");
  }
  await allow();
  await sleep(10_000);
  assert.equal(sent(`runs${LATER}`).length, 1);
  assert.equal(sent("held@example.com").length, 1);
  assert.deepEqual(sent(`recalled${LATER}`), []);
  // The database of before is still there.
  const databases = engine("exec", "--user=postgres", named("postgres"), "psql", "-XqAt", "-U", DATABASE.POSTGRES_USER, "-d", "postgres", "-c", "select datname from pg_database"); // prettier-ignore
  assert.match(databases, /^before-\d+$/m);

  // Only the database, and not its log: verify must say so.
  const [first] = backups();
  await manyEvents(120);
  const bad = await steps(join(keys(), "backups", first!), (block) => {
    const kept = block.replace(/^ {2}(?:\[ ! -e|cp -p) .*\n/gm, "");
    assert.equal(block.split("\n").length - kept.split("\n").length, 2);
    return kept;
  });
  assert.equal(bad.code, 0, bad.out);
  const report = await audit();
  assert.equal(report.valid, false);
  assert.match(report.problems.join("\n"), /truncated|missing/);
  await allow();
});

void step("a restore that fails leaves the data of now", async () => {
  const now = snapshot();
  const [first] = backups();
  const bad = join(home, "bad");
  spawnSync("cp", ["-r", join(keys(), "backups", first!), bad]);
  const dump = readFileSync(join(bad, "database.dump"));
  writeFileSync(join(bad, "database.dump"), dump.subarray(0, dump.length / 2));
  const { code, out } = await steps(bad);
  assert.notEqual(code, 0, out);
  const up = await cl("up");
  assert.equal(up.code, 0, up.out);
  assert.deepEqual(lost(now, snapshot()), []);
});

void step("the actions are safe without Redis's data too", async () => {
  // As if redisdata were lost: only timers are in it.
  const waiting = await email(`again${LATER}`);
  assert.equal((await action(waiting.id)).status, "staged");
  assert.equal((await cl("down")).code, 0);
  engine("volume", "rm", REDISDATA);
  const up = await cl("up");
  assert.equal(up.code, 0, up.out);
  assert.equal((await action(waiting.id)).status, "staged");
  await waitFor(`again${LATER}`, 240);
  assert.equal(sent(`again${LATER}`).length, 1);
});
