import { createHash, generateKeyPairSync } from "node:crypto";
import {
  normalizePairingCode,
  pairingCode,
  pairingInput,
} from "@consent-layer/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Browser, codeOf } from "../test/browser.js";
import { pairPhone, signedInBrowser } from "../test/enrol.js";
import { type TestApi, startTestApi } from "../test/harness.js";
import { SoftAuthenticator } from "../test/webauthn.js";
import { approverClient } from "./approver-client.js";
import { confirmPairing, enroll, sendPairingCode } from "./enroll.js";
import { ENROLLMENT_REFUSED } from "./enrollments.js";
import { ref } from "./ref.js";

let t: TestApi;
let mark = 0;
beforeAll(async () => {
  t = await startTestApi();
});
afterAll(() => t.close());
beforeEach(async () => {
  await t.reset();
  const { rows } = await t.sql.query<{ seq: string }>(
    "select coalesce(max(seq), 0) as seq from audit_events",
  );
  mark = Number(rows[0]?.seq ?? 0);
});

const sha = (text: string | Buffer) =>
  createHash("sha256").update(text).digest("hex");
const newDevice = () => {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  return { publicKey: spki.toString("base64url"), fingerprint: sha(spki) };
};
const codeFor = (token: string, fingerprint: string) =>
  pairingCode(sha(pairingInput({ token, fingerprint })));
const issue = (phone = true) =>
  enroll({
    apiUrl: t.base,
    approverSecret: t.approverSecret,
    serviceSecret: t.env.serviceSecret,
    phone,
  });
const activate = (id: string, pairing_code?: string) =>
  t.user(
    "POST",
    `/enrollments/${id}/activate`,
    pairing_code === undefined ? undefined : { pairing_code },
  );
async function events(type: string) {
  const { rows } = await t.sql.query<{ payload: Record<string, unknown> }>(
    "select payload from audit_events where seq > $1 and event_type = $2 order by seq",
    [mark, type],
  );
  return rows.map((r) => r.payload);
}
async function enrolment(id: string) {
  const { rows } = await t.sql.query<Record<string, unknown>>(
    "select * from auth_enrollment_codes where id = $1",
    [id],
  );
  return rows[0]!;
}
const passkeyCount = async () =>
  Number(
    (await t.sql.query<{ n: string }>("select count(*) as n from auth_passkey"))
      .rows[0]!.n,
  );

/** A phone that redeemed the link with its own key and made its passkey, not yet activated. */
async function registered() {
  const browser = new Browser(t.base);
  const issued = await issue();
  const device = newDevice();
  const opened = await browser.fetch("POST", "/enrollments/redeem", {
    code: codeOf(issued.url),
    device_key: device.publicKey,
  });
  expect(opened.status).toBe(200);
  const reply = opened.body as {
    handle: string;
    pairing_token: string;
    pairing_expires_at: string;
  };
  const key = new SoftAuthenticator();
  expect(
    (await browser.register(key, reply.handle, { raw: true })).status,
  ).toBe(200);
  return {
    id: issued.id,
    device,
    reply,
    right: codeFor(reply.pairing_token, device.fingerprint),
  };
}

