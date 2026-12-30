import { createHmac, randomBytes } from "node:crypto";
import { appendFile, readFile, rm, stat, writeFile } from "node:fs/promises";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import {
  BODY,
  DELAY_SENDS,
  GATEWAY,
  READ_CALL,
  type TestApi,
  proposal,
  startTestApi,
} from "../test/harness.js";
import {
  CHECKPOINT_EVERY_MS,
  GENESIS_HASH,
  RefusalTally,
  hashOf,
} from "./audit.js";

// Each test gets a database of its own: several tamper with the chain on purpose.
const apis: TestApi[] = [];
afterEach(async () => {
  await Promise.all(apis.splice(0).map((a) => a.close()));
});
async function fresh() {
  const t = await startTestApi({ freshDatabase: true });
  apis.push(t);
  await t.reset();
  return t;
}

interface EventView {
  seq: number;
  event_type: string;
  actor: string;
  action_id: string | null;
  agent: string | null;
  source: string;
  payload: Record<string, unknown>;
  details: { salt: string; content: Record<string, unknown> } | null;
  occurred_at: string;
  prev_hash: string;
  hash: string;
}
const events = async (t: TestApi, query = "") =>
  (
    (await t.user("GET", `/audit?limit=500${query}`)).body as {
      events: EventView[];
    }
  ).events;
const verify = async (t: TestApi) =>
  (await t.user("GET", "/audit/verify")).body as {
    valid: boolean;
    events: number;
    first_broken: { seq: number; problem: string } | null;
    problems: string[];
    anchor_problems: { id: string; problem: string }[];
    warnings: string[];
  };
const entries = (n: number, tag = "e") =>
  Array.from({ length: n }, (_, i) => ({
    event_type: "test.event",
    actor: "system" as const,
    payload: { tag, i },
  }));
/** As the owner, with the append-only triggers off: what an attacker with the owner role can do. */
async function asAttacker(
  t: TestApi,
  statements: (db: pg.Pool) => Promise<void>,
) {
  await t.sql.query("alter table audit_events disable trigger user");
  await t.sql.query("alter table audit_checkpoints disable trigger user");
  try {
    await statements(t.sql);
  } finally {
    await t.sql.query("alter table audit_events enable trigger user");
    await t.sql.query("alter table audit_checkpoints enable trigger user");
  }
}

