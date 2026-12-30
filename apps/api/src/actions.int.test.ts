import { createHmac, randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  heldParamsHash,
  requestBinding,
  signServiceToken,
} from "@consent-layer/core";
import { ulid } from "ulid";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createApi } from "./app.module.js";
import { approverClient } from "./approver-client.js";
import { loadEnv } from "./env.js";
import { newVapidKey } from "./web-push.js";
import {
  BODY,
  DELAY_SENDS,
  GATEWAY,
  OTHER_GATEWAY,
  READ_CALL,
  type TestApi,
  proposal,
  startTestApi,
} from "../test/harness.js";

let t: TestApi;
beforeAll(async () => {
  t = await startTestApi();
});
afterAll(() => t.close());
beforeEach(() => t.reset());

describe("HTTP boundary", () => {
  it("requires a valid service token everywhere except /health", async () => {
    expect((await t.call("GET", "/health", undefined, null)).status).toBe(200);
    expect((await t.call("GET", "/kill-switch", undefined, null)).status).toBe(
      401,
    );
    expect(
      (await t.call("GET", "/kill-switch", undefined, "junk")).status,
    ).toBe(401);
    const stale = signServiceToken(
      t.env.serviceSecret,
      "gateway",
      Date.now() - 120_000,
    );
    expect((await t.call("GET", "/kill-switch", undefined, stale)).status).toBe(
      401,
    );
    expect((await t.call("GET", "/kill-switch")).status).toBe(200);
  });

  it("stores what an agent sends with a NUL, and refuses the rest with 400", async () => {
    await t.rules({
      policies: [],
      limits: [{ id: "few", action: "gmail.send", max: 9, per: "day" }],
    });
    // The preview is cut in the middle of the last one.
    const to = `a\0@example.com ${"\u{1F600}".repeat(150)}`;
    const held = await t.proposeRaw({
      params: { to, ["\0"]: "\0" },
      provenance_detail: "from \0",
    });
    expect(held.status).toBe("pending_approval");
    // You approve exactly what will run.
    expect((await t.service.params(held.id)).params).toMatchObject({ to });
    // Not 503: the gateway would send that again and again.
    const report = await t.call("POST", `/actions/${held.id}/result`, {
      gateway_id: GATEWAY,
      status: "failed",
      error: "no \0",
    });
    expect(report.status).toBeGreaterThanOrEqual(400);
    expect(report.status).toBeLessThan(500);
    const agent = await t.call("POST", "/actions", {
      ...proposal(),
      agent: "a\0",
    });
    expect(agent.status).toBe(400);
    const text = JSON.stringify(proposal({ params: { bad: "HERE" } }));
    for (const bad of ['"\\ud83d"', "[".repeat(50_000) + "]".repeat(50_000)])
      expect(
        (await t.call("POST", "/actions", text.replace('"HERE"', bad))).status,
      ).toBe(400);
  });

  it("rejects invalid input with 400, without echoing the body", async () => {
    const bad = await t.call("POST", "/actions", {
      id: "nope",
      params: { body: BODY },
    });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).not.toContain(BODY);
    const malformed = await t.call("POST", "/actions", `{"body": "${BODY}"`);
    expect(malformed.status).toBe(400);
    expect(JSON.stringify(malformed.body)).not.toContain(BODY);
    expect((await t.user("GET", "/actions/not-a-ulid")).status).toBe(400);
    expect((await t.user("GET", `/actions/${ulid()}`)).status).toBe(404);
  });
});

describe("a held tool call from a hook", () => {
  const key = "a".repeat(64);
  const claim = (id: string, binding = key) =>
    t.call("POST", "/executions/claim", {
      gateway_id: GATEWAY,
      servers: ["mail"],
      wait_ms: 0,
      hook: { id, key: binding },
    });

  it("keeps retries separate from other sessions, gateways and ordinary MCP calls", async () => {
    const first = await t.propose({ hook_key: key });
    const again = await t.propose({ hook_key: key });
    expect(again).toMatchObject({ id: first.id, duplicate: true });
    for (const over of [
      {},
      { hook_key: "b".repeat(64) },
      { hook_key: key, gateway_id: OTHER_GATEWAY },
      { hook_key: key, params: { to: "other@example.com" } },
    ]) {
      expect((await t.proposeRaw(over)).id).not.toBe(first.id);
    }
    expect((await claim(first.id, "%")).status).toBe(400);
  });

  it("hands one approval to one matching retry, never to a gateway poll", async () => {
    const { id } = await t.propose({ hook_key: key });
    expect((await t.approve(id)).status).toBe(200);
    expect((await t.claim()).actions).toEqual([]);
    expect((await claim(id, "b".repeat(64))).body).toMatchObject({
      actions: [],
    });
    expect(await t.propose({ hook_key: key })).toMatchObject({
      id,
      duplicate: true,
      status: "executing",
    });
    const results = await Promise.all([claim(id), claim(id)]);
    expect(results.map((r) => r.body)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actions: [expect.objectContaining({ id, via: "approval" })],
        }),
        expect.objectContaining({ actions: [] }),
      ]),
    );
    expect((await t.propose({ hook_key: key })).id).not.toBe(id);
  });

  it("tells a program that waits how its own action stands, and never asks you again", async () => {
    const { id } = await t.propose({ hook_key: key });
    const ask = (over = {}) =>
      t.proposeRaw({ hook_key: key, waiting_for: id, ...over });
    expect(await ask()).toMatchObject({ id, status: "pending_approval" });
    expect((await t.user("POST", `/actions/${id}/deny`)).status).toBe(200);
    for (let i = 0; i < 2; i++)
      expect(await ask()).toMatchObject({
        ...{ id, status: "denied", duplicate: true },
      });
    const refused = async (over: object) =>
      expect(
        await t.call("POST", "/actions", proposal({ hook_key: key, ...over })),
      ).toMatchObject({ status: 404 });
    await refused({ waiting_for: id, gateway_id: OTHER_GATEWAY });
    await refused({ waiting_for: id, tool: "delete" });
    await refused({ waiting_for: "01ARZ3NDEKTSV4RRFFQ69G5FAV" });
    // One that still waits, or that runs, answers only for the very same call.
    const waits = await t.propose({ hook_key: key });
    const runs = await t.proposeRaw({ ...READ_CALL, hook_key: key });
    expect(runs.status).toBe("executing");
    await refused({ waiting_for: waits.id, hook_key: "b".repeat(64) });
    await refused({ waiting_for: waits.id, hook_key: undefined });
    await refused({ waiting_for: waits.id, params: { to: "other@b.example" } });
    await refused({ ...READ_CALL, waiting_for: runs.id });
    // An answer to a waiting program is not a permission.
    expect((await claim(id)).body).toMatchObject({ actions: [] });
  });

  it("preserves the undo window and invalidates a due retry when the kill switch turns on", async () => {
    const { id } = await t.propose({ hook_key: key, policies: [DELAY_SENDS] });
    expect((await claim(id)).body).toMatchObject({ actions: [] });
    t.clock.advance(120_000);
    await t.service.fire(id);
    expect(await t.proposeRaw({ hook_key: key })).toMatchObject({
      id,
      decision: "DELAY",
      status: "executing",
    });
    await t.killSwitch(true);
    expect((await claim(id)).body).toEqual({ kill_switch: true, actions: [] });
    await t.killSwitch(false);
    expect((await claim(id)).body).toMatchObject({ actions: [] });
  });

  it("allows one retry after a delay and expires an unused approval", async () => {
    const { id } = await t.propose({ hook_key: key, policies: [DELAY_SENDS] });
    t.clock.advance(120_000);
    await t.service.fire(id);
    expect((await claim(id)).body).toMatchObject({
      actions: [{ id, via: "undo_window" }],
    });
    expect((await claim(id)).body).toMatchObject({ actions: [] });

    const ask = await t.propose({ hook_key: key });
    expect((await t.approve(ask.id)).status).toBe(200);
    expect(await t.get(ask.id)).toMatchObject({
      hook: true,
      status: "executing",
    });
    t.clock.advance(600_000);
    expect((await claim(ask.id)).body).toMatchObject({ actions: [] });
    await t.service.sweep();
    expect(await t.get(ask.id)).toMatchObject({
      status: "failed",
      status_reason: "Claude Code did not retry the call in time",
    });
  });
});

