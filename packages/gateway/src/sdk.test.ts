import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ProposeRequest,
  type ProposeResponse,
  decide,
} from "@consent-layer/core";
import { describe, expect, it, vi } from "vitest";
import {
  ApiRejectedError,
  ApiUnreachableError,
  type ConsentApi,
} from "./api-client.js";
import { runGuard } from "./sdk.js";

const FAILED = {
  decision: "deny",
  reason:
    "Consent Layer could not check this call. Check its configuration and the API.",
};

function setup() {
  const home = mkdtempSync(join(tmpdir(), "sdk-"));
  const keys = join(home, "consent-layer");
  mkdirSync(keys, { mode: 0o700 });
  const key = randomBytes(32).toString("base64");
  writeFileSync(join(keys, "service.key"), key, { mode: 0o600 });
  const env: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: home };
  const proposed = vi.fn(
    async (req: ProposeRequest): Promise<ProposeResponse> => {
      const verdict = await decide(req, {
        protected_paths: req.protected_paths,
      });
      const { decision } = verdict;
      return {
        ...{ id: req.id, idempotency_key: req.id, ...verdict },
        status:
          decision === "ALLOW"
            ? "executing"
            : decision === "DENY"
              ? "denied"
              : "pending_approval",
        ...{ duplicate: false, kill_switch: false },
        ...{ execute_at: null, expires_at: null },
      };
    },
  );
  const api = {
    propose: proposed,
    claim: vi
      .fn<ConsentApi["claim"]>()
      .mockResolvedValue({ kill_switch: false, actions: [] }),
    report: vi.fn<ConsentApi["report"]>().mockResolvedValue(undefined),
    uploadRevision: vi.fn<ConsentApi["uploadRevision"]>(),
    uploadTools: vi.fn(),
    replay: vi.fn<ConsentApi["replay"]>().mockResolvedValue(undefined),
    withdraw: vi.fn(),
    cancelHeld: vi.fn(),
    effectivePolicies: vi.fn().mockResolvedValue({
      ...{ policies: [], limits: [], trusted: [] },
      ...{ confirmed_revision: null, pending_revisions: [] },
    }),
  };
  const call = {
    ...{ event: "call", session: "s", call: "1", agent: "my app" },
    ...{ action: "crm.update_contact", params: { id: 7 }, cwd: home },
  };
  const guard = (over: Record<string, unknown> = {}, file?: string) =>
    runGuard({ ...call, ...over }, file, { env, api });
  const result = (over: Record<string, unknown> = {}) => {
    const { session, call: id, action } = { ...call, ...over };
    return runGuard(
      { event: "result", session, call: id, action, ok: over.ok ?? true },
      undefined,
      { env, api },
    );
  };
  const turn = (session = "s") =>
    runGuard({ event: "user_turn", session }, undefined, { env, api });
  const last = () => proposed.mock.lastCall![0];
  return { home, keys, env, api, guard, result, turn, proposed, last };
}

