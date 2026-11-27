/**
 * `pnpm consent:enroll [--reset]`: prints a one-time link that adds a passkey to the approvals
 * app. It signs with the approver key, so run it from your own shell, never one an agent controls.
 * `--reset` first removes every passkey and session (a lost or stolen device).
 */
import { pathToFileURL } from "node:url";
import {
  approverSecretFile,
  readKeyFile,
  signServiceToken,
} from "@consent-layer/core";
import { z } from "zod";

const Issued = z.object({ url: z.url(), expires_at: z.iso.datetime() });
const Removed = z.object({ sessions: z.int(), passkeys: z.int() });

export async function enroll({
  apiUrl,
  approverSecret,
  reset = false,
}: {
  apiUrl: string;
  approverSecret: Buffer;
  reset?: boolean;
}): Promise<{
  url: string;
  expires_at: string;
  removed?: z.infer<typeof Removed>;
}> {
  const post = async (path: string) => {
    const url = `${apiUrl.replace(/\/+$/, "")}${path}`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${signServiceToken(approverSecret, "approver")}`,
      },
    }).catch(() => {
      throw new Error(
        `Cannot reach the Consent Layer API at ${apiUrl}: is it running? (CONSENT_API_URL sets where)`,
      );
    });
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const message = z.object({ message: z.string() }).safeParse(body);
      throw new Error(
        `${path} failed (${res.status})${message.success ? `: ${message.data.message}` : ""}`,
      );
    }
    return body;
  };
  const removed = reset
    ? Removed.parse(await post("/enrollments/reset"))
    : undefined;
  return {
    ...Issued.parse(await post("/enrollments")),
    ...(removed ? { removed } : {}),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  enroll({
    apiUrl: process.env.CONSENT_API_URL ?? "http://127.0.0.1:3001",
    approverSecret: readKeyFile(
      "CONSENT_APPROVER_SECRET_FILE",
      approverSecretFile(),
    ),
    reset: process.argv.includes("--reset"),
  }).then(
    ({ url, expires_at, removed }) => {
      if (removed)
        console.log(
          `Removed ${removed.passkeys} passkey(s) and ${removed.sessions} session(s).`,
        );
      console.log(
        `Open this link in your browser to add a passkey. It works once, until ${expires_at}:\n\n  ${url}\n`,
      );
    },
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : "Enrolment failed");
      process.exitCode = 1;
    },
  );
}