describe("what the audit log records", () => {
  it("records the lifecycle with who did it, as redacted summaries", async () => {
    const t = await fresh();
    const { id } = await t.propose();
    await t.approve(id);
    await t.claimAll();
    await t.call("POST", `/actions/${id}/result`, {
      gateway_id: GATEWAY,
      status: "done",
    });
    const staged = await t.propose({
      policies: [DELAY_SENDS],
      params: { to: "x@example.com", subject: "s", body: BODY },
    });
    t.clock.advance(120_000);
    await t.service.fire(staged.id);
    await t.killSwitch(true);
    const log = await events(t);
    const mine = log
      .filter((e) => e.action_id === id)
      .map((e) => [e.event_type, e.actor]);
    expect(mine).toEqual([
      ["action.proposed", "agent"],
      ["action.approved", "user"],
      ["action.executing", "user"],
      ["action.claimed", "agent"],
      ["action.done", "agent"],
    ]);
    expect(
      log
        .filter((e) => e.action_id === staged.id)
        .map((e) => [e.event_type, e.actor]),
    ).toEqual([
      ["action.proposed", "agent"],
      ["action.executing", "system"],
      ["action.failed", "user"], // the kill switch stopped it before it started
    ]);
    expect(
      log.some(
        (e) => e.event_type === "policies.confirmed" && e.actor === "user",
      ),
    ).toBe(true);
    expect(log.at(-1)).toMatchObject({
      event_type: "kill_switch.on",
      actor: "user",
    });
    // Summaries only: the redacted preview, never params or bodies.
    const text = JSON.stringify(log);
    expect(text).not.toContain(BODY);
    expect(
      log.find((e) => e.event_type === "action.proposed")?.details?.content,
    ).toMatchObject({
      params_preview: {
        to: "bob@example.com",
        subject: "Hi",
        body: "[redacted]",
      },
    });
    expect(log.every((e) => !("params" in e.payload))).toBe(true);
    expect(log.every((e) => e.agent === null || e.agent === "test-agent")).toBe(
      true,
    );
    expect((await verify(t)).valid).toBe(true);
  });

  it("keeps offline replays' original times, marked offline_replay", async () => {
    const t = await fresh();
    const id = "01JABCDEFGHJKMNPQRSTVWXYZ0";
    const created = "2026-01-02T03:04:05.000Z";
    const finished = "2026-01-02T03:04:06.000Z";
    await t.call("POST", "/actions/replay", {
      gateway_id: GATEWAY,
      actions: [
        {
          id,
          agent: "test-agent",
          server: "mail",
          tool: "list_messages",
          action: "gmail.read",
          risk: 0,
          provenance: "agent",
          decision: "ALLOW",
          rule_id: "risk_tier",
          reason: "Read-only action (risk 0).",
          status: "done",
          params_preview: {},
          created_at: created,
          finished_at: finished,
        },
      ],
    });
    const log = (await events(t)).filter((e) => e.action_id === id);
    expect(log.map((e) => [e.event_type, e.source, e.occurred_at])).toEqual([
      ["action.proposed", "offline_replay", created],
      ["action.done", "offline_replay", finished],
    ]);
  });

  it("is approver-only, and pages and filters", async () => {
    const t = await fresh();
    expect((await t.call("GET", "/audit")).status).toBe(403);
    expect((await t.call("GET", "/audit/verify")).status).toBe(403);
    await t.audit.appendNow(entries(5));
    await t.propose(READ_CALL);
    const page1 = (await t.user("GET", "/audit?limit=2")).body as {
      events: EventView[];
      next_after: number | null;
    };
    expect(page1.events.map((e) => e.seq)).toEqual([1, 2]);
    const page2 = (
      await t.user("GET", `/audit?limit=2&after=${page1.next_after}`)
    ).body as { events: EventView[] };
    expect(page2.events.map((e) => e.seq)).toEqual([3, 4]);
    const agent = await events(t, "&agent=test-agent");
    expect(agent.length).toBeGreaterThan(0);
    expect(agent.every((e) => e.agent === "test-agent")).toBe(true);
    const future = new Date(Date.now() + 365 * 86_400_000).toISOString();
    expect(await events(t, `&from=${encodeURIComponent(future)}`)).toEqual([]);
  });
});

describe("append-only", () => {
  it("the runtime role cannot change, delete, truncate or unprotect the log", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(3));
    const runtime = new pg.Client({ connectionString: t.runtimeUrl });
    await runtime.connect();
    try {
      for (const statement of [
        "update audit_events set payload = '{}' where seq = 1",
        "delete from audit_events where seq = 1",
        "truncate audit_events",
        "delete from audit_checkpoints",
        "alter table audit_events disable trigger user",
      ])
        await expect(runtime.query(statement), statement).rejects.toThrow(
          /permission denied|must be owner/,
        );
      // It can append and read.
      expect(
        (await runtime.query("select count(*)::int as n from audit_events"))
          .rows[0],
      ).toEqual({ n: 3 });
    } finally {
      await runtime.end();
    }
  });

  it("even the owner is stopped by the triggers", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(2));
    for (const statement of [
      "update audit_events set payload = '{}' where seq = 1",
      "delete from audit_events where seq = 1",
      "truncate audit_events",
    ])
      await expect(t.sql.query(statement), statement).rejects.toThrow(
        /append-only/,
      );
  });
});

