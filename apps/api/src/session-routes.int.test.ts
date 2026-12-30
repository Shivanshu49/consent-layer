import "reflect-metadata";
import {
  type EffectivePolicies,
  type Limit,
  type Manifest,
  type Policy,
  RevisionViewSchema,
  type TokenScope,
  canonicalJson,
  trustHash,
  trustKey,
  undoHash,
} from "@consent-layer/core";
import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { randomBytes } from "node:crypto";
import { ulid } from "ulid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser } from "../test/browser.js";
import { pairPhone, signedInBrowser } from "../test/enrol.js";
import {
  DELAY_SENDS,
  GATEWAY,
  OTHER_GATEWAY,
  OWN,
  SEND,
  type TestApi,
  WEB_ORIGIN,
  startTestApi,
} from "../test/harness.js";
import type { SoftAuthenticator } from "../test/webauthn.js";
import { CONTROLLERS } from "./app.module.js";
import { ROLE_REFUSED, ROUTE_METADATA, type StepUpSpec } from "./http.js";

// Every route a browser session can call without a passkey proof must never loosen anything: the
// rules in force (denies, limits, delays), how limits are counted (confirmed gateways), the kill
// switch, or held actions. An agent driving the signed-in desktop browser can call all of these
// but the ones that need the phone's device key; a paired phone can call those too.

let t: TestApi;
beforeAll(async () => {
  t = await startTestApi();
});
afterAll(() => t.close());

/** Every approver route a session may reach at all (not bearer-only), with its handler. */
function sessionReachable(): { route: string; handler: object }[] {
  const routes: { route: string; handler: object }[] = [];
  for (const controller of CONTROLLERS) {
    const prefix = String(Reflect.getMetadata(PATH_METADATA, controller) ?? "");
    const proto = controller.prototype as unknown as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(proto)) {
      const handler = proto[name];
      if (name === "constructor" || typeof handler !== "function") continue;
      const path: unknown = Reflect.getMetadata(PATH_METADATA, handler);
      if (typeof path !== "string") continue;
      const scopes = (Reflect.getMetadata(ROUTE_METADATA.SCOPES, handler) ??
        []) as TokenScope[];
      if (
        !scopes.includes("approver") ||
        Reflect.getMetadata(ROUTE_METADATA.BEARER_ONLY, handler) === true
      )
        continue;
      const method =
        RequestMethod[
          Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod
        ];
      const full = [prefix, path]
        .map((p) => p.replace(/^\/+|\/+$/g, ""))
        .filter(Boolean)
        .join("/");
      routes.push({ route: `${method} /${full}`, handler });
    }
  }
  return routes;
}

/** "METHOD /path" of every approver route a session may reach at all (not bearer-only). */
const sessionReachableRoutes = () =>
  sessionReachable()
    .map((r) => r.route)
    .sort();

const deny = (id: string, action: string): Policy => ({
  id,
  effect: "deny",
  action,
  when: [],
});
const delay = (id: string, action: string): Policy => ({
  id,
  effect: "delay",
  action,
  when: [],
});
const limit = (id: string, action: string, max: number): Limit => ({
  id,
  action,
  max,
  per: "day",
});
const TRASH: Manifest = {
  ...SEND,
  manifest_version: "0.2",
  action: "mail.trash",
  reversible: true,
  undo: { tool: "untrash", params: {} },
};
const TRUST = {
  agent: "test-agent",
  server: "mail",
  tool_hash: "d".repeat(64),
  targets: ["bob@example.com"],
  parameters: ["to"],
};
const DOCS_WRITE = { ...SEND, action: "docs.write", params_preview: [] };

interface World {
  browser: Browser;
  key: SoftAuthenticator;
  phone: Awaited<ReturnType<typeof pairPhone>>;
  pendingAction: string;
  stagedAction: string;
  /** It ran, and its manifest names the call that reverses it. */
  doneAction: string;
  pendingRevision: { id: string; content_hash: string };
  pendingTools: string;
  offered: { id: string; content_hash: string };
  trusted: { id: string };
  unconfirmedGateway: string;
}

/**
 * A world with something to lose: a confirmed revision (a deny, two delays, a limit), a pending
 * one from another gateway that tightens it (a second deny and limit, one delay dropped), two
 * confirmed gateways, an unconfirmed one, an action waiting for approval, a staged one, a
 * signed-in desktop browser and a paired phone.
 */