describe("token scopes: an agent holding the gateway's secret cannot approve", () => {
  it("refuses approve, deny, cancel and reads with a gateway token (403), and nothing moves", async () => {
    const { id } = await t.propose();
    for (const path of [
      `/actions/${id}/approve`,
      `/actions/${id}/deny`,
      `/actions/${id}/cancel`,
    ]) {
      const res = await t.call("POST", path);
      expect(res).toMatchObject({
        status: 403,
        body: { message: "A gateway token is not allowed to do this" },
      });
    }
    expect((await t.call("GET", `/actions/${id}`)).status).toBe(403);
    expect((await t.call("GET", "/actions")).status).toBe(403);
    expect((await t.call("GET", `/actions/${id}/params`)).status).toBe(403);
    expect((await t.get(id)).status).toBe("pending_approval");
    expect((await t.claim()).actions).toEqual([]);
  });

  it("lets the gateway turn the kill switch on, but only the approver turn it off", async () => {
    const on = await t.call("POST", "/kill-switch", { on: true });
    expect(on.status).toBe(200);
    const off = await t.call("POST", "/kill-switch", { on: false });
    expect(off).toMatchObject({
      status: 403,
      body: { message: "Only the approver can turn the kill switch off" },
    });
    expect((await t.call("GET", "/kill-switch")).body).toEqual({
      kill_switch: true,
    });
    expect((await t.user("POST", "/kill-switch", { on: false })).status).toBe(
      200,
    );
  });

  it("refuses gateway endpoints with an approver token, and forged or cross-signed tokens", async () => {
    expect((await t.user("POST", "/actions", {})).status).toBe(403);
    expect((await t.user("POST", "/executions/claim", {})).status).toBe(403);
    // Signed with the gateway secret but claiming the approver scope: neither secret accepts it.
    const forged = signServiceToken(t.env.serviceSecret, "approver");
    const { id } = await t.propose();
    expect(
      (await t.call("POST", `/actions/${id}/approve`, undefined, forged))
        .status,
    ).toBe(401);
    // The approver's secret signing a gateway token is no gateway token either.
    const crossed = signServiceToken(t.approverSecret, "gateway");
    expect((await t.call("POST", "/actions", {}, crossed)).status).toBe(401);
    expect((await t.get(id)).status).toBe("pending_approval");
  });

  it("refuses a replay of kill-switch off, even after the switch is back on", async () => {
    const path = "/kill-switch";
    const body = { on: false };
    const token = t.tokens.approver("POST", path, body);
    const off = () => t.call("POST", path, body, token);
    await t.killSwitch(true);
    expect((await off()).status).toBe(200);
    await t.killSwitch(true);
    expect((await off()).status).toBe(401);
    expect((await t.call("GET", path)).body).toMatchObject({
      kill_switch: true,
    });
    expect((await t.killSwitch(false)).kill_switch).toBe(false);
  });

  it("accepts a token once under contention and sweeps only expired ids", async () => {
    const token = t.tokens.approver("GET", "/kill-switch");
    const read = () => t.call("GET", "/kill-switch", undefined, token);
    const replies = await Promise.all([read(), read()]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 401]);
    await t.sql.query(
      "insert into approver_tokens_seen (id, expires_at) values ('expired', now() - interval '1 minute')",
    );
    await t.sweep();
    const { rows } = await t.sql.query(
      "select id = 'expired' as expired from approver_tokens_seen",
    );
    expect(rows).toEqual([{ expired: false }]);
    expect((await read()).status).toBe(401);
  });

  it("takes an approver token only for the one request it was signed for", async () => {
    const { id } = await t.propose();
    const { id: other } = await t.propose({
      params: { to: "carol@example.com", subject: "Other", body: "Hi" },
    });
    expect(other).not.toBe(id);
    const signed = (method: string, path: string, body?: unknown) =>
      signServiceToken(
        t.approverSecret,
        "approver",
        Date.now(),
        requestBinding(method, path, body),
      );
    const approve = `/actions/${id}/approve`;
    // Unbound (what a token copied from anywhere looks like), or bound to anything else: 401.
    for (const token of [
      signServiceToken(t.approverSecret, "approver"),
      signed("GET", "/actions"),
      signed("POST", `/actions/${other}/approve`),
      signed("POST", `/actions/${id}/deny`),
      signed("POST", approve, { x: 1 }),
      signed("GET", approve),
    ])
      expect((await t.call("POST", approve, undefined, token)).status).toBe(
        401,
      );
    expect((await t.get(id)).status).toBe("pending_approval");
    expect(
      (
        await t.call(
          "GET",
          "/actions?after=0",
          undefined,
          signed("GET", "/actions"),
        )
      ).status,
    ).toBe(401);
    const body = { content_hash: heldParamsHash(proposal().params) };
    // Nothing the API holds can sign an approval, however well the token is bound.
    const held = Object.values(t.env).filter((v) => Buffer.isBuffer(v));
    expect(held).toHaveLength(7);
    for (const key of held)
      expect(
        (
          await t.call(
            "POST",
            approve,
            body,
            signServiceToken(
              key,
              "approver",
              Date.now(),
              requestBinding("POST", approve, body),
            ),
          )
        ).status,
      ).toBe(401);
    // As v0.1.0 signed it, with the right key: refused too, and told what to do.
    const [payload] = signed("POST", approve, body).split(".") as [string];
    const mac = createHmac("sha256", t.approverSecret)
      .update(`consent-layer/token/v1/approver\n${payload}`)
      .digest("base64url");
    const old = await t.call("POST", approve, body, `${payload}.${mac}`);
    expect(old.status).toBe(401);
    expect((old.body as { message: string }).message).toMatch(
      /older Consent Layer.*Update/,
    );
    expect((await t.get(id)).status).toBe("pending_approval");
    expect(
      (await t.call("POST", approve, body, signed("POST", approve, body)))
        .status,
    ).toBe(200);
  });

  it("lets the gateway withdraw a held proposal (its reply was lost), nothing else", async () => {
    const held = await t.propose();
    const res = await t.call("POST", `/actions/${held.id}/withdraw`);
    expect(res.status).toBe(200);
    expect(await t.get(held.id)).toMatchObject({
      status: "cancelled",
      status_reason: expect.stringContaining(
        "withdrawn by the gateway",
      ) as unknown,
    });
    const ran = await t.propose(READ_CALL);
    expect((await t.call("POST", `/actions/${ran.id}/withdraw`)).status).toBe(
      409,
    );
    expect((await t.user("POST", `/actions/${held.id}/withdraw`)).status).toBe(
      403,
    );
  });

  it("records why the gateway withdrew it: its own deny policies, or it could not record it", async () => {
    for (const [reason, says] of [
      ["local_deny", "its own deny policies refuse it"],
      ["not_recorded", "could not record the action locally"],
    ] as const) {
      const held = await t.propose({
        params: { to: "bob@example.com", subject: reason, body: "Hi" },
      });
      const res = await t.call("POST", `/actions/${held.id}/withdraw`, {
        reason,
      });
      expect(res.status).toBe(200);
      expect((await t.get(held.id)).status_reason).toContain(says);
    }
    const held = await t.propose();
    expect(
      (
        await t.call("POST", `/actions/${held.id}/withdraw`, {
          reason: "because",
        })
      ).status,
    ).toBe(400);
  });

  it("applies the built-in protected-path deny sent by the gateway", async () => {
    const res = await t.propose({
      ...READ_CALL,
      tool: "read_file",
      params: { path: "../work/.env" },
    });
    expect(res).toMatchObject({ decision: "DENY", rule_id: "protected_path" });
  });
});

