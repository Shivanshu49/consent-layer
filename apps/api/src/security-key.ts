import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { consentCommand } from "@consent-layer/core";
import { z } from "zod";
import { ApiError, approverClient } from "./approver-client.js";
import {
  type Passkey,
  PasskeySchema,
  enroll,
  enrollmentLink,
} from "./enroll.js";
import { ref } from "./enrollments.js";

/** Runs one of libfido2's programs. It asks for the PIN on the terminal by itself. */
export type Run = (
  program: "fido2-token" | "fido2-cred",
  args: string[],
  input?: string,
) => { status: number | null; stdout: string; missing?: boolean };

export const runProgram: Run = (program, args, input = "") => {
  const { status, stdout, error } = spawnSync(program, args, {
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "inherit"],
  });
  return { status, stdout: stdout ?? "", missing: error !== undefined };
};

const Options = z.object({
  challenge: z.string(),
  rp: z.object({ id: z.string().regex(/^[^\r\n]+$/) }),
  user: z.object({ id: z.string(), name: z.string().regex(/^[^\r\n]+$/) }),
});
const base64 = z.base64().min(1);

/** The one security key that is plugged in. */
function onlyDevice(run: Run): string {
  const { status, stdout, missing } = run("fido2-token", ["-L"]);
  if (missing)
    throw new Error(
      "The program fido2-token is not there. Install libfido2's tools: the package is fido2-tools (Debian, Ubuntu, Fedora) or libfido2 (Arch, Homebrew).",
    );
  const devices = [...stdout.matchAll(/^([\w/][\w/:.@-]*): vendor=/gm)].map(
    ([, path = ""]) => path,
  );
  if (status !== 0 || devices.length === 0)
    throw new Error("No security key found. Plug it in and try again.");
  if (devices.length > 1)
    throw new Error(
      "More than one security key found. Leave only the one that you want to add.",
    );
  return devices[0]!;
}

/** A WebAuthn registration, made with the key itself, without a browser. */
function register(
  run: Run,
  device: string,
  options: z.infer<typeof Options>,
  origin: string,
) {
  const clientData = Buffer.from(
    JSON.stringify({
      type: "webauthn.create",
      challenge: options.challenge,
      origin,
      crossOrigin: false,
    }),
  );
  // -r: the browser finds it without a name. -v: it asks for the PIN.
  const { status, stdout } = run(
    "fido2-cred",
    ["-M", "-r", "-v", device],
    [
      createHash("sha256").update(clientData).digest("base64"),
      options.rp.id,
      options.user.name,
      Buffer.from(options.user.id, "base64url").toString("base64"),
      "",
    ].join("\n"),
  );
  // Client data hash, relying party, format, authenticator data in CBOR, credential id, signature.
  const [, , , authData, credentialId] = stdout.split("\n");
  const made = z.tuple([base64, base64]).safeParse([authData, credentialId]);
  if (status !== 0 || !made.success)
    throw new Error(
      `The security key made no passkey, and nothing was added. It needs a PIN: fido2-token -S ${device} sets one.`,
    );
  const id = Buffer.from(made.data[1], "base64").toString("base64url");
  return {
    id,
    rawId: id,
    type: "public-key",
    response: {
      clientDataJSON: clientData.toString("base64url"),
      // {"fmt": "none", "attStmt": {}, "authData": <as the key gave it>}
      attestationObject: Buffer.concat([
        Buffer.from("\xa3cfmtdnonegattStmt\xa0hauthData", "latin1"),
        Buffer.from(made.data[0], "base64"),
      ]).toString("base64url"),
      transports: ["usb"],
    },
    clientExtensionResults: {},
  };
}

/**
 * `consent:enroll --security-key`: adds a key as a desktop passkey without a browser. This terminal
 * makes the credential, so it activates exactly that one, and nobody can put another in its place.
 */
export async function enrollSecurityKey({
  webOrigins,
  originsFrom,
  print,
  run = runProgram,
  ...c
}: {
  apiUrl: string;
  approverSecret: Buffer;
  serviceSecret: Buffer;
  webOrigins: readonly string[];
  originsFrom?: "environment" | ".env" | "default";
  print: (line: string) => void;
  run?: Run;
}): Promise<Passkey> {
  const device = onlyDevice(run);
  const call = approverClient(c.apiUrl, c.approverSecret, c.serviceSecret);
  const issued = await enroll(c);
  const link = new URL(
    enrollmentLink(issued.url, webOrigins, "/enroll", originsFrom),
  );
  let cookie = "";
  /**
   * What the enrolment page sends, from here. Nothing in it is secret but the code, and the answer
   * that decides (which passkey the link has now) comes through `call`, which checks its sender.
   */
  const page = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const res = await fetch(`${c.apiUrl.replace(/\/+$/, "")}${path}`, {
      method,
      headers: {
        origin: link.origin,
        "x-consent-csrf": "1",
        ...(cookie ? { cookie } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    cookie = res.headers
      .getSetCookie()
      .map((line) => line.split(";", 1)[0])
      .join("; ");
    if (!res.ok)
      throw new ApiError(
        `The API refused the security key (${res.status}). Nothing was added.`,
        res.status,
      );
    return res.json();
  };
  const { handle } = z
    .object({ handle: z.string() })
    .parse(
      await page("POST", "/enrollments/redeem", { code: link.hash.slice(1) }),
    );
  const options = Options.parse(
    await page(
      "GET",
      `/auth/passkey/generate-register-options?context=${encodeURIComponent(handle)}`,
    ),
  );
  print("Type the PIN of the key if it asks, then touch the key.");
  const response = register(run, device, options, link.origin);
  await page("POST", "/auth/passkey/verify-registration", { response });
  const { passkey } = z
    .object({ passkey: PasskeySchema })
    .parse(await call("GET", `/enrollments/${issued.id}`));
  if (passkey.credential !== ref(response.id)) {
    await call("POST", `/enrollments/${issued.id}/discard`);
    throw new Error(
      "The API has another passkey for this link than the one that your key made. It was deleted.",
    );
  }
  await call("POST", `/enrollments/${issued.id}/activate`);
  print(
    `Activated. Sign in to the approvals app with this security key. To remove it: ${consentCommand("passkeys list")}`,
  );
  return passkey;
}