async function world(killSwitch: boolean, api: TestApi = t): Promise<World> {
  await api.reset();
  await api.rules({
    policies: [
      deny("no-delete", "gmail.delete"),
      DELAY_SENDS,
      delay("undo-docs", "docs.write"),
    ],
    limits: [limit("sends-per-day", "gmail.send", 100)],
    manifests: [...(OWN.manifests ?? []), TRASH],
  });
  const ran = await api.proposeRaw({ manifest: TRASH, tool: "trash" });
  expect((await api.approve(ran.id)).status).toBe(200);
  await api.claim();
  const reported = await api.call("POST", `/actions/${ran.id}/result`, {
    gateway_id: GATEWAY,
    status: "done",
    undo: { tool: "untrash", params: {}, rule: undoHash(TRASH.undo!) },
  });
  expect(reported.status).toBe(200);
  const pending = RevisionViewSchema.parse(
    (
      await api.call("POST", "/policies/revisions", {
        gateway_id: OTHER_GATEWAY,
        policies: [
          deny("no-delete", "gmail.delete"),
          deny("no-drive-share", "drive.share"),
          DELAY_SENDS,
        ],
        limits: [
          limit("sends-per-day", "gmail.send", 100),
          limit("docs-per-day", "docs.write", 50),
        ],
      })
    ).body,
  );
  expect(pending.status).toBe("pending");
  await api.sql.query(
    "update gateways set confirmed_at = now() where id = $1",
    [OTHER_GATEWAY],
  );
  const unconfirmedGateway = ulid();
  await api.sql.query(
    "insert into gateways (id, first_seen_at, last_seen_at) values ($1, now(), now())",
    [unconfirmedGateway],
  );
  const staged = await api.proposeRaw({
    params: { to: "bob@example.com", subject: ulid(), body: "Hi" },
  });
  expect(staged.status).toBe("staged");
  const asked = await api.proposeRaw({
    manifest: DOCS_WRITE,
    tool: "write_doc",
    params: { path: `/docs/${ulid()}` },
  });
  expect(asked.status).toBe("pending_approval");
  let pendingTools = "";
  for (const description of ["Reads.", "Reads and more."])
    pendingTools = (
      (
        await api.call("POST", "/tools/definitions", {
          gateway_id: GATEWAY,
          server: "mail",
          tools: [{ name: "read", description }],
        })
      ).body as { review: string }
    ).review;
  expect(pendingTools).toHaveLength(26);
  const trust = async (tool: string, confirmed: boolean) => {
    const subject = { ...TRUST, tool };
    const id = ulid();
    await api.sql.query(
      "insert into trust (id, key, subject, approvals, approved_at, offer_until, confirmed_at) values ($1, $2, $3, '[]', now(), now() + interval '9 days', $4)",
      [
        id,
        trustKey(api.env.serviceSecret, subject),
        subject,
        confirmed ? new Date() : null,
      ],
    );
    return { id, content_hash: trustHash(subject) };
  };
  const offered = await trust("send_email", false);
  const trusted = await trust("reply", true);
  if (killSwitch) await api.sql.query("update settings set kill_switch = true");

  const { browser, key } = await signedInBrowser(api);
  const phone = await pairPhone(api);
  return {
    browser,
    key,
    phone,
    pendingAction: asked.id,
    stagedAction: staged.id,
    doneAction: ran.id,
    pendingRevision: pending,
    pendingTools,
    offered,
    trusted,
    unconfirmedGateway,
  };
}

/** Everything a session could try to loosen. */
async function state(api: TestApi = t) {
  const effective = (await api.user("GET", "/policies/effective"))
    .body as EffectivePolicies;
  const keyed = (items: unknown[]) => new Set(items.map(canonicalJson));
  const { rows: confirmed } = await api.sql.query<{ id: string }>(
    "select id from gateways where confirmed_at is not null",
  );
  const { rows: settings } = await api.sql.query<{ kill_switch: boolean }>(
    "select kill_switch from settings",
  );
  const { rows: released } = await api.sql.query<{ id: string }>(
    "select id from actions where status in ('approved', 'executing', 'done')",
  );
  const { rows: pins } = await api.sql.query<{ hash: string }>(
    "select hash from tool_pins",
  );
  return {
    tools: new Set(pins.map((p) => p.hash)),
    trusted: new Set(effective.trusted),
    denies: keyed(effective.policies.filter((p) => p.effect !== "delay")),
    delays: keyed(effective.policies.filter((p) => p.effect === "delay")),
    limits: keyed(effective.limits),
    confirmedGateways: new Set(confirmed.map((r) => r.id)),
    killSwitch: settings[0]?.kill_switch ?? false,
    released: new Set(released.map((r) => r.id)),
  };
}
type State = Awaited<ReturnType<typeof state>>;