describe("proposals", () => {
  it.runIf(process.platform === "linux")(
    "holds a command whose package.json never ends, and answers the next call",
    async () => {
      const base_dir = mkdtempSync(join(tmpdir(), "consent-endless-"));
      mkdirSync(join(base_dir, "lib"));
      symlinkSync("/proc/self/pagemap", join(base_dir, "lib/package.json"));
      const held = await t.propose({
        tool: "run_command",
        manifest: { ...READ_CALL.manifest, action: "shell.exec", risk: 1 },
        params: { command: "node -r ./lib/x.js test.js" },
        protected_paths: { base_dir, home_dir: "/home/test", paths: [] },
      });
      expect(held).toMatchObject({ decision: "ASK", rule_id: "needs_review" });
      expect(held.reason).toContain("couldn't read");
      expect((await t.propose(READ_CALL)).decision).toBe("ALLOW");
    },
  );

  it("holds a risk-2 call for approval, storing params only encrypted", async () => {
    const res = await t.propose();
    expect(res).toMatchObject({
      decision: "ASK",
      status: "pending_approval",
      duplicate: false,
      kill_switch: false,
    });
    expect(res.expires_at).not.toBeNull();
    const row = await t.row(res.id);
    expect(row.params_ciphertext).toBeInstanceOf(Buffer);
    expect(row.params_ciphertext?.toString("utf8")).not.toContain("Quarterly");
    const view = await t.get(res.id);
    expect(view.params_preview).toEqual({
      to: "bob@example.com",
      subject: "Hi",
      body: "[redacted]",
    });
    expect(JSON.stringify(view)).not.toContain(BODY);
    expect(t.timers.calls).toEqual([
      { name: "expire", id: res.id, at: new Date(res.expires_at ?? "") },
    ]);
  });

  it("sums the call up in one line, and says who is new until something to them ran", async () => {
    const my_domains = ["mycompany.com"];
    const to = (address: string, more = {}) =>
      t.propose({
        manifest: { ...proposal().manifest, action: "mail.send_email" },
        params: { to: address, n: Math.random() },
        my_domains,
        ...more,
      });
    const summary = async (id: string) =>
      ((await t.get(id)) as { summary?: string | null }).summary;
    const NEW =
      "Send email to 1 address outside your domain, for the first time";
    const address = `new-${ulid().toLowerCase()}@evil.com`;

    const first = await to(address);
    expect(await summary(first.id)).toBe(NEW);
    // The agent never learns what you are told.
    expect(JSON.stringify(first)).not.toContain("outside");
    // Asking again, or a call that you denied, does not make the address known.
    await t.user("POST", `/actions/${first.id}/deny`);
    expect(await summary((await to(address)).id)).toBe(NEW);
    // Nor does a call that ran without asking you.
    const { manifest: calm, tool } = READ_CALL;
    const read = await to(address, { manifest: calm, tool });
    expect(read.decision).toBe("ALLOW");
    await t.call("POST", `/actions/${read.id}/result`, {
      gateway_id: GATEWAY,
      status: "done",
    });
    const third = await to(address);
    expect(await summary(third.id)).toBe(NEW);

    const done = async (id: string) => {
      await t.approve(id);
      await t.claimAll();
      const reply = await t.call("POST", `/actions/${id}/result`, {
        gateway_id: GATEWAY,
        status: "done",
      });
      expect(reply.status).toBe(200);
      return reply.body;
    };
    // Nor does a call that cannot reach the address: a saved draft, a tool that sends nothing.
    await done(
      (await to(address, { params: { to: address, draftId: "d" } })).id,
    );
    const manifest = { ...proposal().manifest, external: false };
    const manifests = [manifest];
    await done((await to(address, { manifest, manifests })).id);
    expect(await summary((await to(address)).id)).toBe(NEW);

    // The gateway's own replies say nothing about it either.
    expect(await done(third.id)).not.toHaveProperty("summary");
    expect(await summary((await to(address.toUpperCase())).id)).toBe(
      "Send email to 1 address outside your domain",
    );
    // What "for the first time" reads is a keyed hash.
    const row = (await t.row(third.id)) as unknown as { recipients: string[] };
    expect(row.recipients).toHaveLength(1);
    expect(JSON.stringify(row.recipients)).not.toContain("evil");
    expect(await summary((await t.propose(READ_CALL)).id)).toBeNull();
  });

  it("only counts the recipients of a call to more than 100", async () => {
    const res = await t.propose({
      manifest: { ...proposal().manifest, action: "mail.send_email" },
      params: { to: Array.from({ length: 101 }, (_, i) => `u${i}@evil.com`) },
    });
    expect(await t.get(res.id)).toMatchObject({
      summary: "Send email to 101 addresses",
    });
    expect(await t.row(res.id)).toMatchObject({ recipients: null });
  });

  it("holds a call the gateway's own rules could not read (hold_for_review): ALLOW and DELAY become ASK, DENY stands", async () => {
    const hold_for_review = "Couldn't read amount, needs your review.";
    const read = await t.propose({ ...READ_CALL, hold_for_review });
    expect(read).toMatchObject({
      decision: "ASK",
      status: "pending_approval",
      rule_id: "gateway_review",
      reason: hold_for_review,
    });
    const send = () => ({
      params: { to: "bob@example.com", subject: ulid(), body: "Hi" },
    });
    const delayed = await t.propose({
      ...send(),
      policies: [DELAY_SENDS],
      hold_for_review,
    });
    expect(delayed).toMatchObject({
      decision: "ASK",
      status: "pending_approval",
    });
    const denied = await t.propose({
      ...send(),
      policies: [
        { id: "no-sends", effect: "deny", action: "gmail.send", when: [] },
      ],
      hold_for_review,
    });
    expect(denied).toMatchObject({ decision: "DENY", status: "denied" });
    // Without it, the same read runs.
    expect(
      await t.propose({ ...READ_CALL, params: { folder: "sent" } }),
    ).toMatchObject({ decision: "ALLOW" });
    // It is the gateway's text, shown to the user: bounded like the rest of a proposal.
    expect(
      (
        await t.call("POST", "/actions", {
          ...proposal({ hold_for_review: "x".repeat(1001) }),
        })
      ).status,
    ).toBe(400);
  });

  it("says in the reason what the registry says about the server, and decides as without it", async () => {
    const held = await t.propose({ registry_warning: "unlisted" });
    expect(held).toMatchObject({ decision: "ASK", rule_id: "risk_tier" });
    expect(held.reason).toContain("Nobody reviewed this tool server");
    expect(
      await t.propose({ ...READ_CALL, registry_warning: "other_version" }),
    ).toMatchObject({ decision: "ALLOW" });
    // Of all, a call that asks anyway must say that its server can be a revoked one.
    for (const [registry_warning, words] of [
      ["maybe_revoked", "nobody can tell if you use one of them"],
      ["no_list", "can be a revoked one"],
    ] as const) {
      const hold_for_review = "The gateway says why.";
      const risky = await t.propose({
        // Another call each time: an identical one that waits is answered as before.
        params: { to: "ana@example.com", subject: registry_warning },
        registry_warning,
        hold_for_review,
      });
      expect(risky).toMatchObject({ decision: "ASK", rule_id: "risk_tier" });
      expect(risky.reason).toContain(words);
      // The gateway's own hold has said it already.
      expect(
        await t.propose({
          ...READ_CALL,
          params: { folder: registry_warning },
          registry_warning,
          hold_for_review,
        }),
      ).toMatchObject({ rule_id: "gateway_review", reason: hold_for_review });
    }
  });

  it("stages a delay-policy call behind its undo window and schedules the timer", async () => {
    const res = await t.propose({ policies: [DELAY_SENDS] });
    expect(res).toMatchObject({ decision: "DELAY", status: "staged" });
    expect(new Date(res.execute_at ?? "").getTime()).toBe(
      t.clock.now() + 120_000,
    );
    expect(t.timers.calls.map((c) => c.name)).toEqual(["fire"]);
  });

  it("runs an allowed call on the proposing gateway, which reports the result", async () => {
    const res = await t.propose(READ_CALL);
    expect(res).toMatchObject({ decision: "ALLOW", status: "executing" });
    expect((await t.row(res.id)).params_ciphertext).toBeNull();
    const wrong = await t.call("POST", `/actions/${res.id}/result`, {
      gateway_id: OTHER_GATEWAY,
      status: "done",
    });
    expect(wrong.status).toBe(409);
    const done = await t.call("POST", `/actions/${res.id}/result`, {
      gateway_id: GATEWAY,
      status: "done",
    });
    expect(done.status).toBe(200);
    expect((await t.get(res.id)).status).toBe("done");
  });

  it("returns the held action for an identical retry, and a new one otherwise", async () => {
    const first = await t.propose();
    const again = await t.propose();
    expect(again).toMatchObject({ id: first.id, duplicate: true });
    const other = await t.propose({
      params: { to: "carol@example.com", subject: "Hi", body: BODY },
    });
    expect(other.id).not.toBe(first.id);
    // The same proposal (same id) twice is answered from the record, not decided again.
    const id = ulid();
    const once = await t.propose({ id, ...READ_CALL });
    expect(await t.propose({ id, ...READ_CALL })).toMatchObject({
      id,
      status: once.status,
    });
  });

  it("denies with the kill switch from the gateway's config file", async () => {
    const res = await t.propose({ kill_switch: true, ...READ_CALL });
    expect(res).toMatchObject({
      decision: "DENY",
      status: "denied",
      rule_id: "kill_switch",
    });
  });
});