describe("consent-layer guard", () => {
  it("lets a read run, reports how it ended, and needs no config file", async () => {
    const { guard, result, api, last, keys, home } = setup();
    expect(await guard({ action: "crm.get_contact" })).toEqual({
      decision: "run",
    });
    expect(last()).toMatchObject({
      ...{ agent: "sdk:my app", server: "crm", tool: "get_contact" },
      ...{ provenance: "agent" },
      params: { id: 7, _consent_cwd: `The program runs in ${home}` },
    });
    // It uploads no rules: an empty set would ask you to remove yours.
    expect(api.uploadRevision).not.toHaveBeenCalled();
    expect(await result({ action: "crm.get_contact", ok: false })).toEqual({
      ok: true,
    });
    expect(api.report).toHaveBeenCalledExactlyOnceWith(
      last().id,
      expect.objectContaining({ status: "failed" }),
    );
    expect(readdirSync(join(keys, "state"))).toEqual(["sdk"]);
  });

  it("asks for a write, and lets the same call run once after your approval", async () => {
    const { guard, api, proposed, last } = setup();
    const asked = await guard();
    const req = last();
    expect(asked).toEqual({
      ...{ decision: "wait", id: req.id },
      reason: `Not run. Check action ${req.id}. Retry the identical call in this session only after approval.`,
    });
    proposed.mockResolvedValueOnce({
      ...((await proposed.mock.results[0]!.value) as ProposeResponse),
      ...{ duplicate: true, status: "executing" },
    });
    const { id, server, tool, params } = req;
    api.claim.mockResolvedValueOnce({
      kill_switch: false,
      actions: [
        { id, idempotency_key: id, server, tool, params, via: "approval" },
      ],
    });
    expect(await guard({ call: "2" })).toEqual({ decision: "run" });
    expect(last().hook_key).toBe(req.hook_key);
    // This invocation ran.
    expect(await guard({ call: "2" })).toEqual(FAILED);
  });

  it("a program that waits asks for its action, and hears that you denied it", async () => {
    const { guard, api, proposed, last } = setup();
    const { id } = (await guard()) as { id: string };
    const reply = (await proposed.mock.results[0]!.value) as ProposeResponse;
    const now = (status: ProposeResponse["status"]) =>
      proposed.mockResolvedValueOnce({ ...reply, duplicate: true, status });
    now("pending_approval");
    expect(await guard({ waiting_for: id })).toMatchObject({
      ...{ decision: "wait", id },
    });
    // It waits as long as the program says, and never longer than the program expects by default.
    now("pending_approval");
    await guard({ waiting_for: id, wait_ms: 0 });
    expect(api.claim.mock.calls.map(([req]) => req.wait_ms)).toEqual([
      ...[10_000, 10_000, 0],
    ]);
    expect(await guard({ wait_ms: 10_001 })).toEqual(FAILED);
    expect(last().waiting_for).toBe(id);
    for (const status of [
      "denied",
      "expired",
      "cancelled",
      "failed",
    ] as const) {
      now(status);
      expect(await guard({ waiting_for: id })).toEqual({
        ...{ decision: "deny", id },
        reason: `Consent Layer blocked this call. Check action ${id}.`,
      });
    }
    expect(api.report).not.toHaveBeenCalled();
    expect(api.withdraw).not.toHaveBeenCalled();
  });

  it("a retry must be the same call: another session, agent, folder or value is another one", async () => {
    const { guard, last } = setup();
    const keys = new Set<string | undefined>();
    const others = [
      {},
      { session: "t" },
      { agent: "other" },
      { cwd: "/" },
      { params: { id: 8 } },
      { action: "crm.update_contacts" },
      { action: "crm2.update_contact" },
    ];
    for (const over of others) {
      await guard(over);
      keys.add(last().hook_key);
    }
    expect(keys.size).toBe(others.length);
  });

  it("marks later calls as untrusted after a result, until the user writes again", async () => {
    const { guard, result, turn, last } = setup();
    await result({ call: "0" });
    await guard();
    expect(last()).toMatchObject({ provenance: "untrusted_content" });
    await turn("another");
    await guard();
    expect(last().provenance).toBe("untrusted_content");
    await turn();
    await guard();
    expect(last().provenance).toBe("agent");
    // A program can say that it is untrusted, never that it is not.
    await guard({ provenance: "untrusted_content" });
    expect(last().provenance).toBe("untrusted_content");
    await result();
    await guard({ provenance: "agent" });
    expect(last().provenance).toBe("untrusted_content");
  });

  it("takes a risk only to raise it", async () => {
    const { guard, last } = setup();
    await guard({ action: "crm.get_contact", risk: 3 });
    expect(last().manifest.risk).toBe(3);
    await guard({ action: "crm.delete_contact", risk: 1 });
    expect(last().manifest.risk).toBe(3);
  });

  it("uses the manifests that come with Consent Layer", async () => {
    const { guard, last } = setup();
    await guard({
      action: "gmail.send_message",
      params: { to: "a@b.example" },
    });
    expect(last().manifest_source).toBe("local");
    expect(last().manifest.params_preview).toContain("to");
  });

  it("denies its own files, also by a relative path, and a kill switch in the config file", async () => {
    const { guard, keys, home } = setup();
    for (const path of [
      join(keys, "service.key"),
      "./consent-layer/service.key",
      ".",
    ])
      expect(
        await guard({ action: "files.read_file", params: { path } }),
      ).toMatchObject({ decision: "deny" });
    // Such a program is not refused because of the folder that it runs in.
    expect(await guard({ cwd: "/" })).toMatchObject({ decision: "wait" });
    const config = join(home, "consent.config.json");
    writeFileSync(config, JSON.stringify({ kill_switch: true }));
    const { decision } = (await guard({}, config)) as { decision: string };
    expect(decision).toBe("deny");
  });

  it("lets a delayed call run after another tool returned something", async () => {
    const { guard, api, proposed, last, result } = setup();
    api.effectivePolicies.mockResolvedValue({
      policies: [{ id: "p", action: "crm.*", effect: "delay", when: [] }],
      ...{ limits: [], trusted: [] },
      ...{ confirmed_revision: null, pending_revisions: [] },
    });
    const answer = (over: Partial<ProposeResponse>) =>
      proposed.mockImplementationOnce((req) =>
        Promise.resolve({
          ...{ id: req.id, idempotency_key: req.id, rule_id: "policy:p" },
          ...{ decision: "DELAY", status: "staged", reason: "Later." },
          ...{ duplicate: false, kill_switch: false, expires_at: null },
          ...{ execute_at: new Date().toISOString(), ...over },
        }),
      );
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      answer({});
      const { id } = (await guard()) as { id: string };
      const { server, tool, params } = last();
      await result({ call: "read" });
      vi.setSystemTime(Date.now() + 121_000);
      answer({
        ...{ id, idempotency_key: id },
        ...{ duplicate: true, status: "executing" },
      });
      const action = { id, idempotency_key: id, server, tool, params };
      api.claim.mockResolvedValueOnce({
        kill_switch: false,
        actions: [{ ...action, via: "undo_window" }],
      });
      expect(await guard({ call: "2", waiting_for: id })).toEqual({
        decision: "run",
      });
      expect(last().provenance).toBe("untrusted_content");
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a manifest that you confirmed lower the risk, also without a file", async () => {
    const { guard, api, last } = setup();
    const manifest = {
      ...{ manifest_version: "0.2", action: "aios.search", risk: 0 },
      ...{ reversible: true, external: false, affects: [] },
      description: "Searches the web.",
    };
    const rules = {
      ...{ policies: [], limits: [], trusted: [], manifests: [manifest] },
      ...{ confirmed_revision: null, pending_revisions: [] },
    };
    const call = { action: "aios.tool/google/google_search" };
    api.effectivePolicies.mockResolvedValue(rules);
    expect(await guard(call)).toMatchObject({ decision: "wait" });
    const aliases = { [call.action]: "aios.search" };
    api.effectivePolicies.mockResolvedValue({ ...rules, aliases });
    expect(await guard({ ...call, call: "2" })).toEqual({ decision: "run" });
    expect(last().manifest).toMatchObject({ action: "aios.search", risk: 0 });
    // Offline it does not count. What we have can be older than your last change.
    const away = new ApiUnreachableError("away");
    api.effectivePolicies.mockRejectedValueOnce(away);
    expect(await guard({ ...call, call: "4" })).toMatchObject({
      decision: "deny",
    });
    // You took it back.
    api.effectivePolicies.mockResolvedValue({ ...rules, manifests: [] });
    expect(await guard({ ...call, call: "3" })).toMatchObject({
      decision: "wait",
    });
  });

  it("goes on waiting if a waiting call asked too often", async () => {
    const { guard, proposed } = setup();
    const { id } = (await guard()) as { id: string };
    proposed.mockRejectedValueOnce(new ApiRejectedError(429, "no"));
    const answer = await guard({ waiting_for: id });
    expect(answer).toMatchObject({ decision: "wait", id });
    const { retry_at, reason } = answer as { retry_at: string; reason: string };
    expect(reason).toMatch(/Too many calls in one minute/);
    expect(Date.parse(retry_at)).toBeGreaterThan(Date.now() + 5000);
  });

  it.each<[string, Record<string, unknown>]>([
    ["another event", { event: "allow" }],
    ["a field that it does not know", { allow: true }],
    ["a claim that the user wrote it", { provenance: "user" }],
    ["a risk of 0", { risk: 0 }],
    ["an action without a server", { action: "send" }],
    ["an action with a space", { action: "crm.send all" }],
    ["an agent name with a line break", { agent: "a\nb" }],
    ["a look-alike agent name", { agent: "m\u0443 app" }],
    ["parameters that are no object", { params: ["x"] }],
    ["a reserved parameter", { params: { _consent_cwd: "/" } }],
    ["parameters with __proto__", { params: JSON.parse('{"__proto__":{}}') as object }],
    ["a relative folder", { cwd: "." }],
    ["no session", { session: "" }],
  ])("refuses %s", async (_, over) => {
    const { guard, proposed } = setup();
    expect(await guard(over)).toEqual(FAILED);
    expect(proposed).not.toHaveBeenCalled();
  }); // prettier-ignore

  it("never lets a call run if something goes wrong", async () => {
    const { guard, api, env, proposed, keys } = setup();
    const read = { action: "crm.get_contact" };
    proposed.mockRejectedValueOnce(new ApiRejectedError(500, "no"));
    expect(await guard(read)).toEqual(FAILED);
    proposed.mockRejectedValueOnce(new ApiRejectedError(429, "no"));
    expect(await guard(read)).toMatchObject({
      reason: expect.stringMatching(/^Too many calls in one minute/) as string,
    });
    api.effectivePolicies.mockRejectedValueOnce(new Error("strange"));
    expect(await guard(read)).toEqual(FAILED);
    for (const bad of [
      { CONSENT_API_URL: "https://example.com" },
      { CONSENT_API_URL: "http://127.0.0.1.evil.example:3001" },
      { API_PORT: "0" },
      { CONSENT_APPROVER_SECRET: "x".repeat(44) },
      { CONSENT_SERVICE_SECRET_FILE: join(keys, "missing.key") },
    ]) {
      Object.assign(env, bad);
      expect(await guard(read)).toEqual(FAILED);
      for (const name of Object.keys(bad)) delete env[name];
    }
    expect(await guard(read, "relative.json")).toEqual(FAILED);
    expect(await guard(read)).toEqual({ decision: "run" });
    // No answer has the key in it, and neither has the state.
    const key = readFileSync(join(keys, "service.key"), "utf8");
    const state = join(keys, "state/sdk/state.sqlite");
    expect(readFileSync(state, "latin1")).not.toContain(key);
  });
});
