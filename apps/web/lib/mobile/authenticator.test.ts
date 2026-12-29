import {
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { beforeEach, describe, expect, it } from "vitest";
import { type Vault, createAuthenticator } from "./authenticator";

const ORIGIN = "https://pc.tail1234.ts.net";
const HOST = "pc.tail1234.ts.net";
const challenge = Buffer.from("a challenge of this server").toString(
  "base64url",
);
const CREATE = {
  challenge,
  rp: { id: HOST, name: "Consent Layer" },
  user: { id: "b3duZXI", name: "owner", displayName: "owner" },
  pubKeyCredParams: [
    { type: "public-key", alg: -8 },
    { type: "public-key", alg: -7 },
  ],
};
const GET = { challenge, rpId: HOST, userVerification: "required" };

/** The phone's secure storage: it asks for a finger before each read and each write. */
class FakeVault implements Vault {
  value: string | null = null;
  finger = true;
  asked: string[] = [];
  #ask(prompt: string) {
    this.asked.push(prompt);
    if (!this.finger)
      return Promise.reject(new Error("User canceled the authentication"));
    return Promise.resolve();
  }
  async read(prompt: string) {
    await this.#ask(prompt);
    return this.value;
  }
  async write(value: string, prompt: string) {
    await this.#ask(prompt);
    this.value = value;
  }
}

let vault: FakeVault;
let authenticator: ReturnType<typeof createAuthenticator>;
beforeEach(() => {
  vault = new FakeVault();
  authenticator = createAuthenticator(vault, () => ORIGIN);
});

type Response = Parameters<typeof verifyRegistrationResponse>[0]["response"];
type Assertion = Parameters<typeof verifyAuthenticationResponse>[0]["response"];

async function register() {
  const { verified, registrationInfo } = await verifyRegistrationResponse({
    response: (await authenticator.create(CREATE)) as Response,
    expectedChallenge: challenge,
    expectedOrigin: ORIGIN,
    expectedRPID: HOST,
    requireUserVerification: true,
  });
  expect(verified).toBe(true);
  return registrationInfo!;
}

describe("the mobile app's passkey", () => {
  it("registers and signs in, as the API's WebAuthn library checks it", async () => {
    const info = await register();
    expect(info).toMatchObject({
      fmt: "none",
      aaguid: "7dc48d37-cf8a-48b5-9b10-ef2f38ac7ab7",
      userVerified: true,
      credentialDeviceType: "singleDevice",
      credentialBackedUp: false,
    });
    const response = (await authenticator.get(GET)) as Assertion;
    expect(response.response.userHandle).toBe("b3duZXI");
    const check = (over: object = {}) =>
      verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: ORIGIN,
        expectedRPID: HOST,
        requireUserVerification: true,
        credential: info.credential,
        ...over,
      });
    expect((await check()).verified).toBe(true);
    await expect(check({ expectedChallenge: "b3RoZXI" })).rejects.toThrow();
  });

  it("asks for the finger once for each use, and says for what", async () => {
    await register();
    vault.asked = [];
    authenticator.prompt = "Approve gmail.send";
    await authenticator.get(GET);
    await authenticator.get(GET);
    expect(vault.asked).toEqual(["Approve gmail.send", "Approve gmail.send"]);
  });

  it("signs nothing without the finger", async () => {
    await register();
    vault.finger = false;
    await expect(authenticator.get(GET)).rejects.toMatchObject({
      name: "NotAllowedError",
    });
    vault = new FakeVault();
    vault.finger = false;
    authenticator = createAuthenticator(vault, () => ORIGIN);
    await expect(authenticator.create(CREATE)).rejects.toMatchObject({
      name: "NotAllowedError",
    });
    expect(vault.value).toBeNull();
  });

  it("says that the passkey is gone after a new finger was added on the phone", async () => {
    await register();
    vault.value = null;
    await expect(authenticator.get(GET)).rejects.toMatchObject({
      name: "PasskeyGone",
    });
  });

  it("answers only for the address that it was paired with", async () => {
    await expect(
      authenticator.create({ ...CREATE, rp: { id: "evil.example", name: "" } }),
    ).rejects.toMatchObject({ name: "SecurityError" });
    await register();
    vault.asked = [];
    await expect(
      authenticator.get({ ...GET, rpId: "ts.net" }),
    ).rejects.toMatchObject({ name: "SecurityError" });
    expect(vault.asked).toEqual([]);
    // Paired with another computer since: the old passkey is not for it.
    const other = createAuthenticator(vault, () => "https://other.ts.net");
    await expect(
      other.get({ ...GET, rpId: "other.ts.net" }),
    ).rejects.toMatchObject({ name: "SecurityError" });
  });

  it("does not answer for another passkey", async () => {
    await register();
    await expect(
      authenticator.get({
        ...GET,
        allowCredentials: [{ type: "public-key", id: "b3RoZXI" }],
      }),
    ).rejects.toMatchObject({ name: "NotAllowedError" });
  });

  it("refuses what it cannot read, and a kind of key that it does not have", async () => {
    for (const options of [null, {}, { ...CREATE, challenge: 7 }])
      await expect(authenticator.create(options)).rejects.toThrow();
    await expect(
      authenticator.create({
        ...CREATE,
        pubKeyCredParams: [{ type: "public-key", alg: -257 }],
      }),
    ).rejects.toMatchObject({ name: "NotSupportedError" });
    vault.value = "{}";
    await expect(authenticator.get(GET)).rejects.toThrow();
  });
});