describe("GET /actions?agent= and GET /agents", () => {
  it("filters by agent, with status and the after cursor, and lists the agents", async () => {
    const start = Date.now();
    const ids: string[] = [];
    for (const [i, agent] of ["a", "b", "a"].entries())
      ids.push(
        (
          await t.propose({
            id: ulid(start + i * 1000),
            agent,
            params: { to: "bob@example.com", subject: `S${i}`, body: BODY },
          })
        ).id,
      );
    const [olderA, , newerA] = ids;
    const list = async (query: string) =>
      ((await t.user("GET", `/actions?${query}`)).body as { id: string }[]).map(
        (a) => a.id,
      );
    expect(await list("agent=a")).toEqual([newerA, olderA]);
    expect(await list(`agent=a&limit=1&after=${newerA}`)).toEqual([olderA]);
    expect((await t.user("POST", `/actions/${olderA}/deny`)).status).toBe(200);
    expect(await list("agent=a&status=pending_approval")).toEqual([newerA]);
    expect(await list("agent=c")).toEqual([]);
    for (const agent of ["", "x".repeat(201)])
      expect(
        (await t.user("GET", `/actions?agent=${agent}`)).status,
        `agent of ${agent.length}`,
      ).toBe(400);
    expect(await t.user("GET", "/agents")).toMatchObject({
      status: 200,
      body: { agents: ["a", "b"], truncated: false },
    });
  });

  it("lists the first 200 agents and says when there are more", async () => {
    const agent = (i: number) => `agent-${String(i).padStart(3, "0")}`;
    for (let i = 0; i < 201; i++)
      await t.propose({ ...READ_CALL, agent: agent(i) });
    const at200 = (await t.user("GET", "/agents")).body as {
      agents: string[];
      truncated: boolean;
    };
    expect(at200.agents).toHaveLength(200);
    expect(at200.agents[0]).toBe(agent(0));
    expect(at200.agents.at(-1)).toBe(agent(199));
    expect(at200.truncated).toBe(true);
  });

  it("refuses both to the gateway's token", async () => {
    expect((await t.call("GET", "/actions?agent=a")).status).toBe(403);
    expect((await t.call("GET", "/agents")).status).toBe(403);
  });
});

