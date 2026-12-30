import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { installedCommand, keyDirectory } from "@consent-layer/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  cleanEnv,
  exec,
  install,
  newHome,
  pack,
  serve,
  terminal,
  unpack,
} from "./pack.js";

const node = process.execPath;
let home: string;
let packed: string;
let files: string[];
beforeAll(() => {
  home = newHome();
  packed = pack(home);
  const dir = mkdtempSync(join(home, "tarball-"));
  files = readdirSync(unpack(packed, dir), {
    recursive: true,
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}, 60_000);
afterAll(() => rmSync(home, { recursive: true, force: true }));

it("has no migration step: no file of that name, and none of its code", () => {
  // Its messages and its SQL. Core's rule lists do hold the bare name.
  const code = [
    "Database migrated:",
    "Usage: consent-migrate.mjs",
    "CREATE ROLE",
    "drizzle",
  ];
  const step = ["consent-migrate.js", "db.js"]
    .map((name) =>
      readFileSync(
        join(import.meta.dirname, "../../../apps/api/dist", name),
        "utf8",
      ),
    )
    .join("\n")
    .toLowerCase();
  expect(files.length).toBeGreaterThan(5);
  for (const text of code) expect(step).toContain(text.toLowerCase());
  for (const file of files) {
    expect(relative(home, file)).not.toMatch(/migrat/i);
    const body = readFileSync(file, "utf8").toLowerCase();
    for (const text of code)
      expect(body.includes(text.toLowerCase()), `${text} in ${file}`).toBe(
        false,
      );
  }
});

it("names only commands that an installed package has", () => {
  for (const file of files)
    // `consent:<name>` in the rules' own word lists is no message. Data of v0.1.0 has a checkout.
    expect(readFileSync(file, "utf8"), file).not.toMatch(
      /(?:run|with:?|use) `?pnpm (?:consent|infra):(?!(?:up|down) in (?:its|that) checkout)/i,
    );
});

it.runIf(process.platform === "win32")("says that Windows waits", async () => {
  const file = files.find((name) => name.endsWith("consent-layer.mjs"))!;
  for (const name of ["approve", "setup", "hook"]) {
    const result = await exec(node, [file, name], {
      cwd: home,
      env: { ...process.env, USERPROFILE: home },
    });
    expect(result).toMatchObject({
      code: 1,
      stdout: `${name} is not supported on Windows yet. No files changed.\n`,
    });
  }
});

const ID = "01JABCDEFGHJKMNPQRSTVWXYZ0";
const waiting = {
  id: ID,
  agent: "claude-desktop",
  server: "mail",
  tool: "send_email",
  action: "mail.send_email",
  risk: 2,
  provenance: "agent",
  provenance_detail: null,
  decision: "ASK",
  rule_id: "risk_tier",
  reason: "Sends a message.",
  status: "pending_approval",
  status_reason: null,
  params_preview: { to: "boss@example.com" },
  error: null,
  created_at: "2026-12-23T10:00:00.000Z",
  execute_at: null,
  expires_at: "2099-12-23T11:00:00.000Z",
  approved_at: null,
  finished_at: null,
};
const Proposal = z.looseObject({ id: z.string(), tool: z.string() });
const replies: Record<string, (body: string) => unknown> = {
  "GET /actions?status=pending_approval&limit=200": () => [waiting],
  "GET /actions?status=staged&limit=200": () => [],
  [`GET /actions/${ID}`]: () => waiting,
  [`GET /actions/${ID}/params`]: () => ({
    held: true,
    params: { to: "boss@example.com" },
  }),
  [`POST /actions/${ID}/approve`]: () => ({}),
  "GET /kill-switch": () => ({ kill_switch: false }),
  "GET /policies/revisions": () => [],
  "GET /gateways": () => [],
  "GET /tools/reviews?limit=100": () => [],
  "GET /trust?limit=100": () => [],
  "GET /passkeys": () => [],
  "GET /team": () => ({ name: null, people: [] }),
  "GET /actions?limit=200": () => [waiting],
  "GET /audit?limit=500&after=0": () => ({
    events: [{ seq: 1 }],
    next_after: null,
  }),
  "GET /policies/revisions?limit=100": () => [],
  "GET /gateways?limit=100": () => [],
  "GET /audit/verify": () => ({
    valid: true,
    events: 3,
    head: null,
    checkpoints: 1,
    first_broken: null,
    problems: [],
    warnings: [],
    anchor_problems: [],
  }),
  "GET /policies/effective": () => ({
    confirmed_revision: null,
    pending_revisions: [],
    policies: [],
    limits: [],
  }),
  "POST /policies/revisions": () => ({
    id: ID,
    status: "pending",
    content_hash: "0".repeat(64),
    proposed_by: ID,
    created_at: "2026-12-23T10:00:00.000Z",
    confirmed_at: null,
    policies: [],
    limits: [],
  }),
  "POST /actions": (body) => {
    const { id } = Proposal.parse(JSON.parse(body));
    return {
      id,
      decision: "ALLOW",
      rule_id: "risk_tier",
      reason: "ok",
      status: "executing",
      duplicate: false,
      kill_switch: false,
      execute_at: null,
      expires_at: null,
      idempotency_key: id,
    };
  },
};

describe.skipIf(process.platform === "win32")("from its installed path", () => {
  let command: string;
  let env: NodeJS.ProcessEnv;
  let bodies: string[];
  let api: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => {
    command = install(packed, home);
    // A package.json in your home directory must not change how node reads the command.
    writeFileSync(join(home, "package.json"), '{"type":"commonjs"}');
    bodies = [];
    api = await serve(
      (request, body) => {
        bodies.push(`${request} ${body}`);
        const reply = replies[request];
        return reply && { body: reply(body) };
      },
      0,
      home,
    );
    env = { ...cleanEnv(home), CONSENT_API_URL: api.url };
  });
  afterAll(() => api?.close());

  const run = async (args: string[], over: NodeJS.ProcessEnv = {}) => {
    const before = api.calls.length;
    const result = await exec(command, args, {
      cwd: home,
      env: { ...env, ...over },
    });
    return { ...result, calls: api.calls.slice(before) };
  };

  it.each([
    ["approve", "GET /actions?status=pending_approval&limit=200", ID],
    ["deny", "GET /actions?status=pending_approval&limit=200", ID],
    ["cancel", "GET /actions?status=staged&limit=200", "Nothing is scheduled."],
    ["kill-switch", "GET /kill-switch", "Kill switch: off"],
    ["revisions", "GET /policies/revisions", "No policy revisions."],
    ["gateways", "GET /gateways", "No gateways"],
    ["tools", "GET /tools/reviews?limit=100", "No tools need your review."],
    ["trust", "GET /trust?limit=100", "Nothing yet."],
    ["team", "GET /team", "There is no team"],
    ["audit", "GET /audit/verify", "Audit log intact: 3 events"],
    ["passkeys list", "GET /passkeys", "No passkeys"],
  ])("%s asks the API and prints its answer", async (args, call, says) => {
    const { code, stdout, stderr, calls } = await run(args.split(" "));
    expect(calls).toEqual([call]);
    expect(stdout, stderr).toContain(says);
    expect(code).toBe(0);
  });

  it("exports to a new file, and erases only in a terminal", async () => {
    const { code, stdout, stderr } = await run(["export", "me.jsonl"]);
    expect(code, stderr).toBe(0);
    expect(stdout).toContain("audit_event: 1");
    const file = join(home, "me.jsonl");
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);
    rmSync(file);
    const erase = await run(["erase", "all"]);
    expect(erase.calls).toEqual([]);
    expect(erase.stdout).toContain("terminal");
    expect(erase.code).toBe(1);
  });

  it("does not call a log complete that it could not follow", async () => {
    // The API says that all is well, but its first event has no hash.
    const broken = await run(["report", "evidence"]);
    expect(broken.code).toBe(1);
    expect(existsSync(join(home, "evidence"))).toBe(false);
  });

  it("names itself in what it prints", async () => {
    const { stdout } = await run(["approve"]);
    expect(stdout).toContain(
      "Review one with: ~/.config/consent-layer/bin/consent-layer approve <id>",
    );
    const usage = await run(["approve", "x", "y"]);
    expect(usage.code).toBe(2);
    expect(usage.stdout).toContain("bin/consent-layer audit");
    expect(usage.stdout).not.toMatch(/compile|pnpm/);
  });

  it("approves on the typed word only", async () => {
    const approve = async (answer: string) => {
      const before = api.calls.length;
      const result = await terminal(answer, command, ["approve", ID], {
        cwd: home,
        env,
      });
      return { ...result, calls: api.calls.slice(before) };
    };
    const reads = [`GET /actions/${ID}`, `GET /actions/${ID}/params`];
    const no = await approve("yes");
    expect(no.stdout).toContain("boss@example.com");
    expect(no.stdout).toContain("Not approved. Nothing was sent.");
    expect(no).toMatchObject({ code: 1, calls: reads });
    const yes = await approve("approve");
    expect(yes.stdout).toContain("Approved: it runs now.");
    expect(yes).toMatchObject({
      code: 0,
      calls: [...reads, `POST /actions/${ID}/approve`],
    });
  });

  it("enroll, hook and phone stop before they change anything", async () => {
    const enroll = await run(["enroll", "--reset"]);
    expect(enroll.stdout + enroll.stderr).toMatch(/terminal/i);
    const hook = await run(["hook", "install"]);
    expect(hook.stdout).toContain("interactive terminal");
    // No tailscale on this PATH.
    const phone = await run(["phone", "check"], { PATH: join(node, "..") });
    expect(phone.stdout + phone.stderr).toMatch(/tailscale/i);
    for (const { code, calls } of [enroll, hook, phone]) {
      expect(code).toBe(1);
      expect(calls).toEqual([]);
    }
    const link = await run(["enroll"]);
    expect(link).toMatchObject({ code: 1, calls: ["POST /enrollments"] });
  });

  it("setup creates the keys, and doctor checks them, without a project's .env", async () => {
    const fresh = join(home, "fresh");
    mkdirSync(fresh, { mode: 0o700 });
    const own = install(packed, fresh);
    const keys = keyDirectory({}, fresh);
    for (const name of ["approver.key", "approver.pub", "service.key"])
      rmSync(join(keys, name));
    const project = join(fresh, "project");
    mkdirSync(project);
    writeFileSync(
      join(project, ".env"),
      `POSTGRES_PASSWORD=${randomBytes(8).toString("hex")}\n`,
    );
    const options = { cwd: project, env: cleanEnv(fresh) };
    const setup = await exec(own, ["setup"], options);
    expect(setup.stderr).toBe("");
    expect(setup.code, setup.stdout).toBe(0);
    expect(readdirSync(keys)).toEqual(
      expect.arrayContaining(["approver.key", "approver.pub", "data.key"]),
    );
    const doctor = await exec(own, ["doctor"], options);
    expect(doctor.stderr).toBe("");
    expect(doctor.stdout).toContain("approver.key");
    expect(setup.stdout + doctor.stdout).not.toMatch(/\.env\b|pnpm/);
  });

  it("installs a hook that Claude Code can run, and removes it", async () => {
    const settings = join(home, ".claude", "settings.json");
    mkdirSync(join(settings, ".."));
    const original = `{\n  "model": "x"\n}\n`;
    writeFileSync(settings, original);
    const hook = (word: string) =>
      terminal(word, command, ["hook", word], { cwd: home, env });
    const installed = await hook("install");
    expect(installed.stdout).toContain('+   "hooks": {');
    expect(installed.code, installed.stdout).toBe(0);

    const { hooks } = z
      .object({
        hooks: z.object({
          PreToolUse: z.tuple([
            z.object({
              hooks: z.tuple([
                z.object({
                  command: z.string(),
                  args: z.array(z.string()),
                  onFailure: z.literal("block"),
                }),
              ]),
            }),
          ]),
        }),
      })
      .parse(JSON.parse(readFileSync(settings, "utf8")));
    const [handler] = hooks.PreToolUse[0].hooks;
    const project = join(home, "app");
    mkdirSync(project);
    // The command itself may be gone (an update, a cleared npm cache).
    const check = async (tool_name: string, tool_input: object) => {
      const { stdout, code } = await exec(handler.command, handler.args, {
        cwd: project,
        // What a project's own Claude Code settings could set.
        env: {
          ...cleanEnv(home),
          XDG_CONFIG_HOME: join(project, "config"),
          CONSENT_SERVICE_SECRET_FILE: join(project, "service.key"),
          CONSENT_API_URL: "http://127.0.0.1:1",
        },
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          session_id: "s",
          tool_use_id: randomBytes(4).toString("hex"),
          cwd: project,
          tool_name,
          tool_input,
        }),
      });
      expect(code).toBe(0);
      return stdout;
    };
    bodies.length = 0;
    expect(JSON.parse(await check("Read", { file_path: "a.txt" }))).toEqual({});
    expect(bodies.some((b) => b.startsWith("POST /actions {"))).toBe(true);
    for (const [tool, input] of [
      ["Bash", { command: `${installedCommand({}, "~")} approve ${ID}` }],
      ["Read", { file_path: join(home, ".config/consent-layer/service.key") }],
      ...[
        "delete-data",
        "setup --rotate postgres.password",
        "setup --rotate postgres-app.password",
        "setup --rotate redis.password",
      ].flatMap((rest) => [
        // prettier-ignore
        ["Bash", { command: `${installedCommand({}, "~")} ${rest}` }] as const,
        ["Bash", { command: `script -qec "${installedCommand({}, home)} ${rest}" /dev/null` }] as const, // prettier-ignore
      ]),
      ...["postgres.password.next", "delete-data.json"].map((name) => [
        "Write",
        { file_path: join(home, ".config/consent-layer", name), content: "x" },
      ] as const), // prettier-ignore
    ] as const)
      expect(await check(tool, input)).toContain('"permissionDecision":"deny"');

    const removed = await hook("uninstall");
    expect(removed.code, removed.stdout).toBe(0);
    expect(readFileSync(settings, "utf8")).toBe(original);
    expect(existsSync(handler.args[0]!)).toBe(false);
  }, 30_000);
});
