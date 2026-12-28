import { randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { CREDENTIAL_FILES, keyDirectory } from "@consent-layer/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cleanEnv,
  exec,
  install,
  newHome,
  pack,
  serve,
  terminal,
} from "./pack.js";

/** Every variable that names a key file, a credential file or the audit log. */
const VARIABLES = [
  "CONSENT_APPROVER_SECRET_FILE",
  "CONSENT_APPROVER_PUBLIC_KEY_FILE",
  "CONSENT_SERVICE_SECRET_FILE",
  "CONSENT_AUDIT_KEY_FILE",
  "CONSENT_AUDIT_ANCHOR_FILE",
  "CONSENT_SESSION_SECRET_FILE",
  "CONSENT_FORWARDER_SECRET_FILE",
  "CONSENT_VAPID_KEY_FILE",
  ...Object.values(CREDENTIAL_FILES).map(([variable]) => variable),
];
/** In `args`: a gateway config of this run's own, because its folder also holds the gateway's state. */
const CONFIG = "<config>";
const ID = "01JABCDEFGHJKMNPQRSTVWXYZ0";
const api = (name: string) =>
  join(import.meta.dirname, "../../../apps/api/dist", name);

/** A program, how it starts and which of the variables it reads. */
interface Program {
  name: string;
  /** `installed`: the packed command. `terminal`: the same, in a terminal. `node`: another file. */
  via: "installed" | "terminal" | "node";
  args: string[];
  reads: string[];
  input?: string;
  /** Its message is for an agent, so it names no variable. */
  silent?: true;
}
const APPROVER = ["CONSENT_APPROVER_SECRET_FILE"];
const POSTGRES = [
  "CONSENT_POSTGRES_PASSWORD_FILE",
  "CONSENT_POSTGRES_APP_PASSWORD_FILE",
];