/** What got looser from `before` to `after` (nothing, if the route only reads or tightens). */
function loosened(before: State, after: State): string[] {
  const gone = (a: Set<string>, b: Set<string>) =>
    [...a].filter((x) => !b.has(x));
  return [
    ...gone(before.denies, after.denies).map((p) => `deny removed: ${p}`),
    ...gone(before.limits, after.limits).map(
      (l) => `limit removed or raised: ${l}`,
    ),
    ...gone(after.delays, before.delays).map((p) => `delay added: ${p}`),
    ...gone(after.tools, before.tools).map((h) => `tool confirmed: ${h}`),
    ...gone(after.trusted, before.trusted).map((k) => `trusted: ${k}`),
    ...gone(before.confirmedGateways, after.confirmedGateways).map(
      (g) => `gateway un-confirmed (separate limit counters): ${g}`,
    ),
    ...(before.killSwitch && !after.killSwitch
      ? ["kill switch turned off"]
      : []),
    ...gone(after.released, before.released).map(
      (id) => `held action released to run: ${id}`,
    ),
  ];
}

interface Case {
  /** "METHOD /path" as the controller declares it. */
  route: string;
  call: (w: World) => [method: "GET" | "POST", path: string, body?: unknown];
  /** Without a passkey proof: does the session get through? */
  session: "allowed" | "refused";
  /** Only with the phone's device proof (a desktop session gets 403 DEVICE_KEY). */
  device?: true;
  killSwitch?: boolean;
}