describe("verify: tampering, deletion, truncation, rewrites", () => {
  it("finds an edited event: the first broken link", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(10));
    expect((await verify(t)).valid).toBe(true);
    await asAttacker(t, (db) =>
      db
        .query(
          `update audit_events set payload = '{"tag":"forged"}' where seq = 4`,
        )
        .then(() => undefined),
    );
    expect(await verify(t)).toMatchObject({
      valid: false,
      first_broken: {
        seq: 4,
        problem: "hash does not match the event's content (edited)",
      },
    });
  });

  it("finds a deleted event", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(10));
    await asAttacker(t, (db) =>
      db.query("delete from audit_events where seq = 6").then(() => undefined),
    );
    expect(await verify(t)).toMatchObject({
      valid: false,
      first_broken: { seq: 6, problem: "events 6..6 are missing (deleted)" },
    });
  });

  it("finds truncation: the chain ends before a signed checkpoint", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(100)); // signs a checkpoint at seq 100
    await t.audit.appendNow(entries(5));
    expect(await verify(t)).toMatchObject({ valid: true, events: 105 });
    await asAttacker(t, (db) =>
      db.query("delete from audit_events where seq > 95").then(() => undefined),
    );
    const report = await verify(t);
    expect(report.valid).toBe(false);
    expect(report.first_broken).toBeNull(); // what is left is a consistent chain...
    expect(report.problems).toContain(
      "truncated: the chain ends at seq 95, before the signed checkpoint at seq 100",
    );
  });

  it("finds a whole-chain rewrite done without the audit key", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(100));
    await t.audit.appendNow(entries(3));
    // The attacker recomputes every hash over edited content: the chain itself checks out.
    const rewrite = async (db: pg.Pool) => {
      const { rows } = await db.query<{
        seq: string;
        id: string;
        action_id: string | null;
        event_type: string;
        actor: "agent" | "user" | "system";
        agent: string | null;
        source: string;
        payload: Record<string, unknown>;
        occurred_at: Date;
        recorded_at: Date;
      }>("select * from audit_events order by seq");
      let prev = GENESIS_HASH;
      for (const r of rows) {
        const row = {
          seq: Number(r.seq),
          id: r.id,
          actionId: r.action_id,
          eventType: r.event_type,
          actor: r.actor,
          agent: r.agent,
          source: r.source,
          payload: { ...r.payload, tag: "rewritten" },
          occurredAt: r.occurred_at,
          recordedAt: r.recorded_at,
          prevHash: prev,
        };
        const hash = hashOf(row);
        await db.query(
          "update audit_events set payload = $1, prev_hash = $2, hash = $3 where seq = $4",
          [row.payload, prev, hash, row.seq],
        );
        prev = hash;
      }
    };
    await asAttacker(t, rewrite);
    const kept = await verify(t);
    expect(kept.first_broken).toBeNull();
    expect(kept.problems).toContain(
      "rewritten: the chain at seq 100 differs from what was signed there",
    );
    // Re-signing the checkpoint without the real key does not help...
    await asAttacker(t, async (db) => {
      const { rows } = await db.query<{ hash: string }>(
        "select hash from audit_events where seq = 100",
      );
      const forged = createHmac("sha256", randomBytes(32))
        .update(`consent-layer/audit-checkpoint/v1\n100\n${rows[0]?.hash}`)
        .digest("hex");
      await db.query(
        "update audit_checkpoints set head_hash = $1, mac = $2 where seq = 100",
        [rows[0]?.hash, forged],
      );
    });
    expect((await verify(t)).problems).toContain(
      "checkpoint at seq 100 has an invalid signature (not written with the audit key)",
    );
    // ...and neither does deleting the checkpoints: the anchor file outside the DB still has them...
    await asAttacker(t, (db) =>
      db.query("delete from audit_checkpoints").then(() => undefined),
    );
    const gone = await verify(t);
    expect(gone.valid).toBe(false);
    expect(gone.problems).toContain(
      "rewritten: the chain at seq 100 differs from the checkpoint in the anchor file",
    );
    // ...and without the anchor file too (an attacker with a shell), the count rule still fires.
    await rm(t.env.auditAnchorFile);
    const bare = await verify(t);
    expect(bare.valid).toBe(false);
    expect(bare.problems).toContain(
      "checkpoints missing: 103 events since the last signed checkpoint (one is written every 100)",
    );
  });
});

