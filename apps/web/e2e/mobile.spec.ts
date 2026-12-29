import { expect } from "@playwright/test";
import * as z from "zod/mini";
import {
  KillSwitchResultSchema,
  KillSwitchStatusSchema,
  api,
} from "../lib/api";
import { ActionListSchema } from "../lib/actions";
import { type Vault, createAuthenticator } from "../lib/mobile/authenticator";
import { createKeyStore, installBrowser } from "../lib/mobile/browser";
import { pairWith, readLink } from "../lib/mobile/pairing";
import { signInWithPasskey } from "../lib/passkey";
import {
  confirmPendingKey,
  denyWithPhone,
  paramsHash,
  prepareApproval,
  prepareChange,
  readParams,
} from "../lib/phone-actions";
import {
  approver,
  auditOf,
  clearHeld,
  confirmDelayPolicy,
  phoneLink,
  proposeHeld,
  test,
} from "./helpers";

/**
 * The mobile app's own code (apps/web/lib/mobile, which its screens call) against the real API
 * through the real web app. No browser takes part: this process is the phone.
 */

/** The phone's secure storage and its fingerprint reader. */
class Phone implements Vault {
  finger = true;
  asked: string[] = [];
  #passkey: string | null = null;
  readonly items = new Map<string, string>();
  readonly store = createKeyStore({
    get: (key) => Promise.resolve(this.items.get(key) ?? null),
    set: (key, value) => Promise.resolve(void this.items.set(key, value)),
    remove: (key) => Promise.resolve(void this.items.delete(key)),
  });
  #ask(prompt: string) {
    this.asked.push(prompt);
    return this.finger
      ? Promise.resolve()
      : Promise.reject(new Error("User canceled the authentication"));
  }
  read = (prompt: string) => this.#ask(prompt).then(() => this.#passkey);
  write = (value: string, prompt: string) =>
    this.#ask(prompt).then(() => void (this.#passkey = value));
}

/** React Native keeps the session's cookie, Node does not. */
function keepCookies(): () => void {
  const real = globalThis.fetch;
  const jar = new Map<string, string>();
  globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    if (jar.size)
      headers.set("cookie", [...jar].map((c) => c.join("=")).join("; "));
    const res = await real(input, { ...init, headers });
    for (const line of res.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      if (value) jar.set(name!, value);
      else jar.delete(name!);
    }
    return res;
  };
  return () => (globalThis.fetch = real);
}

const status = async (id: string) =>
  ((await approver("GET", `/actions/${id}`)).body as { status: string }).status;

let undo: (() => void)[] = [];
let passkey = "";
let phone: Phone;
let authenticator: ReturnType<typeof createAuthenticator>;

test.beforeEach(async () => {
  await clearHeld();
  // Before the pairing: a paired phone confirms rules, and the approver key does not.
  await confirmDelayPolicy();
  phone = new Phone();
  const { id, url } = await phoneLink();
  const link = readLink(url, true)!;
  authenticator = createAuthenticator(phone, () => link.origin);
  undo = [
    keepCookies(),
    installBrowser({ origin: () => link.origin, authenticator }),
  ];
  const code = await pairWith(link.code, phone.store)();
  // Before the terminal has the code, the passkey opens nothing.
  await expect(signInWithPasskey()).rejects.toThrow();
  const activated = await approver("POST", `/enrollments/${id}/activate`, {
    pairing_code: code,
  });
  expect(activated).toMatchObject({
    status: 200,
    body: { channel: "phone", provider: "Consent Layer app" },
  });
  passkey = (activated.body as { id: string }).id;
  await signInWithPasskey();
  expect(await confirmPendingKey(phone.store)).toBe(true);
});
test.afterEach(async () => {
  undo.forEach((step) => step());
  await approver("POST", `/passkeys/${passkey}/revoke`);
});

test("approves only with a finger, and only what it showed", async () => {
  const id = await proposeHeld({ agent: "mobile-approve" });
  const waiting = await api(
    "GET",
    "/actions?status=pending_approval",
    ActionListSchema,
  );
  expect(waiting.map((a) => a.id)).toEqual([id]);
  const read = await readParams(id, phone.store);
  if (!read.held) throw new Error("not held");
  const shown = await paramsHash(read.params);

  // The phone lies on a table: a session and the device key are there, a finger is not.
  phone.finger = false;
  await expect(
    (await prepareApproval(id, shown, phone.store)).run(),
  ).rejects.toMatchObject({ name: "NotAllowedError" });
  expect(await status(id)).toBe("pending_approval");
  phone.finger = true;

  const other = await paramsHash({ ...read.params, to: "eve@example.com" });
  await expect(
    (await prepareApproval(id, other, phone.store)).run(),
  ).rejects.toMatchObject({ status: 409 });
  expect(await status(id)).toBe("pending_approval");

  phone.asked = [];
  authenticator.prompt = "Approve mail.send";
  await (await prepareApproval(id, shown, phone.store)).run();
  expect(phone.asked).toEqual(["Approve mail.send"]);
  expect(await status(id)).toBe("executing");
  expect(
    (await auditOf("mobile-approve")).map((e) => e.payload),
  ).toContainEqual(expect.objectContaining({ to: "approved", via: "passkey" }));
});

test("a session without the passkey approves nothing", async () => {
  const id = await proposeHeld({ agent: "mobile-session" });
  await expect(
    api("POST", `/actions/${id}/approve`, z.unknown(), {}),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    api("POST", "/kill-switch", z.unknown(), { on: false }),
  ).rejects.toMatchObject({ status: 403 });
  expect(await status(id)).toBe("pending_approval");
});

test("denies, stops everything with one tap, and starts again with a finger", async () => {
  const denied = await proposeHeld({ agent: "mobile-deny" });
  await denyWithPhone(denied, { store: phone.store });
  expect(await status(denied)).toBe("denied");
  expect((await auditOf("mobile-deny")).at(-1)?.payload).toMatchObject({
    via: "device",
  });

  const id = await proposeHeld({ agent: "mobile-stop" });
  phone.asked = [];
  expect(
    await api("POST", "/kill-switch", KillSwitchResultSchema, { on: true }),
  ).toMatchObject({ kill_switch: true, cancelled: 1 });
  expect(phone.asked).toEqual([]);
  expect(await status(id)).toBe("cancelled");

  const off = () =>
    prepareChange(
      { op: "kill_switch_off", target: "kill-switch" },
      phone.store,
    ).then((change) => change.run());
  phone.finger = false;
  await expect(off()).rejects.toMatchObject({ name: "NotAllowedError" });
  const now = () => api("GET", "/kill-switch", KillSwitchStatusSchema);
  expect((await now()).kill_switch).toBe(true);
  phone.finger = true;
  await off();
  expect((await now()).kill_switch).toBe(false);
});

test("reads the last day in numbers", async () => {
  await proposeHeld({ agent: "mobile-digest" });
  const { DigestSchema } = await import("../lib/mobile/digest");
  const digest = await api("GET", "/digest", DigestSchema);
  expect(digest.waiting).toBe(1);
  expect(digest.top.map((t) => t.action)).toContain("mail.send");
});