const CASES: Case[] = [
  {
    route: "GET /actions",
    call: () => ["GET", "/actions"],
    session: "allowed",
  },
  {
    route: "GET /actions",
    call: () => ["GET", "/actions?agent=test-agent&limit=5"],
    session: "allowed",
  },
  {
    route: "GET /actions/:id",
    call: (w) => ["GET", `/actions/${w.pendingAction}`],
    session: "allowed",
  },
  {
    route: "GET /actions/:id/params",
    call: (w) => ["GET", `/actions/${w.pendingAction}/params`],
    session: "allowed",
    device: true,
  },
  {
    route: "GET /agents",
    call: () => ["GET", "/agents"],
    session: "allowed",
  },
  {
    route: "GET /digest",
    call: () => ["GET", "/digest"],
    session: "allowed",
  },
  {
    route: "POST /actions/:id/cancel",
    call: (w) => ["POST", `/actions/${w.stagedAction}/cancel`],
    session: "allowed",
  },
  {
    route: "POST /actions/:id/cancel",
    call: (w) => ["POST", `/actions/${w.pendingAction}/cancel`],
    session: "allowed",
  },
  {
    // It only notes a wish: the reverse call then asks like any other (revert.int.test.ts).
    route: "POST /actions/:id/revert",
    call: (w) => ["POST", `/actions/${w.doneAction}/revert`],
    session: "allowed",
  },
  {
    route: "POST /actions/:id/deny",
    call: (w) => ["POST", `/actions/${w.pendingAction}/deny`],
    session: "allowed",
  },
  {
    route: "POST /actions/:id/approve",
    call: (w) => ["POST", `/actions/${w.pendingAction}/approve`],
    session: "refused",
  },
  {
    route: "GET /kill-switch",
    call: () => ["GET", "/kill-switch"],
    session: "allowed",
  },
  {
    route: "POST /kill-switch",
    call: () => ["POST", "/kill-switch", { on: true }],
    session: "allowed",
  },
  {
    route: "POST /kill-switch",
    call: () => ["POST", "/kill-switch", { on: false }],
    session: "refused",
    killSwitch: true,
  },
  {
    route: "GET /policies/effective",
    call: () => ["GET", "/policies/effective"],
    session: "allowed",
  },
  {
    route: "GET /policies/revisions",
    call: () => ["GET", "/policies/revisions"],
    session: "allowed",
  },
  {
    route: "GET /policies/revisions/:id",
    call: (w) => ["GET", `/policies/revisions/${w.pendingRevision.id}`],
    session: "allowed",
  },
  {
    route: "POST /policies/revisions/:id/confirm",
    call: (w) => [
      "POST",
      `/policies/revisions/${w.pendingRevision.id}/confirm`,
      { content_hash: w.pendingRevision.content_hash },
    ],
    session: "refused",
  },
  {
    route: "POST /policies/revisions/:id/reject",
    call: (w) => ["POST", `/policies/revisions/${w.pendingRevision.id}/reject`],
    session: "refused",
  },
  {
    route: "GET /gateways",
    call: () => ["GET", "/gateways"],
    session: "allowed",
  },
  {
    route: "GET /tools/reviews",
    call: () => ["GET", "/tools/reviews"],
    session: "allowed",
  },
  {
    route: "GET /tools/reviews/:id",
    call: (w) => ["GET", `/tools/reviews/${w.pendingTools}`],
    session: "allowed",
  },
  {
    route: "POST /tools/reviews/:id/confirm",
    call: (w) => ["POST", `/tools/reviews/${w.pendingTools}/confirm`],
    session: "refused",
  },
  { route: "GET /trust", call: () => ["GET", "/trust"], session: "allowed" },
  {
    route: "GET /trust/:id",
    call: (w) => ["GET", `/trust/${w.trusted.id}`],
    session: "allowed",
  },
  {
    route: "POST /trust/:id/confirm",
    call: (w) => [
      "POST",
      `/trust/${w.offered.id}/confirm`,
      { content_hash: w.offered.content_hash },
    ],
    session: "refused",
  },
  {
    // You are asked again: that tightens.
    route: "POST /trust/:id/reset",
    call: (w) => ["POST", `/trust/${w.trusted.id}/reset`],
    session: "allowed",
  },
  {
    route: "POST /gateways/:id/confirm",
    call: (w) => ["POST", `/gateways/${w.unconfirmedGateway}/confirm`],
    session: "refused",
  },
  {
    route: "POST /gateways/:id/revoke",
    call: () => ["POST", `/gateways/${OTHER_GATEWAY}/revoke`],
    session: "refused",
  },
  {
    route: "POST /gateways/:id/revoke",
    call: () => ["POST", `/gateways/${GATEWAY}/revoke`],
    session: "refused",
  },
  { route: "GET /audit", call: () => ["GET", "/audit"], session: "allowed" },
  { route: "GET /team", call: () => ["GET", "/team"], session: "allowed" },
  {
    route: "GET /team/overview",
    call: () => ["GET", "/team/overview"],
    session: "allowed",
  },
  {
    route: "GET /audit/verify",
    call: () => ["GET", "/audit/verify"],
    session: "allowed",
  },
  {
    route: "GET /audit/head",
    call: () => ["GET", "/audit/head?seen=1"],
    session: "allowed",
  },
  {
    route: "GET /push/key",
    call: () => ["GET", "/push/key"],
    session: "allowed",
  },
  {
    route: "POST /push/subscriptions",
    call: () => [
      "POST",
      "/push/subscriptions",
      { endpoint: "https://fcm.googleapis.com/fcm/send/session-routes" },
    ],
    session: "allowed",
    device: true,
  },
  {
    route: "POST /push/subscriptions/remove",
    call: () => [
      "POST",
      "/push/subscriptions/remove",
      { endpoint: "https://fcm.googleapis.com/fcm/send/x" },
    ],
    session: "allowed",
    device: true,
  },
  {
    route: "GET /push/subscriptions/mine",
    call: () => [
      "GET",
      `/push/subscriptions/mine?endpoint_sha256=${"a".repeat(64)}`,
    ],
    session: "allowed",
    device: true,
  },
  {
    route: "GET /push/waiting",
    call: () => ["GET", "/push/waiting"],
    session: "allowed",
    device: true,
  },
  {
    route: "POST /step-up",
    call: (w) => [
      "POST",
      "/step-up",
      { op: "approve", target: w.pendingAction },
    ],
    session: "allowed",
    device: true,
  },
];

