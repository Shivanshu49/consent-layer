import { gatewayHash, heldParamsHash, undoHash } from "@consent-layer/core";
import { type IncomingHttpHeaders, request } from "node:http";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type TokenScope,
  readKeyFile,
  requestBinding,
  signServiceToken,
} from "@consent-layer/core/secrets";
import AxeBuilder from "@axe-core/playwright";
import {
  type Browser,
  type BrowserContext,
  type Page,
  test as base,
  expect,
} from "@playwright/test";
import { INSIDE } from "./images";

/** How the texts name a command: in our images the installed one, as you run it on your machine. */
export const command = (name: string) =>
  process.env.E2E_IMAGES === "1"
    ? `~/.config/consent-layer/bin/consent-layer ${name}`
    : `pnpm consent:${name}`;

/** A port free on loopback right now. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no free port")),
      );
    });
  });
}

/**
 * A one-minute token signed with the throwaway key of that scope (what the CLI and gateway send);
 * an approver token is bound to its one request, as the CLI signs it.
 */
export function token(
  scope: TokenScope,
  method = "GET",
  path = "/",
  body?: unknown,
): string {
  const file = scope === "approver" ? "approver.key" : "service.key";
  const dir = process.env.E2E_CONFIG_DIR ?? "";
  return signServiceToken(
    readKeyFile(file, join(dir, file)),
    scope,
    Date.now(),
    scope === "approver" ? requestBinding(method, path, body) : undefined,
  );
}

/** Straight to the API with the approver key, as `pnpm consent:*` does. */
export function approver(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  return bearer("approver", method, path, body);
}

/** Straight to the API with the gateway key, as the gateway does. */
export function gateway(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  return bearer("gateway", method, path, body);
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

async function bearer(
  scope: TokenScope,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${process.env.E2E_API_URL}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token(scope, method, path, body)}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (process.env.E2E_IMAGES === "1") expect(text).not.toMatch(INSIDE);
  return { status: res.status, body: parse(text) };
}

/**
 * A request to the app exactly as written: the path is sent as it is (no `..` resolved, nothing
 * re-encoded) and the Host header can be anything. Browsers and fetch() cannot do either.
 */
export function raw(
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  const port = process.env.E2E_WEB_PORT;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        headers: { host: `localhost:${port}`, ...headers },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => {
          const inside = process.env.E2E_IMAGES === "1" && INSIDE.exec(body);
          if (inside) reject(new Error(`${path} answers with ${inside[0]}`));
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

type Window = { cspViolations: string[] };
const phones = new Set<string>();

/** Also for a second browser context, before its first page. */
export const recordCspViolations = (context: BrowserContext) =>
  context.addInitScript(() => {
    const w = window as unknown as Window;
    w.cspViolations = [];
    document.addEventListener("securitypolicyviolation", (e) =>
      w.cspViolations.push(
        `${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}`.trim(),
      ),
    );
  });

/**
 * Playwright's `test`, with every page of the context (a second tab too) recording CSP
 * violations from its first script on: read them with cspViolations(page).
 */
export const test = base.extend({
  context: async ({ context }, use) => {
    await recordCspViolations(context);
    // From our images: no reply, script or page names what only exists in a container.
    const inside: Promise<string[]>[] = [];
    if (process.env.E2E_IMAGES === "1")
      context.on("response", (res) => {
        inside.push(
          res.text().then(
            (text) => {
              const found = INSIDE.exec(text)?.[0];
              return found ? [`${res.url()}: ${found}`] : [];
            },
            () => [], // A redirect, or the page has gone.
          ),
        );
      });
    await use(context);
    // Each test owns its phone. Leaving one paired would disable the next test's terminal.
    for (const id of phones) {
      const reply = await approver("POST", `/passkeys/${id}/revoke`);
      expect([200, 404]).toContain(reply.status);
      phones.delete(id);
    }
    expect((await Promise.all(inside)).flat()).toEqual([]);
  },
});

/** The violated directive and blocked URL of each CSP violation on the page so far. */
export function cspViolations(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as Window).cspViolations);
}