describe("erasing private details", () => {
  const before = (t: TestApi) => new Date(t.clock.now()).toISOString();
  /** One finished call with an address and an error in it, then one that waits. */
  async function used() {
    const t = await fresh();
    const { id } = await t.propose({ params: { to: "ann@old.example" } });
    await t.approve(id);
    await t.claimAll();
    await t.call("POST", `/actions/${id}/result`, {
      gateway_id: GATEWAY,
      status: "failed",
      error: "no mailbox for ann@old.example",
    });
    const waiting = await t.propose({ params: { to: "bea@new.example" } });
    t.clock.advance(1000);
    return { t, id, waiting: waiting.id };
  }

  it("removes them from the actions and the log, and the chain stays whole", async () => {
    const { t, id, waiting } = await used();
    const old = await events(t);
    expect(JSON.stringify(old)).toContain("ann@old.example");
    const { status, body } = await t.user("POST", "/data/erase", {
      before: before(t),
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({ actions: 1, waiting: 1, kept: 0 });

    const log = await events(t);
    expect(JSON.stringify(log)).not.toMatch(/ann@|no mailbox/);
    // The rest of each event is as it was, its hash too.
    expect(
      log.slice(0, old.length).map((e) => ({ ...e, details: null })),
    ).toEqual(old.map((e) => ({ ...e, details: null })));
    expect(log.at(-1)).toMatchObject({
      event_type: "data.erased",
      actor: "user",
      payload: { through_seq: old.at(-1)!.seq, actions: 1, via: "token" },
    });
    const report = await verify(t);
    expect(report).toMatchObject({ valid: true, problems: [] });
    expect(report.warnings.join()).toContain(
      `the details of the events up to ${old.at(-1)!.seq}`,
    );

    const { rows } = await t.sql.query("select * from actions where id = $1", [
      id,
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/ann@|no mailbox/);
    expect(rows[0]).toMatchObject({ status: "failed", recipients: null });
    // What still waits keeps everything that you need to decide.
    const held = await t.user("GET", `/actions/${waiting}`);
    expect(JSON.stringify(held.body)).toContain("bea@new.example");
    expect((await t.approve(waiting)).status).toBe(200);
  });

  it("leaves what came after the date", async () => {
    const { t } = await used();
    const at = before(t);
    t.clock.advance(1000);
    const later = await t.propose({ params: { to: "cid@late.example" } });
    await t.user("POST", `/actions/${later.id}/deny`);
    await t.user("POST", "/data/erase", { before: at });
    const text = JSON.stringify(await events(t));
    expect(text).toContain("cid@late.example");
    expect(text).not.toContain("ann@old.example");
    expect((await verify(t)).valid).toBe(true);
  });

  it("finds details that were edited, or removed without an erasure", async () => {
    const { t } = await used();
    await t.sql.query(
      'alter table audit_details disable trigger user; update audit_details set content = \'{"reason": "x"}\' where seq = (select min(seq) from audit_details); alter table audit_details enable trigger user',
    );
    expect(await verify(t)).toMatchObject({
      valid: false,
      first_broken: { problem: expect.stringContaining("details") as string },
    });
    await t.sql.query(
      "delete from audit_details where seq = (select min(seq) from audit_details)",
    );
    const report = await verify(t);
    expect(report.valid).toBe(false);
    expect(report.problems.join()).toMatch(/details of event \d+ are missing/);
  });

  it("does not take an erasure for more than it covers", async () => {
    const { t } = await used();
    await t.user("POST", "/data/erase", { before: before(t) });
    const later = await t.propose({ params: { to: "cid@late.example" } });
    await t.sql.query(
      "delete from audit_details where seq in (select seq from audit_events where action_id = $1)",
      [later.id],
    );
    expect((await verify(t)).valid).toBe(false);
  });

  it("is for the terminal only, and never for a date that has not come", async () => {
    const t = await fresh();
    expect(
      (await t.call("POST", "/data/erase", { before: before(t) })).status,
    ).toBe(403);
    const future = new Date(t.clock.now() + 60_000).toISOString();
    expect(
      (await t.user("POST", "/data/erase", { before: future })).status,
    ).toBe(400);
    expect((await t.user("POST", "/data/erase", {})).status).toBe(400);
  });

  it("counts the events of an older version, which it cannot change", async () => {
    const t = await fresh();
    await t.service["audit"].appendNow([
      {
        event_type: "action.proposed",
        actor: "agent",
        payload: { params_preview: { to: "old@v1.example" } },
      },
    ]);
    t.clock.advance(1000);
    expect(
      (await t.user("POST", "/data/erase", { before: before(t) })).body,
    ).toMatchObject({ kept: 1 });
    expect((await verify(t)).valid).toBe(true);
  });
});

describe("checkpoints and concurrency", () => {
  it("signs a checkpoint every 100 events, and after 5 minutes for fewer", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(3));
    expect(await t.audit.checkpointIfDue()).toBe(false);
    t.clock.advance(CHECKPOINT_EVERY_MS);
    expect(await t.audit.checkpointIfDue()).toBe(true);
    expect(await t.audit.checkpointIfDue()).toBe(false); // the head has not moved
    const { rows } = await t.sql.query<{ seq: string }>(
      "select seq from audit_checkpoints",
    );
    expect(rows.map((r) => Number(r.seq))).toEqual([3]);
    expect((await verify(t)).valid).toBe(true);
  });

  it("signs an overdue >=100-event checkpoint on sweep even before 5 minutes have passed", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(100));
    // Simulate a crash after committing 100 events before the async checkpoint completed.
    await asAttacker(t, (db) =>
      db.query("delete from audit_checkpoints").then(() => undefined),
    );
    await rm(t.env.auditAnchorFile, { force: true });
    expect((await verify(t)).valid).toBe(false);
    // No time elapsed (< 5 minutes), yet checkpointIfDue catches the 100-event backlog.
    expect(await t.audit.checkpointIfDue()).toBe(true);
    expect((await verify(t)).valid).toBe(true);
  });

  it("concurrent writers never fork the chain", async () => {
    const t = await fresh();
    await Promise.all([
      ...Array.from({ length: 40 }, (_, i) =>
        t.audit.appendNow(entries(3, `w${i}`)),
      ),
      ...Array.from({ length: 20 }, (_, i) =>
        t.propose({
          params: { to: `c${i}@example.com`, subject: "s", body: "b" },
        }),
      ),
    ]);
    const { rows } = await t.sql.query<{ seq: string; prev_hash: string }>(
      "select seq, prev_hash from audit_events order by seq",
    );
    const seqs = rows.map((r) => Number(r.seq));
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));
    // A fork would be two events claiming the same predecessor.
    expect(new Set(rows.map((r) => r.prev_hash)).size).toBe(rows.length);
    const report = await verify(t);
    expect(report).toMatchObject({
      valid: true,
      first_broken: null,
      problems: [],
    });
    expect(report.events).toBe(rows.length);
  });
});