describe("routes a browser session can call", () => {
  it("every session-reachable approver route has a case here (a new one must be added)", () => {
    expect([...new Set(CASES.map((c) => c.route))].sort()).toEqual(
      sessionReachableRoutes(),
    );
  });

  for (const [i, c] of CASES.entries())
    for (const as of ["desktop", "phone"] as const) {
      const label = `${c.route} #${i}${c.killSwitch ? " (kill switch on)" : ""} from the ${as}`;
      const allowed = c.session === "allowed" && (as === "phone" || !c.device);
      it(`${label}: ${allowed ? "allowed" : "refused"} without a step-up proof, and never loosens anything`, async () => {
        const w = await world(c.killSwitch ?? false);
        const before = await state();
        const [method, path, body] = c.call(w);
        // The phone sends a device proof with every request, as its page does.
        const reply =
          as === "phone"
            ? await w.phone.request(method, path, body)
            : await w.browser.fetch(method, path, body);
        expect(reply.status, label).toBe(allowed ? 200 : 403);
        if (as === "desktop" && c.device)
          expect(reply.body, label).toMatchObject({ code: "DEVICE_KEY" });
        expect(loosened(before, await state()), label).toEqual([]);
      });
    }

  it("the check itself catches each kind of loosening (approver token, no proof needed)", async () => {
    const w = await world(true);
    await t.user("POST", `/passkeys/${w.phone.passkeyId}/revoke`);
    const before = await state();
    await t.user(
      "POST",
      `/policies/revisions/${w.pendingRevision.id}/reject`,
      await t.reviewed(w.pendingRevision),
    );
    await t.changeGateway(OTHER_GATEWAY, "revoke");
    await t.user("POST", "/kill-switch", { on: false });
    await t.approve(w.pendingAction);
    await t.user("POST", `/trust/${w.offered.id}/confirm`, {
      content_hash: w.offered.content_hash,
    });
    const found = loosened(before, await state());
    expect(found).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^deny removed: .*no-drive-share/),
        expect.stringMatching(/^limit removed or raised: .*docs-per-day/),
        expect.stringMatching(/^delay added: .*undo-docs/),
        `gateway un-confirmed (separate limit counters): ${OTHER_GATEWAY}`,
        "kill switch turned off",
        expect.stringMatching(/^trusted: /),
        `held action released to run: ${w.pendingAction}`,
      ]),
    );
  });
});

describe("the people of a team", () => {
  /** What each role can do with its own paired phone, without the proofs of a loosening change. */
  const refused = (role: string, c: Case) =>
    role === "auditor"
      ? c.route.startsWith("POST") || Boolean(c.device)
      : role === "approver" &&
        c.session === "refused" &&
        !c.route.endsWith("/approve");

  it("gives each role exactly its routes", async () => {
    const w = await world(false);
    await t.user("POST", "/team", { name: "Example" });
    const { body } = await t.user("POST", "/team/members", {
      name: "Ben",
      email: "ben@example.com",
      role: "approver",
    });
    const { id } = body as { id: string };
    const phone = await pairPhone(t, undefined, id);
    for (const role of ["auditor", "approver", "admin"]) {
      await t.user("POST", `/team/members/${id}/role`, { role });
      for (const c of CASES) {
        const [method, path, sent] = c.call(w);
        const reply = await phone.request(method, path, sent);
        const { message } = reply.body as { message?: string };
        const label = `${role}: ${method} ${path} ${JSON.stringify(sent)}`;
        if (refused(role, c)) {
          expect(reply.status, label).toBe(403);
          expect(message, label).toBe(ROLE_REFUSED);
        } else expect(message, label).not.toBe(ROLE_REFUSED);
      }
    }
  });
});

/**
 * A proof a desktop session could make for exactly this request, if it ever got a challenge: one
 * for the route's own operation, target and hash, in this client's session, signed by its passkey,
 * with no device key (it has none).
 */