// Windows has neither these commands nor their file modes; `init` there has its unit tests.
describe.skipIf(process.platform === "win32")(
  "a key pasted into a CONSENT_*_FILE variable",
  () => {
    let home: string;
    let command: string;
    let keys: string;
    let server: Awaited<ReturnType<typeof serve>>;
    let programs: Program[];
    beforeAll(async () => {
      home = newHome();
      command = install(pack(home), home);
      keys = keyDirectory({}, home);
      const made = await exec(command, ["setup"], {
        cwd: home,
        env: cleanEnv(home),
      });
      expect(made.code, made.stdout).toBe(0);
      server = await serve(
        () => ({
          body: {
            confirmed_revision: null,
            pending_revisions: [],
            policies: [],
            limits: [],
          },
        }),
        0,
        home,
      );
      mkdirSync(join(home, ".cursor"));
      writeFileSync(
        join(home, ".cursor", "mcp.json"),
        '{"mcpServers":{"notes":{"command":"notes"}}}',
        { mode: 0o600 },
      );
      const bin = join(home, "client", "dist");
      cpSync(join(command, ".."), bin, { recursive: true });
      programs = [
        ...[
          ["approve"],
          ["approve", ID],
          ["deny", ID],
          ["cancel", ID],
          ["kill-switch"],
          ["revisions"],
          ["gateways"],
          ["tools"],
          ["audit"],
          ["passkeys", "list"],
          ["enroll"],
        ].map((args): Program => ({
          name: args.join(" "),
          via: "installed",
          args,
          reads: APPROVER,
        })),
        {
          name: "compile (a checkout only)",
          via: "node",
          args: [api("approve.js"), "compile"],
          reads: APPROVER,
        },
        { name: "setup", via: "installed", args: ["setup"], reads: VARIABLES },
        {
          name: "setup in a terminal",
          via: "terminal",
          args: ["setup"],
          reads: VARIABLES,
        },
        {
          name: "doctor",
          via: "installed",
          args: ["doctor"],
          reads: VARIABLES,
        },
        { name: "init", via: "terminal", args: ["init"], reads: VARIABLES },
        { name: "uninstall", via: "terminal", args: ["uninstall"], reads: [] },
        {
          name: "hook install",
          via: "terminal",
          args: ["hook", "install"],
          reads: VARIABLES,
        },
        {
          name: "hook uninstall",
          via: "terminal",
          args: ["hook", "uninstall"],
          reads: [],
        },
        {
          name: "phone check",
          via: "installed",
          args: ["phone", "check"],
          reads: [],
        },
        {
          name: "the gateway",
          via: "node",
          args: [join(bin, "gateway.mjs"), "--config", CONFIG],
          reads: VARIABLES,
        },
        {
          name: "the Claude Code hook",
          via: "node",
          args: [join(bin, "claude-code.mjs"), "--config", CONFIG],
          reads: VARIABLES,
          silent: true,
          input: JSON.stringify({
            hook_event_name: "PreToolUse",
            session_id: "s",
            tool_use_id: "t",
            cwd: home,
            tool_name: "Read",
            tool_input: { file_path: "a.txt" },
          }),
        },
        {
          name: "guard, for the SDKs",
          via: "installed",
          args: ["guard", "--config", CONFIG],
          reads: VARIABLES,
          silent: true,
          input: JSON.stringify({
            ...{ event: "call", session: "s", call: "c", agent: "a" },
            ...{ action: "notes.read_note", params: {}, cwd: home },
          }),
        },
        {
          name: "the API",
          via: "node",
          args: [api("main.js")],
          reads: VARIABLES.filter((name) => !POSTGRES.includes(name)),
        },
        {
          name: "the migration step",
          via: "node",
          args: [api("consent-migrate.js")],
          reads: [
            "CONSENT_DATABASE_URL_FILE",
            "CONSENT_MIGRATION_DATABASE_URL_FILE",
          ],
        },
      ];
    }, 60_000);
    afterAll(() => {
      server?.close();
      rmSync(home, { recursive: true, force: true });
    });

    const tree = (dir: string) =>
      readdirSync(dir, { recursive: true }).map(String).sort();
    /** Runs `jobs`, a few at a time: each starts a process. */
    async function each<T>(jobs: T[], work: (job: T) => Promise<void>) {
      const left = [...jobs];
      await Promise.all(
        Array.from({ length: 4 }, async () => {
          for (let job = left.pop(); job !== undefined; job = left.pop())
            await work(job);
        }),
      );
    }

    it("is never printed, saved or used as a file name; the error names the variable", async () => {
      const cwd = mkdtempSync(join(home, "project-"));
      const before = tree(keys);
      const client = readFileSync(join(home, ".cursor", "mcp.json"), "utf8");
      const key = randomBytes(32).toString("base64").replaceAll("/", "a");
      const pasted = [key, `/${key.slice(1, 30)}`];
      const jobs = programs.flatMap((program) => {
        const { reads } = program;
        const others = VARIABLES.filter((name) => !reads.includes(name));
        return [
          ...reads.flatMap((name) =>
            pasted.map((value) => ({ program, names: [name], value })),
          ),
          // The ones it does not read, all at once. The API would start.
          ...(others.length && program.name !== "the API"
            ? [{ program, names: others, value: key }]
            : []),
        ];
      });
      await each(jobs, async ({ program, names, value }) => {
        const { via, input, silent } = program;
        const args = program.args.map((arg) => {
          if (arg !== CONFIG) return arg;
          const file = join(mkdtempSync(join(home, "gateway-")), "config.json");
          writeFileSync(
            file,
            '{"servers":[{"name":"notes","command":"notes"}]}',
          );
          return file;
        });
        const options = {
          cwd,
          env: {
            ...cleanEnv(home),
            CONSENT_API_URL: server.url,
            REDIS_URL: "redis://127.0.0.1:1",
            ...(program.name === "the migration step"
              ? { CONSENT_CONTAINER: "1" }
              : {}),
            ...Object.fromEntries(names.map((name) => [name, value])),
          },
          ...(input ? { input } : {}),
        };
        const run =
          via === "terminal"
            ? await terminal("no", command, args, options)
            : via === "installed"
              ? await exec(command, args, options)
              : await exec(process.execPath, args, options);
        const said = run.stdout + run.stderr;
        const where = `${program.name}, ${names.join(" ")}: ${said}`;
        expect(said.includes(value.slice(1, 20)), where).toBe(false);
        expect(said, where).not.toBe("");
        const [name] = names;
        if (!name || !program.reads.includes(name)) return;
        if (silent) expect(said, where).toContain('"deny"');
        else {
          expect(said, where).toContain(name);
          // Setup does not write the audit log: its doctor report warns, and the keys are fine.
          const warned =
            args[0] === "setup" && name === "CONSENT_AUDIT_ANCHOR_FILE";
          expect(run.code, where).toBe(warned ? 0 : 1);
        }
      });
      expect(readdirSync(cwd)).toEqual([]);
      expect(tree(keys)).toEqual(before);
      expect(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).toBe(
        client,
      );
      expect(existsSync(join(home, ".claude"))).toBe(false);
    }, 180_000);
  },
);
