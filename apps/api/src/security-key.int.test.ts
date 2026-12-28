import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Browser } from "../test/browser.js";
import { type TestApi, WEB_ORIGIN, startTestApi } from "../test/harness.js";
import { SoftAuthenticator } from "../test/webauthn.js";
import { listPasskeys } from "./passkeys.js";
import { type Run, enrollSecurityKey } from "./security-key.js";

let t: TestApi;
beforeAll(async () => {
  t = await startTestApi();
});
afterAll(() => t.close());
beforeEach(() => t.reset());

const LISTED =
  "/dev/hidraw5: vendor=0x1050, product=0x0407 (Yubico YubiKey OTP+FIDO+CCID)\n";
const connection = () => ({
  apiUrl: t.base,
  approverSecret: t.approverSecret,
  serviceSecret: t.env.serviceSecret,
});

/** libfido2's two programs with a software key: the same lines, in the order of their manual. */
function programs(key: SoftAuthenticator, listed = LISTED, status = 0) {
  const calls: { args: string[]; input: string[] }[] = [];
  const run: Run = (program, args, input = "") => {
    if (program === "fido2-token") return { status: 0, stdout: listed };
    const lines = input.split("\n");
    calls.push({ args, input: lines });
    if (status !== 0) return { status, stdout: "" };
    // register() puts the authenticator data last, wrapped in CBOR, as fido2-cred prints it.
    const object = Buffer.from(
      key.register(
        {
          challenge: "",
          user: {
            id: Buffer.from(lines[3] ?? "", "base64").toString("base64url"),
          },
        },
        WEB_ORIGIN,
      ).response.attestationObject,
      "base64url",
    );
    const authData = object.subarray(object.indexOf("hauthData") + 9);
    return {
      status: 0,
      stdout: `${[
        lines[0],
        lines[1],
        "packed",
        authData.toString("base64"),
        key.credentialId.toString("base64"),
        Buffer.from("signature").toString("base64"),
        Buffer.from("certificate").toString("base64"),
      ].join("\n")}\n`,
    };
  };
  return { run, calls };
}
const add = (run: Run, lines: string[] = []) =>
  enrollSecurityKey({
    ...connection(),
    webOrigins: [WEB_ORIGIN],
    print: (line) => lines.push(line),
    run,
  });

describe("consent:enroll --security-key", () => {
  it("adds exactly the key's own passkey, which then signs in", async () => {
    const key = new SoftAuthenticator();
    const { run, calls } = programs(key);
    const lines: string[] = [];
    await add(run, lines);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(["-M", "-r", "-v", "/dev/hidraw5"]);
    expect(calls[0]?.input).toEqual([
      expect.stringMatching(/^[A-Za-z0-9+/]{43}=$/),
      "localhost",
      "owner",
      expect.stringMatching(/^[A-Za-z0-9+/=]+$/),
      "",
    ]);
    expect(lines.join("\n")).toContain("Activated.");
    const browser = new Browser(t.base);
    expect((await browser.signIn(key)).status).toBe(200);
    expect(await listPasskeys(connection())).toMatchObject([
      { channel: "desktop", transports: ["usb"] },
    ]);
  });

  it.each([
    ["no key", "", "No security key found"],
    ["two keys", LISTED + LISTED.replace("5", "6"), "More than one"],
    [
      "a name that is an option",
      LISTED.replace("/dev", "-o/dev"),
      "No security",
    ],
  ])("with %s it asks the API for nothing", async (_, listed, message) => {
    const { run, calls } = programs(new SoftAuthenticator(), listed);
    await expect(add(run)).rejects.toThrow(message);
    expect(calls).toEqual([]);
    expect(
      (await t.sql.query("select from auth_enrollment_codes")).rowCount,
    ).toBe(0);
  });

  it("without the PIN or without its programs, it adds nothing", async () => {
    await expect(
      add(programs(new SoftAuthenticator(), LISTED, 1).run),
    ).rejects.toThrow("fido2-token -S /dev/hidraw5");
    await expect(
      add(() => ({ status: null, stdout: "", missing: true })),
    ).rejects.toThrow("fido2-tools");
    // A key that did not check the PIN.
    await expect(
      add(programs(new SoftAuthenticator("localhost", false)).run),
    ).rejects.toThrow("Nothing was added");
    expect(await listPasskeys(connection())).toEqual([]);
  });
});