/**
 * A passkey authenticator in this page (Chrome DevTools Protocol): it answers at once, as a
 * platform authenticator with a biometric that passes unless setVerified(false).
 */
export async function virtualAuthenticator(page: Page): Promise<{
  setVerified(verified: boolean): Promise<void>;
  /** Takes the authenticator away, with its passkeys (the session stays). */
  remove(): Promise<void>;
}> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send(
    "WebAuthn.addVirtualAuthenticator",
    {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    },
  );
  return {
    setVerified: async (isUserVerified) => {
      await cdp.send("WebAuthn.setUserVerified", {
        authenticatorId,
        isUserVerified,
      });
    },
    remove: async () => {
      await cdp.send("WebAuthn.removeVirtualAuthenticator", {
        authenticatorId,
      });
    },
  };
}

/** Changes the stored device key's fingerprint so it names no paired phone (as after re-pairing elsewhere). */
export function forgetPairing(page: Page): Promise<void> {
  return page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("consent-layer");
        open.onerror = () => reject(new Error("open"));
        open.onsuccess = () => {
          const tx = open.result.transaction("device", "readwrite");
          const store = tx.objectStore("device");
          const read = store.get("key");
          read.onsuccess = () =>
            store.put(
              { ...(read.result as object), fingerprint: "0".repeat(64) },
              "key",
            );
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
          tx.onerror = () => reject(new Error("write"));
        };
      }),
  );
}

/** A new enrolment link, as `pnpm consent:enroll` gets it. */
export async function enrolmentLink(): Promise<{ id: string; url: string }> {
  const res = await approver("POST", "/enrollments");
  expect(res.status).toBe(200);
  return res.body as { id: string; url: string };
}

/** Adds a passkey in this page's authenticator and activates it, as the terminal would. */
export async function enrolAndActivate(page: Page): Promise<void> {
  const { id, url } = await enrolmentLink();
  await page.goto(url);
  await page.getByRole("button", { name: "Add passkey" }).click();
  await expect(
    page.getByRole("heading", { name: "Passkey added" }),
  ).toBeVisible();
  expect((await approver("POST", `/enrollments/${id}/activate`)).status).toBe(
    200,
  );
}

/** A new phone pairing link, as `pnpm consent:enroll --phone` gets it. */
export async function phoneLink(
  member?: string,
): Promise<{ id: string; url: string }> {
  const res = await approver("POST", "/enrollments", {
    channel: "phone",
    ...(member ? { member } : {}),
  });
  expect(res.status).toBe(200);
  return res.body as { id: string; url: string };
}

/**
 * The device key's fingerprint this page's browser keeps in IndexedDB, or null: the key in use, or
 * with `"pending-key"` a pairing's key the API has not taken yet. Never creates the database: an
 * empty one would have no store for the app to open.
 */
export function storedFingerprint(
  page: Page,
  slot: "key" | "pending-key" = "key",
): Promise<string | null> {
  return page.evaluate(
    (slot) =>
      new Promise<string | null>((resolve) => {
        const open = indexedDB.open("consent-layer");
        open.onupgradeneeded = () => open.transaction?.abort();
        open.onerror = () => resolve(null);
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains("device")) {
            db.close();
            resolve(null);
            return;
          }
          const read = db.transaction("device").objectStore("device").get(slot);
          read.onsuccess = () => {
            db.close();
            const kept = read.result as { fingerprint?: unknown } | undefined;
            resolve(
              typeof kept?.fingerprint === "string" ? kept.fingerprint : null,
            );
          };
          read.onerror = () => resolve(null);
        };
      }),
    slot,
  );
}

/**
 * Pairs this page as a phone with its authenticator, as the user does: the QR link, Pair this
 * phone, the code it shows typed in the terminal (the approver API's activate), then Sign in.
 */