describe("the anchor file: checkpoints outside the database", () => {
  const anchors = async (t: TestApi) =>
    (await readFile(t.env.auditAnchorFile, "utf8"))
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as { seq: number; head_hash: string; mac: string },
      );

  it("gets every checkpoint (0600, appended), the same as the database", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(100)); // count checkpoint at 100
    await t.audit.appendNow(entries(2));
    t.clock.advance(CHECKPOINT_EVERY_MS);
    expect(await t.audit.checkpointIfDue()).toBe(true); // time checkpoint at 102
    expect((await stat(t.env.auditAnchorFile)).mode & 0o777).toBe(0o600);
    const file = await anchors(t);
    const { rows } = await t.sql.query<{
      seq: string;
      head_hash: string;
      mac: string;
    }>("select seq, head_hash, mac from audit_checkpoints order by seq");
    expect(file.map((a) => [a.seq, a.head_hash, a.mac])).toEqual(
      rows.map((r) => [Number(r.seq), r.head_hash, r.mac]),
    );
    expect(file.map((a) => a.seq)).toEqual([100, 102]);
  });

  it("reports a checkpoint in the file but gone from the database as truncation", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(100));
    await t.audit.appendNow(entries(5));
    // The newest events cut off together with every checkpoint after them: the DB alone checks out.
    await asAttacker(t, async (db) => {
      await db.query("delete from audit_events where seq > 95");
      await db.query("delete from audit_checkpoints");
    });
    const report = await verify(t);
    expect(report.first_broken).toBeNull();
    expect(report.valid).toBe(false);
    expect(report.problems).toContain(
      "truncated: the checkpoint at seq 100 in the anchor file is missing from the database, and the chain ends at seq 95",
    );
  });

  it("fails the check when the anchor file is gone, or has a line it cannot read (P2.1c review, L5)", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(100)); // a checkpoint at 100, in the database and the file
    expect((await verify(t)).valid).toBe(true);
    // What deleting the file after cutting off the newest events and checkpoints leaves behind.
    const text = await readFile(t.env.auditAnchorFile, "utf8");
    await rm(t.env.auditAnchorFile);
    const gone = await verify(t);
    expect(gone.valid).toBe(false);
    expect(gone.problems).toEqual([
      "the anchor file is missing although the database has checkpoints",
    ]);
    expect(gone.warnings).toEqual([]);
    // Emptying it hides as much.
    await writeFile(t.env.auditAnchorFile, "\n", { mode: 0o600 });
    expect((await verify(t)).problems).toEqual([
      "the anchor file is empty although the database has checkpoints",
    ]);
    // Garbling a line instead hides that checkpoint just as well.
    await writeFile(t.env.auditAnchorFile, `${text}not a checkpoint\n`, {
      mode: 0o600,
    });
    const garbled = await verify(t);
    expect(garbled.valid).toBe(false);
    expect(garbled.problems).toEqual([
      "line 2 of the anchor file cannot be read",
    ]);
  });

  it("flags an anchor line written without the audit key", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(3));
    await appendFile(
      t.env.auditAnchorFile,
      `${JSON.stringify({ seq: 3, head_hash: "f".repeat(64), mac: "0".repeat(64), created_at: new Date().toISOString() })}\n`,
    );
    expect((await verify(t)).problems).toContain(
      "anchor file entry at seq 3 has an invalid signature (not written with the audit key)",
    );
  });
});