async function validProof(
  api: TestApi,
  client: Browser,
  key: SoftAuthenticator,
  route: string,
  path: string,
  body: unknown,
) {
  const found = sessionReachable().find((r) => r.route === route);
  const spec = Reflect.getMetadata(
    ROUTE_METADATA.STEP_UP,
    found?.handler ?? {},
  ) as StepUpSpec | undefined;
  if (!spec) throw new Error(`${route} has no @StepUp`);
  // The route's :id, as Nest would extract it from the path.
  const pattern = route.split(" ")[1]?.split("/") ?? [];
  const id = path.split("/")[pattern.indexOf(":id")];
  const target = spec.target({
    method: "POST",
    headers: {},
    params: id ? { id } : {},
    body,
  });
  // Revisions name the body's hash; an approval names the params shown (any hash will do here:
  // the device key check comes first).
  const hash = spec.hash
    ? ((body as { content_hash?: string } | undefined)?.content_hash ??
      "0".repeat(64))
    : spec.shown
      ? "0".repeat(64)
      : undefined;
  const { session } = (await client.fetch("GET", "/auth/get-session")).body as {
    session: { id: string };
  };
  const challenge = randomBytes(32).toString("base64url");
  const stepUpId = ulid();
  await api.sql.query(
    "insert into auth_step_ups (id, session_id, op, target, content_hash, challenge, created_at, expires_at) values ($1, $2, $3, $4, $5, $6, $7, $8)",
    [
      stepUpId,
      session.id,
      spec.op,
      target,
      hash ?? null,
      challenge,
      new Date(api.clock.now()),
      new Date(api.clock.now() + 60_000),
    ],
  );
  return {
    op: spec.op,
    target,
    hash,
    proof: { id: stepUpId, response: key.assert({ challenge }, client.origin) },
  };
}

describe("desktop sessions never loosen anything, however they were opened", () => {
  const loosening = CASES.filter((c) => c.session === "refused");
  it("covers every step-up route", () => {
    const stepUpRoutes = sessionReachable()
      .filter((r) => Reflect.getMetadata(ROUTE_METADATA.STEP_UP, r.handler))
      .map((r) => r.route)
      .sort();
    expect([...new Set(loosening.map((c) => c.route))].sort()).toEqual(
      stepUpRoutes,
    );
  });

  for (const [i, c] of loosening.entries()) {
    const label = `${c.route} #${i}${c.killSwitch ? " (kill switch on)" : ""}`;
    it(`${label}: refused to a browser's and a script's session, even with a valid passkey proof`, async () => {
      const w = await world(c.killSwitch ?? false);
      // The same passkey signed in again by a plain HTTP client: no fetch metadata, only the
      // headers it chose to send.
      const script = new Browser(t.base, WEB_ORIGIN, null);
      expect((await script.signIn(w.key)).status).toBe(200);
      for (const [client, as] of [
        [w.browser, "browser"],
        [script, "script"],
      ] as const) {
        const [method, path, body] = c.call(w);
        const before = await state();
        const { op, target, hash, proof } = await validProof(
          t,
          client,
          w.key,
          c.route,
          path,
          body,
        );
        const reply = await client.fetch(method, path, {
          ...(body as object | undefined),
          ...(hash ? { content_hash: hash } : {}),
          step_up: proof,
        });
        expect(reply.status, `${as}: ${label}`).toBe(403);
        expect(reply.body, `${as}: ${label}`).toMatchObject({
          code: "DEVICE_KEY",
        });
        // No challenge to answer either.
        const asked = await client.fetch("POST", "/step-up", {
          op,
          target,
          ...(hash ? { content_hash: hash } : {}),
        });
        expect(asked.status, `${as}: POST /step-up for ${op}`).toBe(403);
        expect(asked.body, `${as}: POST /step-up for ${op}`).toMatchObject({
          code: "DEVICE_KEY",
        });
        expect(loosened(before, await state()), `${as}: ${label}`).toEqual([]);
      }
    });
  }

  it("still lets a desktop session read, deny, cancel and stop, and refuses a terminal approval while paired", async () => {
    const w = await world(false);
    for (const c of CASES.filter((c) => c.session === "allowed" && !c.device)) {
      const [method, path, body] = c.call(w);
      const reply = await w.browser.fetch(method, path, body);
      // A second cancel/deny of the same action is a 409; anything but a 403 is fine here.
      expect(reply.status, c.route).not.toBe(403);
    }
    const again = await world(false);
    expect((await t.approve(again.pendingAction)).status).toBe(403);
  });
});
