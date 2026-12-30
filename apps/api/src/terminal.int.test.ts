import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TRUST_APPROVALS } from "@consent-layer/core";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Browser, codeOf } from "../test/browser.js";
import { type TestApi, WEB_ORIGIN, startTestApi } from "../test/harness.js";
import { SoftAuthenticator } from "../test/webauthn.js";

// The built commands in a real terminal (Python's pty, which passes our input on), and with piped
// input: the prompt itself, Ctrl-C and Ctrl-D, and that nothing but a terminal can say yes.

const PTY =
  "import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))";
const APPROVE = "approve.js";
const ENROLL = "enroll.js";

let t: TestApi;
let dir: string;
const running = new Set<ChildProcess>();
beforeAll(async () => {
  t = await startTestApi();
  dir = mkdtempSync(join(tmpdir(), "consent-terminal-"));
  for (const [name, key] of [
    ["approver.key", t.approverSecret],
    ["service.key", t.env.serviceSecret],
  ] as const)
    writeFileSync(join(dir, name), key.toString("base64"), { mode: 0o600 });
});
afterAll(async () => {
  await t.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => t.reset());
afterEach(() => {
  for (const child of running) child.kill("SIGKILL");
  running.clear();
});

function start(
  file: string,
  args: string[],
  terminal: boolean,
  apiUrl = t.base,
) {
  const command = [
    process.execPath,
    fileURLToPath(new URL(`../dist/${file}`, import.meta.url)),
    ...args,
  ];
  const [program = "", ...rest] = terminal
    ? ["python3", "-I", "-c", PTY, ...command]
    : command;
  const child = spawn(program, rest, {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      TERM: "xterm",
      CONSENT_API_URL: apiUrl,
      CONSENT_WEB_ORIGINS: WEB_ORIGIN,
      CONSENT_APPROVER_SECRET_FILE: join(dir, "approver.key"),
      CONSENT_SERVICE_SECRET_FILE: join(dir, "service.key"),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  running.add(child);
  let said = "";
  child.stdout.on("data", (data: Buffer) => (said += data.toString()));
  child.stderr.on("data", (data: Buffer) => (said += data.toString()));
  const code = new Promise<number | null>((done) => child.on("close", done));
  return {
    code,
    said: () => said,
    type: (text: string) => child.stdin.write(text),
    end: (text: string) => child.stdin.end(text),
    kill: (signal: NodeJS.Signals) => child.kill(signal),
    sees: (text: string | RegExp) =>
      vi.waitFor(
        () =>
          typeof text === "string"
            ? expect(said).toContain(text)
            : expect(said).toMatch(text),
        { timeout: 15_000, interval: 20 },
      ),
  };
}
const held = async () => (await t.proposeRaw({})).id;
const statusOf = async (id: string) => (await t.get(id)).status;

describe("consent:approve in a terminal", () => {
  it("approves on the typed word", async () => {
    const id = await held();
    const cli = start(APPROVE, ["approve", id], true);
    await cli.sees('"approve"');
    cli.type("approve\n");
    expect(await cli.code, cli.said()).toBe(0);
    expect(await statusOf(id)).not.toBe("pending_approval");
  });

  it.each([
    ["another word", "yes\n", 1],
    ["only Enter", "\n", 1],
    ["Ctrl-C", "\x03", 130],
    ["Ctrl-D", "\x04", 130],
  ])("sends nothing on %s", async (_, typed, code) => {
    const id = await held();
    const cli = start(APPROVE, ["approve", id], true);
    await cli.sees('"approve"');
    cli.type(typed);
    expect(await cli.code, cli.said()).toBe(code);
    expect(await statusOf(id)).toBe("pending_approval");
  });

  it("sends nothing for piped input", async () => {
    const id = await held();
    const cli = start(APPROVE, ["approve", id], false);
    cli.end("approve\napprove\n");
    expect(await cli.code, cli.said()).not.toBe(0);
    expect(await statusOf(id)).toBe("pending_approval");
  });
});

describe("consent:trust in a terminal", () => {
  it("confirms and resets on the typed word only", async () => {
    await t.rules({ policies: [], limits: [] });
    const { tool_hash } = await t.define();
    const send = (subject: string) =>
      t.proposeRaw({ tool_hash, params: { to: "bob@example.com", subject } });
    let id = "";
    for (let i = 0; i < TRUST_APPROVALS; i += 1) {
      const reply = await t.approve((await send(`Report ${i}`)).id);
      id = (reply.body as { trust_offer?: string }).trust_offer ?? "";
    }
    const answer = async (op: string, typed: string, terminal = true) => {
      const cli = start(APPROVE, ["trust", id, op], terminal);
      if (terminal) await cli.sees(`"${op}"`);
      if (terminal) cli.type(typed);
      else cli.end(typed);
      return cli.code;
    };
    const asks = async (typed: string) =>
      (await send(`After ${typed}`)).decision === "ASK";
    for (const [typed, code] of [
      ["yes\n", 1],
      ["\x03", 130],
      ["\x04", 130],
    ] as const) {
      expect(await answer("confirm", typed)).toBe(code);
      expect(await asks(typed)).toBe(true);
    }
    expect(await answer("confirm", "confirm\n", false)).not.toBe(0);
    expect(await asks("piped input")).toBe(true);
    expect(await answer("confirm", "confirm\n")).toBe(0);
    expect(await asks("confirm")).toBe(false);
    expect(await answer("reset", "\x03")).toBe(130);
    expect(await asks("Ctrl-C at reset")).toBe(false);
    expect(await answer("reset", "reset\n")).toBe(0);
    expect(await asks("reset")).toBe(true);
  });
});

describe("consent:team in a terminal", () => {
  const people = async () =>
    (
      (await t.user("GET", "/team")).body as {
        people: { name: string; role: string; removed_at: string | null }[];
      }
    ).people
      .filter((it) => !it.removed_at)
      .map((it) => `${it.name}: ${it.role}`);

  it("changes who is in it on the typed word only", async () => {
    const mail = "asha@example.com";
    for (const [args, word, before, after] of [
      [
        ["start", "Example", "Ltd"],
        "start",
        ["Owner: owner"],
        ["Owner: owner"],
      ],
      [
        ["add", mail, "approver", "Asha", "Rao"],
        "add",
        ["Owner: owner"],
        ["Owner: owner", "Asha Rao: approver"],
      ],
      [
        ["role", mail, "admin"],
        "change",
        ["Owner: owner", "Asha Rao: approver"],
        ["Owner: owner", "Asha Rao: admin"],
      ],
      [
        ["remove", mail],
        "remove",
        ["Owner: owner", "Asha Rao: admin"],
        ["Owner: owner"],
      ],
      [["erase", mail], "erase", ["Owner: owner"], ["Owner: owner"]],
    ] as const) /* prettier-ignore */ {
      const say = (typed: string, terminal = true) => {
        const cli = start(APPROVE, ["team", ...args], terminal);
        return { cli, typed, terminal };
      };
      const [stop, eof, no, piped] = await Promise.all(
        [say("\x03"), say("\x04"), say("yes\n"), say(`${word}\n`, false)].map(
          async ({ cli, typed, terminal }) => {
            if (terminal) await cli.sees(`"${word}"`);
            if (terminal) cli.type(typed);
            else cli.end(typed);
            return cli.code;
          },
        ),
      );
      expect([stop, eof, no]).toEqual([130, 130, 1]);
      expect(piped).not.toBe(0);
      expect(await people()).toEqual(before);
      const { cli } = say("");
      await cli.sees(`"${word}"`);
      cli.type(`${word}\n`);
      expect(await cli.code, cli.said()).toBe(0);
      expect(await people()).toEqual(after);
    }
  });
});

describe("consent:enroll in a terminal", () => {
  /** The link that the command shows, used by a browser. */
  async function registered(cli: ReturnType<typeof start>) {
    await cli.sees(/\/enroll#[\w-]{43}/);
    const url = /http\S+\/enroll#[\w-]{43}/.exec(cli.said())?.[0] ?? "";
    const key = new SoftAuthenticator();
    const browser = new Browser(t.base);
    expect((await browser.register(key, codeOf(url))).status).toBe(200);
    return { signIn: async () => (await browser.signIn(key)).status };
  }
  const passkeys = async () =>
    (await t.sql.query("select from auth_passkey")).rowCount;

  it("activates the passkey on the typed word", async () => {
    const cli = start(ENROLL, [], true);
    const { signIn } = await registered(cli);
    await cli.sees('"activate"');
    expect(await signIn()).toBe(401);
    cli.type("activate\n");
    expect(await cli.code, cli.said()).toBe(0);
    expect(await signIn()).toBe(200);
  });

  it("adds the passkey of a person of the team, and says so", async () => {
    await t.user("POST", "/team", { name: "Example" });
    const asha = { name: "Asha", email: "asha@example.com", role: "admin" };
    const { id } = (await t.user("POST", "/team/members", asha)).body as {
      id: string;
    };
    const nobody = start(ENROLL, ["--member", "eve@example.com"], true);
    expect(await nobody.code).toBe(1);
    expect(nobody.said()).toContain("Nobody in the team has the address");
    const reset = start(ENROLL, ["--reset", "--member", asha.email], true);
    expect(await reset.code).toBe(1);
    expect(reset.said()).toContain("only for you");

    const cli = start(ENROLL, ["--member", "ASHA@example.com"], true);
    const { signIn } = await registered(cli);
    expect(cli.said()).toContain("This is for Asha (asha@example.com)");
    await cli.sees('"activate"');
    cli.type("activate\n");
    expect(await cli.code, cli.said()).toBe(0);
    expect(await signIn()).toBe(200);
    const { rows } = await t.sql.query("select user_id from auth_passkey");
    expect(rows).toEqual([{ user_id: id }]);
  });

  it("deletes it for piped input", async () => {
    const cli = start(ENROLL, [], false);
    cli.type("activate\nyes\n");
    const { signIn } = await registered(cli);
    expect(await cli.code, cli.said()).toBe(1);
    expect(await signIn()).toBe(401);
    expect(await passkeys()).toBe(0);
  });

  it("stops on Ctrl-C while it waits, and at its question", async () => {
    const waiting = start(ENROLL, [], true);
    await waiting.sees(/\/enroll#[\w-]{43}/);
    waiting.type("\x03");
    expect(await waiting.code, waiting.said()).toBe(130);
    expect(waiting.said()).toContain("Stopped: nothing was sent.");

    const asking = start(ENROLL, [], true);
    const { signIn } = await registered(asking);
    await asking.sees('"activate"');
    asking.type("\x03");
    expect(await asking.code, asking.said()).toBe(130);
    expect(await signIn()).toBe(401);
  });

  it("--reset, --password and --security-key need a terminal", async () => {
    for (const option of ["--reset", "--password", "--security-key"]) {
      const cli = start(ENROLL, [option], false);
      cli.end("reset\n000000\n");
      expect(await cli.code, cli.said()).toBe(1);
      expect(cli.said()).toContain("nothing was sent");
    }
    const both = start(ENROLL, ["--phone", "--password"], true);
    expect(await both.code, both.said()).toBe(1);
    expect(both.said()).toContain("do not go together");
  });
});

describe("consent:export", () => {
  it.each(["SIGTERM", "SIGHUP"] as const)(
    "leaves no half of a file behind on %s",
    async (signal) => {
      const silent = createServer(() => undefined).listen(0, "127.0.0.1");
      await once(silent, "listening");
      const { port } = silent.address() as AddressInfo;
      const file = join(dir, `export-${signal}`);
      const cli = start(
        APPROVE,
        ["export", file],
        false,
        `http://127.0.0.1:${port}`,
      );
      await once(silent, "request");
      expect(existsSync(file)).toBe(true);
      cli.kill(signal);
      expect(await cli.code).toBe(143);
      expect(existsSync(file)).toBe(false);
      silent.closeAllConnections();
      silent.close();
    },
  );
});