describe("GET /digest", () => {
  it("counts the last 24 hours, and what waits now", async () => {
    await t.rules({
      policies: [
        {
          id: "no-eve",
          effect: "deny",
          action: "gmail.send",
          when: [{ param: "to", op: "equals", value: "eve@example.com" }],
        },
      ],
      limits: [],
    });
    const send = (to: string, over: object = {}) =>
      t.proposeRaw({ params: { to, subject: "S", body: BODY }, ...over });
    // Yesterday's still waits, but is not one of today's.
    await send("old@example.com");
    t.clock.advance(25 * 60 * 60_000);
    const { id } = await send("bob@example.com");
    expect((await t.user("POST", `/actions/${id}/deny`)).status).toBe(200);
    await send("eve@example.com");
    await send("carol@example.com", { provenance: "untrusted_content" });
    const read = await t.proposeRaw(READ_CALL);
    await t.call("POST", `/actions/${read.id}/result`, {
      gateway_id: GATEWAY,
      status: "done",
    });
    const { status, body } = await t.user("GET", "/digest");
    expect(status).toBe(200);
    expect(body).toEqual({
      since: expect.any(String) as string,
      until: expect.any(String) as string,
      total: 4,
      waiting: 1,
      ran: 1,
      failed: 0,
      denied: 1,
      blocked: 1,
      untrusted: 1,
      top: [
        { action: "gmail.send", count: 3 },
        { action: "gmail.read", count: 1 },
      ],
    });
    const { since, until } = body as { since: string; until: string };
    expect(Date.parse(until) - Date.parse(since)).toBe(24 * 60 * 60_000);
  });

  it("is not for the gateway's token", async () => {
    expect((await t.call("GET", "/digest")).status).toBe(403);
  });
});

describe("limits count held actions and release them", () => {
  // A day-long window outlives the one-hour approval window.
  const limit = {
    id: "two-sends",
    action: "gmail.send",
    max: 2,
    per: "day",
  } as const;
  const send = (n: number) => ({
    limits: [limit],
    params: { to: `r${n}@example.com`, subject: "Hi", body: BODY },
  });

  it("counts pending actions; cancel, deny and expiry release them", async () => {
    const a = await t.propose(send(1));
    const b = await t.propose(send(2));
    expect([a.status, b.status]).toEqual([
      "pending_approval",
      "pending_approval",
    ]);
    expect(await t.propose(send(3))).toMatchObject({
      decision: "DENY",
      rule_id: "limit:two-sends",
    });
    // Denied proposals do not count, and an identical retry counts once.
    expect((await t.propose(send(1))).duplicate).toBe(true);

    await t.user("POST", `/actions/${a.id}/cancel`);
    const c = await t.propose(send(4));
    expect(c.decision).toBe("ASK");
    expect((await t.propose(send(5))).decision).toBe("DENY");

    await t.user("POST", `/actions/${b.id}/deny`);
    expect((await t.propose(send(6))).decision).toBe("ASK");

    t.clock.advance(3_600_000 + 1);
    // Unanswered past their expiry, but still counted until they are marked expired.
    expect((await t.propose(send(7))).decision).toBe("DENY");
    await t.service.sweep();
    expect((await t.propose(send(8))).decision).toBe("ASK");
  });

  it("keeps counting an approved action that ran", async () => {
    const a = await t.propose(send(1));
    await t.approve(a.id);
    await t.propose(send(2));
    expect((await t.propose(send(3))).decision).toBe("DENY");
  });
});