export async function pairPhone(
  page: Page,
  member?: string,
): Promise<{ fingerprint: string; passkeyId: string }> {
  await confirmDelayPolicy();
  const { id, url } = await phoneLink(member);
  await page.goto(url);
  await page.getByRole("button", { name: "Pair this phone" }).click();
  // Typed as the phone shows it, with the space.
  const code = page.getByText(/^[0-9A-Z]{4} [0-9A-Z]{4}$/);
  await expect(code).toBeVisible();
  const activated = await approver("POST", `/enrollments/${id}/activate`, {
    pairing_code: await code.innerText(),
  });
  expect(activated.status).toBe(200);
  const { id: passkeyId, device_key } = activated.body as {
    id: string;
    device_key: string;
  };
  phones.add(passkeyId);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/:\d+\/$/);
  // Signed in with the new passkey: the API took its key, which is now the one in use.
  expect(await storedFingerprint(page)).toBe(device_key);
  expect(await storedFingerprint(page, "pending-key")).toBeNull();
  return { fingerprint: device_key, passkeyId };
}

/** Signs in with this page's authenticator and waits for the app. */
export async function signIn(page: Page): Promise<void> {
  await page.goto("/sign-in");
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page).toHaveURL(/:\d+\/$/);
}

/** Where a spec keeps its signed-in session's cookies, per run. */
export const sessionFile = (name: string) =>
  join(tmpdir(), `consent-e2e-${name}-${process.env.E2E_WEB_PORT}.json`);

/** Enrols and activates a passkey in a fresh context, signs in, and saves its cookies to `file`. */
export async function saveSignedInSession(
  browser: Browser,
  file: string,
): Promise<void> {
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  const page = await context.newPage();
  await virtualAuthenticator(page);
  await enrolAndActivate(page);
  await signIn(page);
  await context.storageState({ path: file });
  await context.close();
}

/** Clear the test inbox without needing the approver key to resume while paired. */
export async function clearHeld(): Promise<void> {
  const reply = await gateway("POST", "/actions/cancel-held");
  expect(reply.status).toBe(200);
  if ((reply.body as { kill_switch: boolean }).kill_switch)
    expect((await approver("POST", "/kill-switch", { on: false })).status).toBe(
      200,
    );
}