describe("acknowledging a problem of the anchor file", () => {
  type Found = { id: string; problem: string }[];
  const post = (t: TestApi, found: Found) =>
    t.user("POST", "/audit/acknowledge", { ids: found.map((it) => it.id) });

  it("is for one line, and the log keeps it", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(100));
    // A crash in the middle of a line.
    await appendFile(t.env.auditAnchorFile, '{"seq": 1');
    const found = (await verify(t)).anchor_problems;
    expect(found.map((it) => it.problem)).toEqual([
      "line 2 of the anchor file cannot be read",
    ]);
    expect((await post(t, [])).status).toBe(400);
    expect(
      (await post(t, [...found, { id: "0".repeat(64), problem: "x" }])).status,
    ).toBe(409);
    expect((await post(t, found)).body).toMatchObject({
      valid: true,
      problems: [],
      anchor_problems: [],
      warnings: [expect.stringMatching(/^you acknowledged on .*: line 2 of/)],
      acknowledged: 1,
    });
    expect((await events(t)).at(-1)).toMatchObject({
      event_type: "audit.acknowledged",
      actor: "user",
      payload: { via: "token" },
    });
    // The next checkpoints are readable, and another bad line fails the check again.
    await t.audit.appendNow(entries(100));
    expect((await verify(t)).valid).toBe(true);
    await appendFile(t.env.auditAnchorFile, '{"seq": 2\n');
    expect((await verify(t)).valid).toBe(false);
  });

  // Re-review of M5: the next checkpoint made the file again, and the check was happy.
  it("is needed also after the next checkpoint made the file again", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(250));
    await rm(t.env.auditAnchorFile);
    const gone = await verify(t);
    await t.audit.appendNow(entries(200));
    const later = await verify(t);
    expect(later.valid).toBe(false);
    const [problem] = later.anchor_problems;
    expect(problem?.problem).toMatch(
      /^the anchor file does not have \d+ of the database's \d+ checkpoints \(seq \d+ to 250\): lines were removed/,
    );
    // Still the same problem, so an answer from before counts for it.
    expect(later.anchor_problems.map((it) => it.id)).toEqual(
      gone.anchor_problems.map((it) => it.id),
    );
    expect((await post(t, later.anchor_problems)).body).toMatchObject({
      valid: true,
    });
    // One more line that goes is a new problem.
    const lines = (await readFile(t.env.auditAnchorFile, "utf8")).split("\n");
    await writeFile(t.env.auditAnchorFile, lines.slice(1).join("\n"));
    expect((await verify(t)).valid).toBe(false);
  });

  it("does not cover the next time the file is gone", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(100));
    for (let i = 0; i < 2; i++) {
      await rm(t.env.auditAnchorFile);
      const { valid, anchor_problems: found } = await verify(t);
      expect(valid).toBe(false);
      expect((await post(t, found)).body).toMatchObject({ valid: true });
      await t.audit.appendNow(entries(3));
      expect((await verify(t)).valid).toBe(true);
    }
  });

  // Review of M5: the newest checkpoint was the same one, so the old answer covered the attack.
  it("does not cover a log that somebody cuts back to it", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(100));
    await rm(t.env.auditAnchorFile);
    const { anchor_problems: found } = await verify(t);
    expect((await post(t, found)).body).toMatchObject({ valid: true });
    await t.audit.appendNow(entries(350));
    await asAttacker(t, async (db) => {
      await db.query("delete from audit_events where seq > 101");
      await db.query("delete from audit_checkpoints where seq > 100");
    });
    await rm(t.env.auditAnchorFile);
    const cut = await verify(t);
    expect(cut.anchor_problems.map((it) => it.id)).toEqual(
      found.map((it) => it.id),
    );
    expect(cut.valid).toBe(false);
  });

  it("covers each garbled line by its own place in the file", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(100));
    await appendFile(t.env.auditAnchorFile, "garbled\ngarbled\n");
    const { anchor_problems: found } = await verify(t);
    expect(new Set(found.map((it) => it.id)).size).toBe(2);
    expect((await post(t, found)).body).toMatchObject({ valid: true });
    await appendFile(t.env.auditAnchorFile, "garbled\n");
    expect((await verify(t)).valid).toBe(false);
  });

  it("lets the log go on after a restored backup", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(100));
    await asAttacker(t, async (db) => {
      await db.query("delete from audit_events where seq > 90");
      await db.query("delete from audit_checkpoints where seq > 90");
    });
    const found = (await verify(t)).anchor_problems;
    expect(found[0]?.problem).toMatch(/^truncated: .* ends at seq 90$/);
    expect((await post(t, found)).body).toMatchObject({ valid: true });
    // Also when the chain is longer again than the line that it does not have.
    await t.audit.appendNow(entries(150));
    expect(await verify(t)).toMatchObject({ valid: true, problems: [] });
  });

  it("is not for the chain, for a gateway or for whoever can write to the database", async () => {
    const t = await fresh();
    await t.audit.appendNow(entries(100));
    await asAttacker(t, async (db) => {
      await db.query("update audit_events set payload = '{}' where seq = 2");
    });
    await writeFile(t.env.auditAnchorFile, "garbled\n");
    const { first_broken, anchor_problems: found } = await verify(t);
    expect(first_broken?.seq).toBe(2);
    const ids = found.map((it) => it.id);
    // The line, and the checkpoint that was there before it.
    expect(ids).toHaveLength(2);
    expect((await t.call("POST", "/audit/acknowledge", { ids })).status).toBe(
      403,
    );
    // Written by hand, without the audit key.
    await t.audit.appendNow([
      {
        event_type: "audit.acknowledged",
        actor: "user",
        payload: { ids, mac: "0".repeat(64) },
      },
    ]);
    expect((await verify(t)).anchor_problems).toEqual(found);
    expect((await post(t, found)).body).toMatchObject({ valid: false });
  });
});

