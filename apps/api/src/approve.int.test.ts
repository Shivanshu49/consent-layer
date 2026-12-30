import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RevisionViewSchema } from "@consent-layer/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DELAY_SENDS,
  GATEWAY,
  type TestApi,
  startTestApi,
} from "../test/harness.js";
import { type Io, run } from "./approve.js";
import { approverClient } from "./approver-client.js";
import { pairPhone } from "../test/enrol.js";

let t: TestApi;
let mark = 0;
beforeAll(async () => {
  // Of its own: every test API signs its audit checkpoints with its own key, so consent:audit
  // rightly reports the ones that other files left in the shared database.
  t = await startTestApi({ freshDatabase: true });
});
afterAll(() => t.close());
beforeEach(async () => {
  await t.reset();
  const { rows } = await t.sql.query<{ seq: string | null }>(
    "select max(seq) as seq from audit_events",
  );
  mark = Number(rows[0]?.seq ?? 0);
});

/** The real CLI against the real API, with the approver key and a scripted terminal. */
const cli = async (argv: string[], ...answers: string[]) => {
  const lines: string[] = [];
  const io: Io = {
    call: approverClient(t.base, t.approverSecret, t.env.serviceSecret),
    ask: (q) => {
      lines.push(q);
      return Promise.resolve(answers.shift() ?? "");
    },
    print: (line) => lines.push(line),
    interactive: true,
  };
  return { code: await run(argv, io), lines };
};
const events = async (type: string) =>
  (
    await t.sql.query<{ payload: Record<string, unknown> }>(
      "select payload from audit_events where seq > $1 and event_type = $2 order by seq",
      [mark, type],
    )
  ).rows.map((r) => r.payload);
const pending = async () => (await t.propose()).id;

describe("pnpm consent:approve / consent:deny against the API", () => {
  it("points to the paired phone and leaves the action waiting", async () => {
    const id = await pending();
    await pairPhone(t);
    const result = await cli(["approve", id], "approve");
    expect(result.code).toBe(1);
    expect(result.lines.at(-1)).toMatch(/paired phone/i);
    expect((await t.get(id)).status).toBe("pending_approval");
    expect((await cli(["deny", id], "deny")).code).toBe(0);
  });

  it("tells the user when approval still needs the identical Claude Code call", async () => {
    const { id } = await t.propose({ hook_key: "b".repeat(64) });
    const result = await cli(["approve", id], "approve");
    expect(result.lines).toContain(
      "Approved. If Claude Code stopped waiting, retry the same call in that session.",
    );
  });

  it("approves on the typed word, audited as the approver key", async () => {
    const id = await pending();
    const { code, lines } = await cli(["approve", id], "approve");
    expect(code).toBe(0);
    expect(lines).toContain("Approved: it runs now.");
    expect((await t.get(id)).status).toBe("executing");
    expect(await events("action.approved")).toEqual([
      expect.objectContaining({ via: "token" }),
    ]);
  });

  it("sends nothing on any other answer", async () => {
    const id = await pending();
    expect((await cli(["approve", id], "yes")).code).toBe(1);
    expect((await t.get(id)).status).toBe("pending_approval");
    expect(await events("action.approved")).toEqual([]);
  });

  it("says so when the approval window closed while you read it", async () => {
    const id = await pending();
    t.clock.advance(3_600_000 + 1_000);
    const { code, lines } = await cli(["approve", id], "approve");
    expect(code).toBe(1);
    expect(lines.some((l) => l.includes("approval window has closed"))).toBe(
      true,
    );
    expect((await t.get(id)).status).toBe("expired");
  });

  it("says so when it was decided elsewhere first", async () => {
    const id = await pending();
    expect((await t.user("POST", `/actions/${id}/deny`)).status).toBe(200);
    const { code, lines } = await cli(["approve", id], "approve");
    expect(code).toBe(1);
    expect(lines).toContain("Nothing to approve: it is denied.");
  });

  it("says so when it is decided between showing it and the answer", async () => {
    const id = await pending();
    const lines: string[] = [];
    const code = await run(["approve", id], {
      call: approverClient(t.base, t.approverSecret, t.env.serviceSecret),
      ask: async () => {
        await t.user("POST", `/actions/${id}/deny`);
        return "approve";
      },
      print: (line) => lines.push(line),
      interactive: true,
    });
    expect(code).toBe(1);
    expect(lines).toContain(
      "Nothing changed: Cannot approve: the action is denied",
    );
  });

  it("denies on the typed word", async () => {
    const id = await pending();
    expect((await cli(["deny", id], "deny")).code).toBe(0);
    expect((await t.get(id)).status).toBe("denied");
    expect(await events("action.denied")).toEqual([
      expect.objectContaining({ via: "token" }),
    ]);
  });

  it("cancels a scheduled action on the typed word, audited as the approver key", async () => {
    const { id } = await t.propose({ policies: [DELAY_SENDS] });
    expect((await t.get(id)).status).toBe("staged");
    expect((await cli(["cancel"])).lines.some((l) => l.startsWith(id))).toBe(
      true,
    );
    expect((await cli(["cancel", id], "no")).code).toBe(1);
    expect((await t.get(id)).status).toBe("staged");
    const { code, lines } = await cli(["cancel", id], "cancel");
    expect(code).toBe(0);
    expect(lines).toContain("Cancelled: it will not run.");
    expect((await t.get(id)).status).toBe("cancelled");
    expect(await events("action.cancelled")).toEqual([
      expect.objectContaining({ via: "token" }),
    ]);
  });

  it("lists what is waiting", async () => {
    const id = await pending();
    const { code, lines } = await cli(["approve"]);
    expect(code).toBe(0);
    expect(lines.some((l) => l.startsWith(id))).toBe(true);
  });
});

