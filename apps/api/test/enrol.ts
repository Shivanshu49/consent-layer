import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  DEVICE_HEADER,
  deviceRequestMessage,
  formatDeviceProof,
  gatewayHash,
  heldParamsMessage,
  pairingCode,
  pairingInput,
  stepUpMessage,
} from "@consent-layer/core";
import { expect } from "vitest";
import { enroll } from "../src/enroll.js";
import { Browser, codeOf } from "./browser.js";
import type { TestApi } from "./harness.js";
import { type AuthenticationOptions, SoftAuthenticator } from "./webauthn.js";

type Method = "GET" | "POST";
/** What POST /step-up answers. */
export interface Challenge {
  id: string;
  options: AuthenticationOptions;
  expires_at: string;
}

/**
 * Enrols `key` the way the user does: the CLI's link, the passkey made in the browser, "yes" in
 * the terminal (activate), then sign in. Returns the signed-in browser.
 */
export async function signedInBrowser(
  t: TestApi,
  key = new SoftAuthenticator(),
  member?: string,
) {
  const browser = new Browser(t.base);
  const { id, url } = await enroll({
    apiUrl: t.base,
    approverSecret: t.approverSecret,
    serviceSecret: t.env.serviceSecret,
    member,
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
export async function pairPhone(
  t: TestApi,
  key = new SoftAuthenticator(),
  member?: string,
) {
  const browser = new Browser(t.base);
  const { id, url } = await enroll({
    apiUrl: t.base,
    approverSecret: t.approverSecret,
    serviceSecret: t.env.serviceSecret,
    phone: true,
    member,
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
  const signWith = (message: string) =>
    sign("sha256", Buffer.from(message), {
      key: pair.privateKey,
      dsaEncoding: "ieee-p1363",
    }).toString("base64url");
  /** The body a request is sent and signed with: none for a GET, `{}` for a POST without one. */
  const bodyOf = (method: Method, body: unknown) =>
    method === "GET" ? undefined : (body ?? {});
  /**
   * The proof's time: the API's clock, but always later than the last one, as the phone's client
   * does. Two identical requests in one millisecond would otherwise be one message, and the
   * second a replay.
   */
  let lastAt = 0;
  const nextAt = () => (lastAt = Math.max(t.clock.now(), lastAt + 1));
  /** The `x-consent-device` header for exactly this request, signed at `at`. */
  const proofHeader = (
    method: Method,
    path: string,
    body?: unknown,
    at = nextAt(),
  ) =>
    formatDeviceProof({
      key: fingerprint,
      at,
      signature: signWith(
        deviceRequestMessage({
          method,
          path,
          body: bodyOf(method, body) ?? null,
          at,
        }),
      ),
    });
  /** A request with its own fresh device proof, as the phone's page sends it. */
  const request = (
    method: Method,
    path: string,
    body?: unknown,
    header = proofHeader(method, path, body),
  ) =>
    browser.fetch(method, path, bodyOf(method, body), {
      headers: { [DEVICE_HEADER]: header },
    });
  /** A step-up challenge for `op` on `target`, asked for with a request proof. */
  const challenge = async (
    op: string,
    target: string,
    content_hash?: string,
  ) => {
    const begun = await request("POST", "/step-up", {
      op,
      target,
      ...(content_hash ? { content_hash } : {}),
    });
    expect(begun.status).toBe(200);
    return begun.body as Challenge;
  };
  /** The proof for a challenge: the passkey's assertion and the device key's signature over it. */
  const answer = (
    begun: Challenge,
    op: string,
    target: string,
    content_hash?: string,
    {
      signed = {},
      device = { fingerprint, sign: signWith },
      authenticator = key,
    }: {
      /** Fields of the signed message to change (a signature over something else). */
      signed?: Partial<Parameters<typeof stepUpMessage>[0]>;
      /** Another device key to sign with. */
      device?: { fingerprint: string; sign: (message: string) => string };
      /** Another authenticator to answer with. */
      authenticator?: SoftAuthenticator;
    } = {},
  ) => ({
    id: begun.id,
    response: authenticator.assert(begun.options, browser.origin),
    device: {
      key: device.fingerprint,
      signature: device.sign(
        stepUpMessage({
          challenge: begun.options.challenge,
          op,
          target,
          content_hash: content_hash ?? null,
          expires_at: begun.expires_at,
          ...signed,
        }),
      ),
    },
  });
  /** The sha256 of `id`'s held params as this phone reads them: what its approval names. */
  const paramsHash = async (id: string) => {
    const read = await request("GET", `/actions/${id}/params`);
    expect(read.status).toBe(200);
    return createHash("sha256")
      .update(heldParamsMessage((read.body as { params?: unknown }).params))
      .digest("hex");
  };
  /**
   * A step-up proof for `op` on `target`, the phone's way: challenge, passkey, device key. An
   * approval names the hash of the params this phone reads, as its page does, unless given one.
   */
  const stepUp = async (
    op: string,
    target: string,
    content_hash?: string,
    options?: Parameters<typeof answer>[4],
  ) => {
    const hash =
      content_hash ?? (op === "approve" ? await paramsHash(target) : undefined);
    return answer(await challenge(op, target, hash), op, target, hash, options);
  };
  const changeGateway = async (id: string, op: "confirm" | "revoke") => {
    const { body } = await browser.fetch("GET", "/gateways");
    const gateway = (body as Parameters<typeof gatewayHash>[0][]).find(
      (g) => g.id === id,
    );
    if (!gateway) throw new Error("Unknown test gateway");
    const content_hash = gatewayHash(gateway);
    return browser.fetch("POST", `/gateways/${id}/${op}`, {
      content_hash,
      step_up: await stepUp(`${op}_gateway`, id, content_hash),
    });
  };
  return {
    browser,
    authenticator: key,
    enrollment: id,
    passkeyId: (activated.body as { id: string }).id,
    request,
    challenge,
    answer,
    stepUp,
    changeGateway,
    paramsHash,
    device: {
      fingerprint,
      publicKey: spki.toString("base64url"),
      sign: signWith,
      proofHeader,
    },
  };
}