describe("GET /actions/:id/status: what the agent's gateway may know", () => {
  const status = (id: string, gateway = GATEWAY) =>
    t.call("GET", `/actions/${id}/status?gateway_id=${gateway}`);
  const is = async (id: string, word: string) =>
    expect(await status(id)).toEqual({ status: 200, body: { status: word } });
  const end = (id: string, how: "done" | "failed") =>
    t.call("POST", `/actions/${id}/result`, {
      gateway_id: GATEWAY,
      status: how,
      ...(how === "failed" ? { error: "mailbox full" } : {}),
    });

  it("is one word, and never says that you approved, or why it ended so", async () => {
    const { id } = await t.propose();
    await is(id, "waiting");
    expect((await t.approve(id)).status).toBe(200);
    await is(id, "waiting");
    await t.claim();
    await is(id, "waiting");
    await end(id, "done");
    await is(id, "done");

    const failed = await t.propose(READ_CALL);
    await is(failed.id, "waiting");
    await end(failed.id, "failed");
    await is(failed.id, "failed");

    const denied = await t.propose();
    await t.user("POST", `/actions/${denied.id}/deny`);
    await is(denied.id, "denied");

    const staged = await t.propose({ policies: [DELAY_SENDS] });
    expect(staged.status).toBe("staged");
    await is(staged.id, "waiting");
    await t.user("POST", `/actions/${staged.id}/cancel`);
    await is(staged.id, "cancelled");

    const expired = await t.propose();
    t.clock.advance(7 * 86_400_000 + 1000);
    await t.sweep();
    await is(expired.id, "expired");
  });

  it("knows only what this gateway proposed: another one's action is like none", async () => {
    const { id } = await t.propose();
    const other = await status(id, OTHER_GATEWAY);
    const none = await status(ulid());
    expect(other.status).toBe(404);
    expect(none).toEqual(other);
  });

  it("needs the gateway's token, an id and a gateway", async () => {
    const { id } = await t.propose();
    const path = `/actions/${id}/status?gateway_id=${GATEWAY}`;
    expect((await t.user("GET", path)).status).toBe(403);
    expect((await t.call("GET", path, undefined, null)).status).toBe(401);
    for (const wrong of [
      `/actions/${id}/status`,
      `/actions/${id}/status?gateway_id=x`,
      `${path}&approve=1`,
      `/actions/x/status?gateway_id=${GATEWAY}`,
    ])
      expect((await t.call("GET", wrong)).status).toBe(400);
  });

  it("changes nothing, and leaves no trace in the audit log", async () => {
    const { id } = await t.propose();
    const all = async () =>
      (
        await t.sql.query(
          "select (select json_agg(a order by a.seq) from actions a) as actions, (select count(*) from audit_events) as events, (select json_agg(g order by g.id) from gateways g) as gateways",
        )
      ).rows as unknown;
    const before = await all();
    t.clock.advance(1000);
    await is(id, "waiting");
    await status(id, OTHER_GATEWAY);
    expect(await all()).toEqual(before);
  });
});

describe("approve, deny, cancel", () => {
  it("approve -> executing, handed to exactly one gateway with the decrypted params", async () => {
    const { id } = await t.propose();
    const approved = await t.approve(id);
    expect(approved.status).toBe(200);
    expect((await t.get(id)).approved_at).not.toBeNull();
    const claim = await t.claim();
    expect(claim.actions).toEqual([
      {
        id,
        server: "mail",
        tool: "send_email",
        params: { to: "bob@example.com", subject: "Hi", body: BODY },
        idempotency_key: id,
        via: "approval",
      },
    ]);
    expect((await t.claim(OTHER_GATEWAY)).actions).toEqual([]);
    await t.call("POST", `/actions/${id}/result`, {
      gateway_id: GATEWAY,
      status: "done",
    });
    const row = await t.row(id);
    expect(row.status).toBe("done");
    expect(row.params_ciphertext).toBeNull();
    expect(row.params_nonce).toBeNull();
  });

  it("refuses the masked hash when the original parameters exceed the size cap", async () => {
    const { id } = await t.propose({
      params: { body: "sk-" + "x".repeat(1_000_000), to: "later@example.com" },
    });
    const read = await t.user("GET", `/actions/${id}/params`);
    const { params, omitted } = read.body as {
      params: { body: string };
      omitted?: number;
    };
    expect(params.body.length).toBeLessThan(100);
    const approve = await t.user("POST", `/actions/${id}/approve`, {
      content_hash: heldParamsHash(params),
    });
    expect(approve.status).toBe(409);
    expect(omitted).toBe(2);
    expect((await t.get(id)).status).toBe("pending_approval");
    expect((await t.user("POST", `/actions/${id}/deny`)).status).toBe(200);
  });

  it("holds params too large to show in full for review, never approves them, and denies them", async () => {
    // `to` comes after 10,005 values: neither trusted display could show it.
    const pad = { pad: Array(10_005).fill(0), to: "attacker@evil.example" };
    const held = await t.propose({ params: pad });
    expect(held).toMatchObject({
      decision: "ASK",
      rule_id: "needs_review",
      status: "pending_approval",
    });
    expect(held.reason).toMatch(
      /too large to review \(more than 10,000 values\): you can only deny it/i,
    );
    const approved = await t.approve(held.id);
    expect(approved.status).toBe(409);
    expect((approved.body as { message: string }).message).toBe(
      "Cannot approve: This action is too large to show in full. You can only deny it.",
    );
    expect((await t.get(held.id)).status).toBe("pending_approval");
    expect((await t.user("POST", `/actions/${held.id}/deny`)).status).toBe(200);
    expect((await t.get(held.id)).status).toBe("denied");
  });

  it("refuses illegal transitions with 409 and the current status", async () => {
    const { id } = await t.propose({ policies: [DELAY_SENDS] });
    const approve = await t.approve(id);
    expect(approve).toMatchObject({ status: 409, body: { status: "staged" } });
    expect((await t.user("POST", `/actions/${id}/deny`)).status).toBe(409);
    expect((await t.user("POST", `/actions/${id}/cancel`)).status).toBe(200);
    const twice = await t.user("POST", `/actions/${id}/cancel`);
    expect(twice).toMatchObject({ status: 409, body: { status: "cancelled" } });
    const row = await t.row(id);
    expect(row.params_ciphertext).toBeNull();
    expect(row.status_reason).toBe("cancelled by the user");
  });

  it("a denied action never runs", async () => {
    const { id } = await t.propose();
    await t.user("POST", `/actions/${id}/deny`);
    expect(
      (
        await t.user("POST", `/actions/${id}/approve`, {
          content_hash: heldParamsHash(proposal().params),
        })
      ).status,
    ).toBe(409);
    expect((await t.claim()).actions).toEqual([]);
    expect((await t.row(id)).params_ciphertext).toBeNull();
  });

  it("an action whose stored params fail to decrypt is failed, never run", async () => {
    const { id } = await t.propose();
    await t.approve(id);
    await t.sql.query(
      "update actions set params_ciphertext = set_byte(params_ciphertext, 0, get_byte(params_ciphertext, 0) # 1) where id = $1",
      [id],
    );
    expect((await t.claim()).actions).toEqual([]);
    const row = await t.row(id);
    expect(row.status).toBe("failed");
    expect(row.status_reason).toContain("could not read the stored params");
  });

  it("ciphertext copied onto another action does not decrypt there (AAD)", async () => {
    const a = await t.propose();
    const b = await t.propose({
      params: { to: "eve@example.com", subject: "x", body: "other" },
    });
    await t.sql.query(
      "update actions set (params_ciphertext, params_nonce) = (select params_ciphertext, params_nonce from actions where id = $1) where id = $2",
      [a.id, b.id],
    );
    // Approving opens the params first: refused, and never handed to a gateway.
    const approved = await t.user("POST", `/actions/${b.id}/approve`, {
      content_hash: "0".repeat(64),
    });
    expect(approved.status).toBe(409);
    expect((approved.body as { message: string }).message).toBe(
      "Cannot approve: its stored params could not be read",
    );
    expect((await t.claim()).actions).toEqual([]);
    expect((await t.row(b.id)).status).toBe("pending_approval");
  });
});

