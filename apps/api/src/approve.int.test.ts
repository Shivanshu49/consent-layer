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
    call: approverClient(t.base, t.approverSecret),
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
      call: approverClient(t.base, t.approverSecret),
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
    // As the owner can: nothing in this file reads the log after this.
    await t.sql.query("alter table audit_events disable trigger user");
    await t.sql.query("update audit_events set payload = '{}' where seq = $1", [
      mark + 1,
    ]);
    await t.sql.query("alter table audit_events enable trigger user");
    const changed = await cli(["audit"]);
    expect(changed.code).toBe(1);
    expect(changed.lines[0]).toMatch(/^The audit log FAILED its check/);
  });
});