describe("pairing a phone", () => {
  it("gives a /pair link", async () => {
    expect((await issue()).url).toMatch(
      /^http:\/\/localhost:3000\/pair#[\w-]{43}$/,
    );
  });

  it("refuses a phone link redeemed without a device key, and the link still works", async () => {
    const browser = new Browser(t.base);
    const { url } = await issue();
    const refused = await browser.fetch("POST", "/enrollments/redeem", {
      code: codeOf(url),
    });
    expect(refused).toEqual({
      status: 400,
      body: {
        message:
          "This is a phone pairing link. Scan the QR code in your terminal with your phone.",
        code: "PHONE_LINK",
      },
    });
    const junk = await browser.fetch("POST", "/enrollments/redeem", {
      code: codeOf(url),
      device_key: "not a key",
    });
    expect((junk.body as { code: string }).code).toBe("PHONE_LINK");
    const opened = await browser.fetch("POST", "/enrollments/redeem", {
      code: codeOf(url),
      device_key: newDevice().publicKey,
    });
    expect(opened.status).toBe(200);
  });

  it("refuses a desktop link redeemed with a device key, and the link still works", async () => {
    const browser = new Browser(t.base);
    const { url } = await issue(false);
    const refused = await browser.fetch("POST", "/enrollments/redeem", {
      code: codeOf(url),
      device_key: newDevice().publicKey,
    });
    expect(refused.status).toBe(400);
    expect((refused.body as { code: string }).code).toBe("DESKTOP_LINK");
    const opened = await browser.fetch("POST", "/enrollments/redeem", {
      code: codeOf(url),
    });
    expect(opened.status).toBe(200);
    expect(opened.body).not.toHaveProperty("pairing_token");
  });

  it("answers with a one-time pairing token for five minutes, and keeps only the code's hash", async () => {
    const { id, reply, right } = await registered();
    expect(reply.pairing_token).toMatch(/^[\w-]{43}$/);
    expect(Date.parse(reply.pairing_expires_at)).toBe(t.clock.now() + 300_000);
    const row = await enrolment(id);
    expect(row.pairing_code_hash).toBe(sha(normalizePairingCode(right)));
    expect(JSON.stringify(row)).not.toContain(reply.pairing_token);
    const { rows } = await t.sql.query(
      "select payload from audit_events where seq > $1",
      [mark],
    );
    expect(JSON.stringify(rows)).not.toContain(reply.pairing_token);
  });

  it("shows the waiting passkey as a phone, with its key's fingerprint", async () => {
    const { id, device } = await registered();
    const status = await t.user("GET", `/enrollments/${id}`);
    expect(status.body).toMatchObject({
      status: "registered",
      passkey: { channel: "phone", device_key: device.fingerprint },
    });
    // consent:passkeys list says so too, before activation.
    expect((await t.user("GET", "/passkeys")).body).toEqual([
      expect.objectContaining({
        channel: "phone",
        device_key: device.fingerprint,
        activated_at: null,
      }),
    ]);
  });

  it("finishes a terminal approval before activation and refuses one queued behind it", async () => {
    const first = await t.propose();
    const next = await t.propose({ params: { to: "second@example.com" } });
    const { id, right } = await registered();
    const replies = await t.contend(first.id, [
      () => t.approve(first.id),
      () => activate(id, right),
      () => t.approve(next.id),
    ]);
    expect(replies.map((r) => r.status)).toEqual([200, 200, 403]);
    expect((await t.get(next.id)).status).toBe("pending_approval");
  });

  it("needs the code to activate", async () => {
    const { id } = await registered();
    expect((await activate(id)).status).toBe(400);
    expect(await passkeyCount()).toBe(1);
  });

  it("counts a wrong code (one made from the key alone) and keeps the count", async () => {
    const { id, device } = await registered();
    const reply = await activate(id, pairingCode(device.fingerprint));
    expect(reply).toEqual({
      status: 409,
      body: {
        message: "That code doesn't match. Check your phone and type it again.",
        attempts_left: 2,
      },
    });
    expect((await enrolment(id)).pairing_attempts).toBe(1);
  });

  it("cancels the pairing and deletes the passkey on the third wrong code", async () => {
    const { id, right } = await registered();
    expect((await activate(id, "0000-0000")).body).toMatchObject({
      attempts_left: 2,
    });
    expect((await activate(id, "0000-0001")).body).toMatchObject({
      attempts_left: 1,
    });
    const third = await activate(id, "0000-0002");
    expect(third.status).toBe(409);
    expect(third.body).toMatchObject({
      message:
        "Three wrong codes: the pairing was cancelled and the new passkey deleted. Run pnpm consent:enroll --phone again.",
      attempts_left: 0,
    });
    expect(await passkeyCount()).toBe(0);
    expect(await events("auth.passkey.discarded")).toEqual([
      expect.objectContaining({ reason: "pairing code", channel: "phone" }),
    ]);
    // Too late now, even for the right code.
    expect((await activate(id, right)).status).toBe(409);
    expect(await passkeyCount()).toBe(0);
    expect((await t.user("GET", `/enrollments/${id}`)).body).toEqual({
      status: "removed",
    });
  });

  it("deletes the passkey when the code comes after the pairing expired", async () => {
    const { id, right } = await registered();
    t.clock.advance(300_001);
    expect(await activate(id, right)).toEqual({
      status: 409,
      body: {
        message:
          "The pairing code expired, so the new passkey was deleted. Run pnpm consent:enroll --phone again.",
        attempts_left: 0,
      },
    });
    expect(await passkeyCount()).toBe(0);
    expect(await events("auth.passkey.discarded")).toEqual([
      expect.objectContaining({ reason: "pairing expired" }),
    ]);
  });

  it("activates the passkey with its channel and device key on the right code, typed loosely", async () => {
    const { id, device, right } = await registered();
    const typed = right.toLowerCase().replace("-", " ").replace(/0/g, "o");
    const reply = await activate(id, typed);
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({
      channel: "phone",
      device_key: device.fingerprint,
    });
    const { rows } = await t.sql.query(
      "select channel, device_public_key, device_key_fingerprint, activated_at is not null as active from auth_passkey",
    );
    expect(rows).toEqual([
      {
        channel: "phone",
        device_public_key: device.publicKey,
        device_key_fingerprint: device.fingerprint,
        active: true,
      },
    ]);
    expect(await events("auth.passkey.activated")).toEqual([
      expect.objectContaining({
        channel: "phone",
        device: ref(device.fingerprint),
      }),
    ]);
  });

  it.each([
    [
      "with a space, as the phone shows it",
      (code: string) => code.replace("-", " "),
    ],
    ["without spaces", (code: string) => code.replace("-", "")],
  ])("the terminal accepts the code typed %s", async (_, typed) => {
    const { id, right } = await registered();
    const printed: string[] = [];
    const call = approverClient(t.base, t.approverSecret, t.env.serviceSecret);
    const outcome = await confirmPairing({
      ask: () => Promise.resolve(typed(right)),
      print: (line) => printed.push(line),
      activate: (code) => sendPairingCode(call, id, code),
    });
    expect(outcome).toBe("activated");
    expect(printed).toEqual([]);
    const { rows } = await t.sql.query(
      "select activated_at is not null as active from auth_passkey",
    );
    expect(rows).toEqual([{ active: true }]);
  });

  it("lists phones and desktops with what they are", async () => {
    const phone = await pairPhone(t);
    await signedInBrowser(t);
    const list = (await t.user("GET", "/passkeys")).body as {
      channel: string;
      device_key: string | null;
    }[];
    expect(
      list.map(({ channel, device_key }) => ({ channel, device_key })),
    ).toEqual(
      expect.arrayContaining([
        { channel: "phone", device_key: phone.device.fingerprint },
        { channel: "desktop", device_key: null },
      ]),
    );
  });

  it("removes a phone with its device key, and clears its enrolment's key and code hash", async () => {
    const phone = await pairPhone(t);
    const removed = await t.user("POST", `/passkeys/${phone.passkeyId}/revoke`);
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({ passkey: { channel: "phone" } });
    expect(await passkeyCount()).toBe(0);
    const row = await enrolment(phone.enrollment);
    expect(row.device_public_key).toBeNull();
    expect(row.pairing_code_hash).toBeNull();
    expect(await events("auth.passkey.revoked")).toEqual([
      expect.objectContaining({
        channel: "phone",
        device: ref(phone.device.fingerprint),
      }),
    ]);
  });

  it("leaves your phone with nothing when someone else used the link first (Review Focus 3)", async () => {
    const { url } = await issue();
    const first = await new Browser(t.base).fetch(
      "POST",
      "/enrollments/redeem",
      { code: codeOf(url), device_key: newDevice().publicKey },
    );
    expect(first.status).toBe(200);
    const yours = await new Browser(t.base).fetch(
      "POST",
      "/enrollments/redeem",
      { code: codeOf(url), device_key: newDevice().publicKey },
    );
    expect(yours.status).toBe(401);
    expect(yours.body).toMatchObject({ message: ENROLLMENT_REFUSED });
  });

  it("pairs a phone that then signs in (the test helper)", async () => {
    const phone = await pairPhone(t);
    expect(phone.passkeyId).toMatch(/^[\w-]+$/);
    const session = await phone.browser.fetch("GET", "/auth/get-session");
    expect((session.body as { session: unknown } | null)?.session).toBeTruthy();
    const row = await enrolment(phone.enrollment);
    expect(row.device_public_key).toBeNull();
    expect(row.pairing_code_hash).toBeNull();
  });

  it("clears device key and pairing hash when an unactivated enrolment expires on sweep", async () => {
    const { id } = await registered();
    expect((await enrolment(id)).device_public_key).not.toBeNull();
    t.clock.advance(600_001);
    await t.sweep();
    expect(await passkeyCount()).toBe(0);
    const row = await enrolment(id);
    expect(row.device_public_key).toBeNull();
    expect(row.pairing_code_hash).toBeNull();
  });
});