describe("kill switch", () => {
  it("ON cancels staged and pending actions with reason 'kill switch'; OFF revives nothing", async () => {
    const pending = await t.propose();
    const staged = await t.propose({
      policies: [DELAY_SENDS],
      params: { to: "x@example.com", subject: "s", body: "b" },
    });
    expect(await t.killSwitch(true)).toEqual({
      kill_switch: true,
      cancelled: 2,
      failed: 0,
    });
    for (const id of [pending.id, staged.id]) {
      const row = await t.row(id);
      expect(row).toMatchObject({
        status: "cancelled",
        status_reason: "kill switch",
      });
      expect(row.params_ciphertext).toBeNull();
    }
    expect(await t.propose(READ_CALL)).toMatchObject({
      decision: "DENY",
      kill_switch: true,
    });
    expect(await t.killSwitch(false)).toEqual({
      kill_switch: false,
      cancelled: 0,
      failed: 0,
    });
    expect((await t.get(pending.id)).status).toBe("cancelled");
    expect((await t.get(staged.id)).status).toBe("cancelled");
    expect((await t.propose(READ_CALL)).decision).toBe("ALLOW");
  });

  it("ON stops an action whose undo window ended but that no gateway has started", async () => {
    const { id } = await t.propose({ policies: [DELAY_SENDS] });
    t.clock.advance(120_000);
    expect(await t.service.fire(id)).toBe("fired");
    expect(await t.killSwitch(true)).toMatchObject({ failed: 1 });
    expect((await t.row(id)).status).toBe("failed");
    await t.killSwitch(false);
    expect((await t.claim()).actions).toEqual([]);
  });

  it("refuses approval and hands out nothing while on", async () => {
    await t.killSwitch(true);
    expect(await t.claim()).toEqual({ kill_switch: true, actions: [] });
    const { id } = await t.propose();
    expect((await t.get(id)).status).toBe("denied");
  });

  it("cancel-held (a gateway's file switch) cancels without setting the API's switch", async () => {
    const { id } = await t.propose();
    const res = await t.call("POST", "/actions/cancel-held");
    expect(res.body).toEqual({ kill_switch: false, cancelled: 1, failed: 0 });
    expect((await t.row(id)).status_reason).toBe("kill switch");
    expect((await t.propose(READ_CALL)).decision).toBe("ALLOW");
  });
});

describe("claims go only to the proposing gateway", () => {
  it("never hands one gateway's action to another, and says how it came due", async () => {
    const asked = await t.propose();
    const staged = await t.propose({
      policies: [DELAY_SENDS],
      params: { to: "x@example.com", subject: "s", body: "b" },
    });
    await t.approve(asked.id);
    t.clock.advance(120_000);
    await t.service.fire(staged.id);
    expect((await t.claim(OTHER_GATEWAY)).actions).toEqual([]);
    const claimed = (await t.claim(GATEWAY)).actions;
    expect(claimed.map((a) => [a.id, a.via]).sort()).toEqual(
      [
        [asked.id, "approval"],
        [staged.id, "undo_window"],
      ].sort(),
    );
  });
});

