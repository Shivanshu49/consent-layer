import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { pairingCode, pairingInput } from "@consent-layer/core";
import { expect } from "vitest";
import { enroll } from "../src/enroll.js";
import { Browser, codeOf } from "./browser.js";
import type { TestApi } from "./harness.js";
import { SoftAuthenticator } from "./webauthn.js";

/**
 * Enrols `key` the way the user does: the CLI's link, the passkey made in the browser, "yes" in
 * the terminal (activate), then sign in. Returns the signed-in browser.
 */
export async function signedInBrowser(
  t: TestApi,
  key = new SoftAuthenticator(),
) {
  const browser = new Browser(t.base);
  const { id, url } = await enroll({
    apiUrl: t.base,
    approverSecret: t.env.approverSecret,
  });
  expect((await browser.register(key, codeOf(url))).status).toBe(200);
  expect((await t.user("POST", `/enrollments/${id}/activate`)).status).toBe(
    200,
  );
  expect((await browser.signIn(key)).status).toBe(200);
  return { browser, key, enrollment: id, url };
}

/**
 * Pairs a phone the way the user does: `consent:enroll --phone`, the phone redeems the link with a
 * new P-256 device key, makes its passkey and shows the code, the terminal types it, then the phone
 * signs in. Returns the signed-in "phone" and its device key's signer.
 */
export async function pairPhone(t: TestApi, key = new SoftAuthenticator()) {
  const browser = new Browser(t.base);
  const { id, url } = await enroll({
    apiUrl: t.base,
    approverSecret: t.env.approverSecret,
    phone: true,
  });
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = pair.publicKey.export({ format: "der", type: "spki" });
  const fingerprint = createHash("sha256").update(spki).digest("hex");
  const opened = await browser.fetch("POST", "/enrollments/redeem", {
    code: codeOf(url),
    device_key: spki.toString("base64url"),
  });
  expect(opened.status).toBe(200);
  const { handle, pairing_token } = opened.body as {
    handle: string;
    pairing_token: string;
  };
  expect((await browser.register(key, handle, { raw: true })).status).toBe(200);
  const code = pairingCode(
    createHash("sha256")
      .update(pairingInput({ token: pairing_token, fingerprint }))
      .digest("hex"),
  );
  const activated = await t.user("POST", `/enrollments/${id}/activate`, {
    pairing_code: code,
  });
  expect(activated.status).toBe(200);
  expect((await browser.signIn(key)).status).toBe(200);
  return {
    browser,
    authenticator: key,
    enrollment: id,
    passkeyId: (activated.body as { id: string }).id,
    device: {
      fingerprint,
      publicKey: spki.toString("base64url"),
      sign: (message: string) =>
        sign("sha256", Buffer.from(message), {
          key: pair.privateKey,
          dsaEncoding: "ieee-p1363",
        }).toString("base64url"),
    },
  };
}