/** No WCAG 2.2 A/AA violation, in the light and the dark theme, once transitions are over. */
export async function expectAccessible(page: Page): Promise<void> {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.evaluate(() =>
      Promise.all(document.getAnimations().map((a) => a.finished)),
    );
    const { violations } = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(
      violations.map(
        (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`,
      ),
      colorScheme,
    ).toEqual([]);
  }
  await page.emulateMedia({ colorScheme: null });
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** A ULID (the API's id format): 10 characters of time, 16 random. */
export function ulid(): string {
  let time = "";
  for (let t = Date.now(), i = 0; i < 10; i += 1, t = Math.floor(t / 32))
    time = CROCKFORD[t % 32] + time;
  let random = "";
  for (const byte of randomBytes(16)) random += CROCKFORD[byte % 32];
  return time + random;
}

const GATEWAY_ID = ulid();
const SEND = {
  reversible: false,
  external: true,
  affects: ["people"],
  description: "Send an email.",
};

export interface HeldOptions {
  agent?: string;
  /** Unique per call (the API treats an identical held call as the same action). */
  params?: Record<string, unknown>;
  /** The manifest's params_preview: every other param shows as hidden. */
  preview?: string[];
  provenance?: "user" | "agent" | "untrusted_content";
  provenance_detail?: string;
  /** 3 by default; content the agent read at risk 3 is denied outright, so use 2 for that. */
  risk?: 2 | 3;
  /** The gateway's own rules could not read a value: the API holds the call (gateway_review). */
  hold_for_review?: string;
  /** Other fields of the proposal, as the gateway sends them. */
  raw?: Record<string, unknown>;
}

/**
 * A call proposed by a gateway that the API holds for approval (ASK): by default a risk-3
 * `mail.send` to bob@example.com whose preview shows `to` and hides `subject`. The run's gateway
 * is confirmed first, so a spec may propose more than 20 a minute.
 */
export async function proposeHeld(over: HeldOptions = {}): Promise<string> {
  await confirmDelayPolicy();
  const res = await propose("mail", over);
  expect(res).toMatchObject({ decision: "ASK", status: "pending_approval" });
  return res.id;
}

/** What reverses mail.trash. */
const UNTRASH = { tool: "untrash", params: { id: { param: "id" } } };
/** What a call's manifest says beyond these counts only where it is stricter. */
export const OWN = {
  manifests: [
    ...["mail.send", "gmail.send"].map((action) => ({
      ...SEND,
      action,
      risk: 2,
      params_preview: "to subject html note lines hidden big".split(" "),
    })),
    {
      ...SEND,
      manifest_version: "0.2",
      action: "mail.trash",
      risk: 2,
      reversible: true,
      external: false,
      undo: UNTRASH,
    },
  ],
  aliases: { "mail.send_email": "mail.send", "gmail.send_email": "gmail.send" },
};
let delaySends: Promise<void> | undefined;

/**
 * Uploads a revision with one delay policy (`gmail.send`, 120 s undo window) and confirms it with
 * the approver key, once per worker. It also confirms this worker's gateway, which lifts the tight rate
 * limit on an unconfirmed gateway's proposals (20 a minute).
 */
export function confirmDelayPolicy(): Promise<void> {
  delaySends ??= (async () => {
    const up = await gateway("POST", "/policies/revisions", {
      gateway_id: GATEWAY_ID,
      policies: [
        { id: "undo-sends", effect: "delay", action: "gmail.send", when: [] },
      ],
      limits: [],
      ...OWN,
    });
    expect(up.status).toBe(200);
    const revision = up.body as {
      id: string;
      status: string;
      content_hash: string;
    };
    if (revision.status === "pending") {
      const confirm = await approver(
        "POST",
        `/policies/revisions/${revision.id}/confirm`,
        {
          content_hash: revision.content_hash,
          against: (
            (await approver("GET", "/policies/effective")).body as {
              confirmed_revision: string | null;
            }
          ).confirmed_revision,
        },
      );
      expect(confirm.status).toBe(200);
    }
    // Directly too: after a failed test Playwright starts a new worker, whose new gateway id
    // uploads rules already confirmed (nothing pending), so no revision confirms it.
    const { body } = await approver("GET", "/gateways");
    const current = (body as Parameters<typeof gatewayHash>[0][]).find(
      (g) => g.id === GATEWAY_ID,
    );
    if (!current) throw new Error("Unknown test gateway");
    expect(
      (
        await approver("POST", `/gateways/${GATEWAY_ID}/confirm`, {
          content_hash: gatewayHash(current),
        })
      ).status,
    ).toBe(200);
  })();
  return delaySends;
}

/**
 * A `gmail.send` the delay policy would stage, held for approval instead because the gateway's
 * own rules could not read a value: rule `gateway_review`, a value that needs review.
 */
export async function proposeForReview(): Promise<string> {
  await confirmDelayPolicy();
  const res = await propose("gmail", {
    risk: 2,
    hold_for_review: "couldn't read to, needs your review",
  });
  expect(res).toMatchObject({ decision: "ASK", status: "pending_approval" });
  return res.id;
}

/** A `gmail.send` (risk 2) from the agent: staged behind the delay policy, Cancel-able. */
export async function proposeStaged(
  over: Pick<HeldOptions, "agent"> = {},
): Promise<{ id: string; execute_at: string }> {
  await confirmDelayPolicy();
  const res = await propose("gmail", { ...over, risk: 2 });
  expect(res).toMatchObject({ decision: "DELAY", status: "staged" });
  return { id: res.id, execute_at: res.execute_at ?? "" };
}

/** What the API has for this run's gateway now. */
export async function claimWork() {
  const claim = await gateway("POST", "/executions/claim", {
    gateway_id: GATEWAY_ID,
    servers: ["mail", "gmail"],
    wait_ms: 0,
  });
  expect(claim.status).toBe(200);
  return claim.body as { reverts?: Record<string, unknown>[] };
}

/** The user approves an action in the terminal. */
export async function approve(id: string): Promise<void> {
  const { body } = await approver("GET", `/actions/${id}/params`);
  const { status } = await approver("POST", `/actions/${id}/approve`, {
    content_hash: heldParamsHash((body as { params: object }).params),
  });
  expect(status).toBe(200);
}

/** What the gateway does with an approved action: claims it, then reports how running it went. */
export async function reportResult(
  id: string,
  status: "done" | "failed",
  /** The values for the call that UNTRASH names. */
  undo?: Record<string, unknown>,
): Promise<void> {
  await claimWork();
  const res = await gateway("POST", `/actions/${id}/result`, {
    gateway_id: GATEWAY_ID,
    status,
    ...(undo
      ? { undo: { tool: UNTRASH.tool, params: undo, rule: undoHash(UNTRASH) } }
      : {}),
  });
  expect(res.status).toBe(200);
}

export interface AuditEvent {
  event_type: string;
  action_id: string | null;
  payload: Record<string, unknown>;
}

/** One agent's audit events, oldest first (give each test its own agent). */
export async function auditOf(agent: string): Promise<AuditEvent[]> {
  const res = await approver(
    "GET",
    `/audit?agent=${encodeURIComponent(agent)}&limit=500`,
  );
  expect(res.status).toBe(200);
  return (res.body as { events: AuditEvent[] }).events;
}

export async function propose(
  server: "mail" | "gmail",
  over: HeldOptions,
): Promise<{ id: string; execute_at?: string }> {
  const id = ulid();
  const res = await gateway("POST", "/actions", {
    id,
    gateway_id: GATEWAY_ID,
    agent: over.agent ?? "e2e-agent",
    server,
    tool: "send_email",
    manifest: {
      ...SEND,
      action: `${server}.send`,
      risk: over.risk ?? 3,
      params_preview: over.preview ?? ["to"],
    },
    manifest_source: "local",
    // Each call its own: the API treats an identical held call as the same action.
    params: over.params ?? { to: "bob@example.com", subject: `Hi ${id}` },
    provenance: over.provenance ?? "agent",
    ...(over.provenance_detail
      ? { provenance_detail: over.provenance_detail }
      : {}),
    ...(over.hold_for_review ? { hold_for_review: over.hold_for_review } : {}),
    kill_switch: false,
    protected_paths: { base_dir: "/work", home_dir: "/home/e2e", paths: [] },
    ...over.raw,
  });
  expect(res.status).toBe(200);
  return res.body as { id: string; execute_at?: string };
}

/**
 * Replaces the browser's push subscription with a fake one on `endpoint` (nothing reaches a real
 * push service), and keeps what the page asked for, and whether it unsubscribed, on `window`.
 */
export async function fakePush(page: Page, endpoint: string) {
  await page.addInitScript((endpoint) => {
    const w = window as unknown as {
      subscribed?: { userVisibleOnly: boolean; key: number[] };
      unsubscribed?: boolean;
    };
    // Kept across reloads, as the browser keeps a real one (the "gone" test sets it too).
    const KEPT = "fake-push-subscription";
    const fake = {
      endpoint,
      unsubscribe: () => {
        w.unsubscribed = true;
        sessionStorage.removeItem(KEPT);
        return Promise.resolve(true);
      },
    };
    PushManager.prototype.subscribe = function (options) {
      w.subscribed = {
        userVisibleOnly: options?.userVisibleOnly === true,
        key: Array.from(
          new Uint8Array(options?.applicationServerKey as ArrayBuffer),
        ),
      };
      sessionStorage.setItem(KEPT, "1");
      return Promise.resolve(fake as unknown as PushSubscription);
    };
    PushManager.prototype.getSubscription = function () {
      return Promise.resolve(
        sessionStorage.getItem(KEPT)
          ? (fake as unknown as PushSubscription)
          : null,
      );
    };
  }, endpoint);
}

/** Notifications denied for the app's origin, in this page's own browser context. */
export async function blockNotifications(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  // Without the context id, CDP sets it for Chromium's default context, not this test's.
  const { targetInfo } = await cdp.send("Target.getTargetInfo");
  await cdp.send("Browser.setPermission", {
    permission: { name: "notifications" },
    setting: "denied",
    origin: new URL(page.url()).origin,
    ...(targetInfo.browserContextId
      ? { browserContextId: targetInfo.browserContextId }
      : {}),
  });
}