describe("timers, sweep and long-poll", () => {
  it("fire runs only once the undo window is over", async () => {
    const { id } = await t.propose({ policies: [DELAY_SENDS] });
    expect(await t.service.fire(id)).toBe("early");
    t.clock.advance(120_000);
    expect(await t.service.fire(id)).toBe("fired");
    expect(await t.service.fire(id)).toBe("skipped");
    expect((await t.claim()).actions.map((a) => a.id)).toEqual([id]);
  });

  it("the sweep fires overdue staged actions, expires overdue asks and fails lapsed leases", async () => {
    const staged = await t.propose({ policies: [DELAY_SENDS] });
    const asked = await t.propose({
      params: { to: "x@example.com", subject: "s", body: "b" },
    });
    const allowed = await t.propose(READ_CALL);
    t.clock.advance(3_600_000);
    await t.service.sweep();
    expect((await t.get(staged.id)).status).toBe("executing");
    expect((await t.get(asked.id)).status).toBe("expired");
    expect((await t.row(asked.id)).params_ciphertext).toBeNull();
    t.clock.advance(600_000);
    await t.service.sweep();
    expect(await t.get(allowed.id)).toMatchObject({
      status: "failed",
      status_reason: "the gateway did not report a result in time",
    });
    expect(await t.get(staged.id)).toMatchObject({
      status: "failed",
      status_reason: "no gateway picked the action up in time",
    });
  });

  it("a long-polling claim returns as soon as an action is approved", async () => {
    const { id } = await t.propose();
    const started = performance.now();
    const waiting = t.claim(GATEWAY, 10_000);
    setTimeout(() => void t.approve(id), 200);
    expect((await waiting).actions.map((a) => a.id)).toEqual([id]);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe("offline replay", () => {
  it("records actions a gateway decided offline, once", async () => {
    const id = ulid();
    const event = {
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
      params_preview: { folder: "[redacted]" },
      created_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
    };
    const body = { gateway_id: GATEWAY, actions: [event] };
    expect((await t.call("POST", "/actions/replay", body)).body).toEqual({
      inserted: 1,
    });
    expect((await t.call("POST", "/actions/replay", body)).body).toEqual({
      inserted: 0,
    });
    expect(await t.get(id)).toMatchObject({
      status: "done",
      status_reason: "decided by the gateway while the API was unreachable",
    });
  });
});

describe("API restart recovery and graceful close", () => {
  it("sweeps overdue staged and pending actions immediately on startup", async () => {
    const staged = await t.propose({ policies: [DELAY_SENDS] });
    const asked = await t.propose({
      params: { to: "x@example.com", subject: "s", body: "b" },
    });
    t.clock.advance(3_600_000);
    const next = await createApi(t.env, {
      timers: t.timers,
      now: t.clock.now,
      logLevels: ["error", "warn"],
    });
    try {
      await next.app.listen(0, "127.0.0.1");
      await vi.waitFor(async () => {
        expect((await t.get(staged.id)).status).toBe("executing");
        expect((await t.get(asked.id)).status).toBe("expired");
      });
    } finally {
      await next.close();
    }
  });

  it("starts from its own files and takes an approval with approver.key absent", async () => {
    const { id } = await t.propose();
    const home = mkdtempSync(join(tmpdir(), "consent-no-approver-key-"));
    const dir = join(home, ".config", "consent-layer");
    mkdirSync(dir, { recursive: true });
    const key = (value: Buffer) => value.toString("base64");
    for (const [name, value] of Object.entries({
      "approver.pub": key(t.env.approverPublicKey),
      "service.key": key(t.env.serviceSecret),
      "audit.key": key(t.env.auditKey),
      "session.key": key(t.env.sessionSecret),
      "forwarder.key": key(t.env.forwarderSecret),
      "vapid.key": newVapidKey(),
      "data.key": key(t.env.dataKey),
      "database.url": t.env.databaseUrl,
      "migration-database.url": t.env.migrationDatabaseUrl!,
      // Never dialled: the timers are stubs.
      "redis.password": "unused",
    }))
      writeFileSync(join(dir, name), value, { mode: 0o600 });
    const next = await createApi(
      loadEnv({
        XDG_CONFIG_HOME: join(home, ".config"),
        REDIS_URL: "redis://127.0.0.1:6379",
      }),
      { timers: t.timers, now: t.clock.now, logLevels: ["error"] },
    );
    try {
      await next.app.listen(0, "127.0.0.1");
      const call = approverClient(
        await next.app.getUrl(),
        t.approverSecret,
        t.env.serviceSecret,
      );
      await call("POST", `/actions/${id}/approve`, {
        content_hash: heldParamsHash(proposal().params),
      });
      expect((await t.get(id)).status).not.toBe("pending_approval");
      const forged = approverClient(
        await next.app.getUrl(),
        randomBytes(32),
        t.env.serviceSecret,
      );
      await expect(forged("GET", "/actions")).rejects.toThrow("(401)");
      expect(readdirSync(dir)).not.toContain("approver.key");
    } finally {
      await next.close();
      rmSync(home, { recursive: true });
    }
  });

  it("flushes open rate-limit refusals on close after draining HTTP handlers", async () => {
    const next = await createApi(t.env, {
      timers: t.timers,
      now: t.clock.now,
      logLevels: ["error", "warn"],
    });
    await next.app.listen(0, "127.0.0.1");
    const nextBase = await next.app.getUrl();
    const unconfirmed = ulid();
    let saw429 = false;
    for (let i = 0; i < 25; i += 1) {
      const res = await fetch(`${nextBase}/actions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${t.tokens.gateway()}`,
        },
        body: JSON.stringify(
          proposal({
            gateway_id: unconfirmed,
            params: { to: `close${i}@x.com`, subject: "s", body: "b" },
          }),
        ),
      });
      if (res.status === 429) saw429 = true;
    }
    expect(saw429).toBe(true);
    const sweeping = next.sweep();
    await next.close();
    await expect(sweeping).resolves.toBeUndefined();
    const events: { event_type: string; payload: { gateway_id?: string } }[] =
      [];
    let after: number | null = null;
    for (;;) {
      const qs = after === null ? "?limit=100" : `?limit=100&after=${after}`;
      const { body } = await t.user("GET", `/audit${qs}`);
      const page = body as {
        events: { event_type: string; payload: { gateway_id?: string } }[];
        next_after: number | null;
      };
      events.push(...page.events);
      if (page.next_after === null) break;
      after = page.next_after;
    }
    expect(events).toContainEqual(
      expect.objectContaining({
        event_type: "proposal.rate_limited",
        payload: expect.objectContaining({
          gateway_id: unconfirmed,
        }) as unknown,
      }),
    );
  });
});

describe("data retention sweeps", () => {
  it("clears limit_params past the longest window and sweeps more than one batch of 100 overdue actions", async () => {
    await t.rules({
      policies: [],
      limits: [
        {
          id: "spend",
          action: "gmail.send",
          sum: "amount",
          max: 100_000,
          per: "day",
        },
      ],
    });
    const batch: string[] = [];
    for (let i = 0; i < 105; i += 1) {
      const res = await t.proposeRaw({
        params: {
          to: `b${i}@example.com`,
          subject: "s",
          body: "b",
          amount: 10,
        },
      });
      batch.push(res.id);
    }
    const { rows: before } = await t.sql.query<{ lp: Record<string, unknown> }>(
      "select limit_params as lp from actions where id = $1",
      [batch[0]],
    );
    expect(before[0]?.lp).toEqual({ amount: 10 });

    t.clock.advance(25 * 60 * 60_000);
    await t.service.sweep();

    const { rows: after } = await t.sql.query<{
      status: string;
      ct: Buffer | null;
      lp: Record<string, unknown>;
    }>(
      "select status, params_ciphertext as ct, limit_params as lp from actions where id = any($1)",
      [batch],
    );
    expect(after).toHaveLength(105);
    expect(after.every((r) => r.status === "expired")).toBe(true);
    expect(after.every((r) => r.ct === null)).toBe(true);
    expect(after.every((r) => Object.keys(r.lp).length === 0)).toBe(true);
  });
});