describe("pnpm consent:kill-switch, consent:revisions, consent:gateways against the API", () => {
  it("turns the kill switch off on the typed word, audited as the approver key", async () => {
    await t.killSwitch(true);
    expect((await cli(["kill-switch", "off"], "off")).code).toBe(0);
    expect((await cli(["kill-switch"])).lines).toContain("Kill switch: off");
    expect(await events("kill_switch.off")).toEqual([
      expect.objectContaining({ via: "token" }),
    ]);
  });

  it("turns it on without asking", async () => {
    await pending();
    const { code, lines } = await cli(["kill-switch", "on"]);
    expect(code).toBe(0);
    expect(lines).toContain(
      "Kill switch on: 1 held action(s) cancelled, 0 due action(s) stopped.",
    );
  });

  it("confirms a pending revision with the hash it showed", async () => {
    const revision = RevisionViewSchema.parse(
      (
        await t.call("POST", "/policies/revisions", {
          gateway_id: GATEWAY,
          policies: [
            {
              id: "no-delete",
              effect: "deny",
              action: "mail.delete",
              when: [],
            },
          ],
          limits: [],
        })
      ).body,
    );
    expect(revision.status).toBe("pending");
    const { code, lines } = await cli(
      ["revisions", revision.id, "confirm"],
      "confirm",
    );
    expect(code).toBe(0);
    expect(lines.some((l) => l.includes(revision.content_hash))).toBe(true);
    expect(
      (await t.user("GET", `/policies/revisions/${revision.id}`)).body,
    ).toMatchObject({ status: "confirmed" });
  });

  it("revokes a gateway on the typed word", async () => {
    expect((await cli(["gateways", GATEWAY, "revoke"], "revoke")).code).toBe(0);
    const gateways = (await t.user("GET", "/gateways")).body as {
      id: string;
      confirmed: boolean;
    }[];
    expect(gateways.find((g) => g.id === GATEWAY)?.confirmed).toBe(false);
  });
});