describe("GET /audit/head", () => {
  it("shows what a phone that remembers an event needs to know", async () => {
    const t = await fresh();
    const head = async (seen?: number) =>
      (await t.user("GET", `/audit/head${seen ? `?seen=${seen}` : ""}`))
        .body as { head: { seq: number; hash: string }; seen: string | null };
    expect(await head()).toEqual({ head: null, seen: null });
    await t.audit.appendNow(entries(5));
    const { head: old } = await head();
    expect(old.seq).toBe(5);
    await t.audit.appendNow(entries(2));
    expect(await head(5)).toMatchObject({ head: { seq: 7 }, seen: old.hash });
    await asAttacker(t, async (db) => {
      await db.query("delete from audit_events where seq > 3");
    });
    expect(await head(5)).toMatchObject({ head: { seq: 3 }, seen: null });
  });
});

describe("rate-limited proposals: one summary per gateway per minute", () => {
  type Rated = {
    event_type: string;
    payload: {
      gateway_id?: string;
      gateway_ids?: number;
      count: number;
      first_at: string;
      last_at: string;
    };
  };
  const rated = async (t: TestApi) =>
    (await events(t)).filter((e) =>
      e.event_type.startsWith("proposal.rate_limited"),
    ) as unknown as Rated[];
  const flood = async (t: TestApi, gateway: () => string, n: number) => {
    const statuses: number[] = [];
    for (let i = 0; i < n; i += 1)
      statuses.push(
        (
          await t.call(
            "POST",
            "/actions",
            proposal({
              gateway_id: gateway(),
              params: { to: `f${i}@x.com`, subject: "s", body: "b" },
            }),
          )
        ).status,
      );
    return statuses;
  };

  it("records refusals as one summary with a count and first/last time, not one event each", async () => {
    const t = await fresh();
    const forger = "01JZZZZZZZZZZZZZZZZZZZZZZZ";
    const statuses = await flood(t, () => forger, 30);
    expect(statuses.filter((s) => s === 429)).toHaveLength(10);
    // Nothing yet: the minute is still open. Refused proposals leave no action events at all.
    expect(await rated(t)).toEqual([]);
    expect(
      (await events(t)).filter((e) => e.event_type === "action.proposed"),
    ).toHaveLength(20);
    t.clock.advance(60_000);
    await t.service.sweep();
    const [summary, ...more] = await rated(t);
    expect(more).toEqual([]);
    expect(summary).toMatchObject({
      event_type: "proposal.rate_limited",
      payload: { gateway_id: forger, count: 10 },
    });
    expect(Date.parse(summary?.payload.first_at ?? "")).toBeLessThanOrEqual(
      Date.parse(summary?.payload.last_at ?? ""),
    );
    // Swept once, recorded once.
    await t.service.sweep();
    expect(await rated(t)).toHaveLength(1);
  });

  it("a flood of fresh ids is at most 20 summaries plus one for the rest", async () => {
    const t = await fresh();
    let n = 0;
    const statuses = await flood(
      t,
      () => `01JY${String(n++).padStart(22, "0")}`,
      100,
    );
    expect(statuses.filter((s) => s === 429)).toHaveLength(40); // 60 a minute for all unconfirmed
    t.clock.advance(60_000);
    await t.service.sweep();
    const summaries = await rated(t);
    expect(
      summaries.filter((e) => e.event_type === "proposal.rate_limited"),
    ).toHaveLength(RefusalTally.TOP_IDS);
    expect(
      summaries.filter((e) => e.event_type === "proposal.rate_limited.others"),
    ).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          gateway_ids: 20,
          count: 20,
        }) as unknown,
      }),
    ]);
    expect((await verify(t)).valid).toBe(true);
  });
});