describe("pnpm consent:audit against the API", () => {
  it("says whether the log is intact", async () => {
    await pending();
    const intact = await cli(["audit"]);
    expect(intact.code).toBe(0);
    expect(intact.lines[0]).toMatch(/^Audit log intact: [1-9]/);
    // As the owner can. The payload goes back at the end: other tests here read the log too.
    const { rows } = await t.sql.query<{ payload: unknown }>(
      "select payload from audit_events where seq = $1",
      [mark + 1],
    );
    const write = async (payload: unknown) => {
      await t.sql.query("alter table audit_events disable trigger user");
      await t.sql.query("update audit_events set payload = $2 where seq = $1", [
        mark + 1,
        payload,
      ]);
      await t.sql.query("alter table audit_events enable trigger user");
    };
    await write({});
    const changed = await cli(["audit"]);
    await write(rows[0]!.payload);
    expect(changed.code).toBe(1);
    expect(changed.lines[0]).toMatch(/^The audit log FAILED its check/);
  });
});

describe("export and erase", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "consent-export-"));
    return () => rmSync(dir, { recursive: true, force: true });
  });
  const lines = (file: string) =>
    readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  it("writes every action and event, over many pages, to a new private file", async () => {
    // More than two pages of actions and events.
    await t.sql.query(
      `insert into actions (id, agent, server, tool, action, risk, provenance, decision, rule_id, reason, status, params_preview, limit_params, created_at, updated_at)
       select '00' || lpad(i::text, 24, '0'), 'old', 'gmail', 'send', 'gmail.send', 2, 'agent', 'ASK', 'risk_tier', 'r', 'done', '{}', '{}', now(), now() from generate_series(1, 450) i`,
    );
    await t.service["audit"].appendNow(
      Array.from({ length: 1100 }, (_, i) => ({
        event_type: "test.event",
        actor: "system" as const,
        payload: { i },
      })),
    );
    const { id } = await t.propose({ params: { to: "ann@old.example" } });
    const file = join(dir, "me.jsonl");
    const { code, lines: said } = await cli(["export", file]);
    expect(code, said.join("\n")).toBe(0);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const rows = lines(file);
    const ids = rows.filter((r) => r.type === "action").map((r) => r.id);
    expect(ids).toHaveLength(451);
    expect(new Set(ids).size).toBe(451);
    const { rows: seqs } = await t.sql.query<{ count: string }>(
      "select count(*) from audit_events",
    );
    const events = rows.filter((r) => r.type === "audit_event");
    expect(events).toHaveLength(Number(seqs[0]!.count));
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(JSON.stringify(events)).toContain("ann@old.example");
    expect(rows.some((r) => r.type === "gateway")).toBe(true);
    expect(rows.some((r) => r.type === "person")).toBe(false);
    expect(said.join("\n")).toContain("action: 451");
    // Never a secret, and never an existing file.
    expect(JSON.stringify(rows)).not.toMatch(/ciphertext|nonce|public_key/);
    expect((await cli(["export", file])).code).toBe(1);
    expect(lines(file)).toHaveLength(rows.length);
    expect(ids).toContain(id);
  });

  it("writes the people of a team too", async () => {
    await t.user("POST", "/team", { name: "Example" });
    const ben = { name: "Ben", email: "ben@example.com", role: "auditor" };
    await t.user("POST", "/team/members", ben);
    const file = join(dir, "team.jsonl");
    expect((await cli(["export", file])).code).toBe(0);
    const rows = lines(file);
    expect(rows.filter((r) => r.type === "team")).toEqual([
      { type: "team", name: "Example" },
    ]);
    expect(rows.filter((r) => r.type === "person")).toMatchObject([
      { id: "owner", role: "owner" },
      ben,
    ]);
  });

  describe("the report for an audit", () => {
    const events = (folder: string) => lines(join(folder, "events.jsonl"));
    /** As docs/compliance.md tells an auditor to do it, with nothing of ours. */
    const isWhole = (rows: Record<string, unknown>[]) =>
      rows.every(({ hash, prev_hash, ...rest }, i) => {
        const sorted = (value: unknown): unknown =>
          Array.isArray(value)
            ? value.map(sorted)
            : value && typeof value === "object"
              ? Object.fromEntries(
                  Object.entries(value)
                    .sort(([a], [b]) => (a < b ? -1 : 1))
                    .map(([key, it]) => [key, sorted(it)]),
                )
              : value;
        const made = createHash("sha256")
          .update(String(prev_hash) + JSON.stringify(sorted(rest)))
          .digest("hex");
        return made === hash && (i === 0 || rows[i - 1]!.hash === prev_hash);
      });

    it("says who decided what, and can be checked without us", async () => {
      await t.user("POST", "/team", { name: "Example | Ltd" });
      await t.user("POST", "/team/members", {
        name: "Ben *B*",
        email: "ben@example.com",
        role: "approver",
      });
      const { id } = await t.propose({ params: { to: "ann@old.example" } });
      await t.user("POST", `/actions/${id}/deny`);
      const folder = join(dir, "report");
      const { code, lines: said } = await cli(["report", folder]);
      expect(code, said.join("\n")).toBe(0);
      expect(statSync(folder).mode & 0o777).toBe(0o700);
      for (const file of ["report.md", "events.jsonl"])
        expect(statSync(join(folder, file)).mode & 0o777).toBe(0o600);
      const rows = events(folder);
      expect(rows.length).toBeGreaterThan(5);
      expect(isWhole(rows)).toBe(true);
      expect(isWhole([{ ...rows[0], actor: "x" }, ...rows.slice(1)])).toBe(
        false,
      );
      const text = readFileSync(join(folder, "report.md"), "utf8");
      expect(text).toContain("The audit log is complete");
      expect(text).toContain("Example \\| Ltd");
      expect(text).toContain("| Ben \\*B\\* | approver |");
      expect(text).toMatch(/\| Denied by a person \| [1-9]/);
      expect(text).toContain("team.member\\_added");
      // What an auditor does not need: whom your agents wrote to.
      expect(text + JSON.stringify(rows)).not.toContain("ann@old.example");
      expect(text).not.toContain("ben@example.com");
      // Never into a folder that is there.
      expect((await cli(["report", folder])).code).toBe(1);
    });

    it("takes only the days that you name", async () => {
      const day = (add: number) =>
        new Date(t.clock.now() + add * 86_400_000).toISOString().slice(0, 10);
      await pending();
      const today = join(dir, "today");
      expect((await cli(["report", today, day(0), day(0)])).code).toBe(0);
      const rows = events(today);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((e) => String(e.occurred_at).startsWith(day(0)))).toBe(
        true,
      );
      const later = join(dir, "later");
      expect((await cli(["report", later, day(1), day(2)])).code).toBe(0);
      expect(readFileSync(join(later, "events.jsonl"), "utf8")).toBe("");
      for (const wrong of [
        [day(1)],
        [day(1), day(0)],
        ["1.2.2026", day(0)],
        [day(0), day(0), "x"],
      ])
        expect((await cli(["report", join(dir, "x"), ...wrong])).code).toBe(2);
    });

    /** The command with an API that gives it these events and this check. */
    const fake = async () => {
      const { events: rows } = (await t.user("GET", "/audit?limit=500"))
        .body as { events: Record<string, unknown>[] };
      const verify = (await t.user("GET", "/audit/verify")).body as object;
      const report = async (name: string, list: unknown[], check = {}) => {
        const said: string[] = [];
        const io: Io = {
          call: (_, path) =>
            Promise.resolve(
              path === "/team"
                ? { name: null, people: [] }
                : path === "/audit/verify"
                  ? { ...verify, ...check }
                  : { events: list, next_after: null },
            ),
          ask: () => Promise.resolve(""),
          print: (line) => said.push(line),
          interactive: true,
        };
        const folder = join(dir, name);
        return {
          code: await run(["report", folder], io),
          text: readFileSync(join(folder, "report.md"), "utf8"),
          said,
        };
      };
      // One page of the log, as if that were all of it.
      const { seq, hash } = rows.at(-1)!;
      const valid = {
        valid: true,
        first_broken: null,
        problems: [],
        acknowledged: 0,
        head: { seq, hash },
      };
      return { report, rows, valid };
    };

    it("says so in its first lines if the log was changed", async () => {
      const { report, rows, valid } = await fake();
      expect((await report("good", rows, valid)).code).toBe(0);
      const changed = rows.map((e, i) => (i === 2 ? { ...e, actor: "x" } : e));
      for (const [name, list, check] of [
        // The API can say that all is well: the command looks for itself.
        ["changed", changed, valid],
        ["missing", rows.filter((_, i) => i !== 2), valid],
        ["short", rows.slice(0, -1), valid],
        ["said", rows, { ...valid, valid: false, problems: ["checkpoint 7"] }],
      ] as const) {
        const { code, text } = await report(name, [...list], check);
        expect(code, name).toBe(1);
        expect(text.slice(0, 800), name).toContain(
          "The audit log did NOT pass its check",
        );
      }
    });

    it("never calls a log complete whose missing part you acknowledged", async () => {
      const { report, rows, valid } = await fake();
      const text = "you acknowledged on 2026-12-01: truncated at seq 90";
      const cut = await report("cut", rows, {
        ...valid,
        warnings: [text],
        acknowledged: 1,
      });
      expect(cut.code).toBe(1);
      expect(cut.text).not.toContain("is complete");
      expect(cut.text).toContain("Events can be missing");
      expect(cut.text).toContain(text);
      expect(cut.said.join(" ")).toContain("Events can be missing");
    });

    it("says which events nobody signed yet, and what it cannot see", async () => {
      const { report, rows, valid } = await fake();
      const signed_through = Number(rows.at(-1)!.seq) - 3;
      const { text } = await report("some", rows, { ...valid, signed_through });
      expect(text).toContain(`Signed up to event ${signed_through}.`);
      expect(text).toContain("Events after it, not signed yet: 3.");
      expect(text).toContain("this check cannot see it");
    });

    it("leaves nothing if the API stops answering", async () => {
      const io: Io = {
        call: () => Promise.reject(new Error("gone")),
        ask: () => Promise.resolve(""),
        print: () => undefined,
        interactive: true,
      };
      expect(await run(["report", join(dir, "half")], io)).toBe(1);
      expect(readdirSync(dir)).toEqual([]);
    });
  });

  it("leaves no half file if the API stops answering", async () => {
    const io: Io = {
      call: (method, path) =>
        path.startsWith("/actions")
          ? Promise.resolve([{ id: "1" }])
          : Promise.reject(new Error("gone")),
      ask: () => Promise.resolve(""),
      print: () => undefined,
      interactive: true,
    };
    expect(await run(["export", join(dir, "half.jsonl")], io)).toBe(1);
    expect(readdirSync(dir)).toEqual([]);
    // Ctrl-C ends the process at once.
    const before = process.listeners("exit");
    const stopped: Io = {
      ...io,
      call: () => {
        expect(readdirSync(dir)).toEqual(["half.jsonl"]);
        for (const it of process.listeners("exit"))
          if (!before.includes(it)) it(130);
        expect(readdirSync(dir)).toEqual([]);
        return Promise.reject(new Error("stopped"));
      },
    };
    expect(await run(["export", join(dir, "half.jsonl")], stopped)).toBe(1);
    expect(process.listeners("exit")).toEqual(before);
  });

  it("erases on the typed word only", async () => {
    const { id } = await t.propose({ params: { to: "ann@old.example" } });
    await cli(["deny", id], "deny");
    const kept = await cli(["erase", "all"], "yes");
    expect(kept).toMatchObject({ code: 1 });
    expect(kept.lines.at(-1)).toBe("Nothing was erased.");
    expect(JSON.stringify(await t.get(id))).toContain("ann@old.example");
    // Another day: this one stays.
    expect((await cli(["erase", "2020-01-01"], "erase")).code).toBe(0);
    expect(JSON.stringify(await t.get(id))).toContain("ann@old.example");

    t.clock.advance(1);
    const done = await cli(["erase", "all"], "erase");
    expect(done.code, done.lines.join("\n")).toBe(0);
    expect(done.lines.join("\n")).toMatch(
      /Erased: \d+ actions, \d+ audit events/,
    );
    expect(await t.get(id)).toMatchObject({
      status: "denied",
      params_preview: {},
      reason: "You erased the details of this action.",
    });
    for (const argv of [
      ["erase"],
      ["erase", "June"],
      ["erase", "2026-02-31"],
      ["export"],
    ])
      expect((await cli(argv)).code, argv.join(" ")).toBe(2);
  });
});
