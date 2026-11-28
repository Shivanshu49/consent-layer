/**
 * `pnpm consent:passkeys list | revoke <id>`: the approvals app's passkeys, from the terminal,
 * with the approver key. Revoking removes that passkey and ends every session.
 */
import { pathToFileURL } from "node:url";
import {
  approverSecretFile,
  forTerminal,
  readKeyFile,
} from "@consent-layer/core";
import { z } from "zod";
import { approverClient } from "./approver-client.js";
import { type Passkey, PasskeySchema } from "./enroll.js";

interface Connection {
  apiUrl: string;
  approverSecret: Buffer;
}

const Revoked = z.object({
  passkey: z.object({ id: z.string() }).loose(),
  sessions: z.int(),
});

export async function listPasskeys(c: Connection): Promise<Passkey[]> {
  return z
    .array(PasskeySchema)
    .parse(
      await approverClient(c.apiUrl, c.approverSecret)("GET", "/passkeys"),
    );
}

export async function revokePasskey(
  c: Connection,
  id: string,
): Promise<z.infer<typeof Revoked>> {
  return Revoked.parse(
    await approverClient(c.apiUrl, c.approverSecret)(
      "POST",
      `/passkeys/${encodeURIComponent(id)}/revoke`,
    ),
  );
}

/** One line per passkey: id, state, provider, AAGUID, when it was added (fields made safe to print). */
export function formatPasskeys(passkeys: Passkey[]): string[] {
  if (passkeys.length === 0) return ["No passkeys."];
  return passkeys.map(
    (p) =>
      `${forTerminal(p.id, 64)}  ${p.activated_at ? "active " : "WAITING"}  ${forTerminal(p.provider)}  ${forTerminal(p.aaguid ?? "no AAGUID")}  added ${p.created_at ? new Date(p.created_at).toLocaleString() : "unknown"}`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const connection = {
    apiUrl: process.env.CONSENT_API_URL ?? "http://127.0.0.1:3001",
    approverSecret: readKeyFile(
      "CONSENT_APPROVER_SECRET_FILE",
      approverSecretFile(),
    ),
  };
  const [command, id] = process.argv.slice(2);
  const run = async () => {
    if (command === "list") {
      for (const line of formatPasskeys(await listPasskeys(connection)))
        console.log(line);
    } else if (command === "revoke" && id) {
      const { sessions } = await revokePasskey(connection, id);
      console.log(
        `Revoked passkey ${forTerminal(id, 64)} and ended ${sessions} session(s): sign in again with a passkey you still trust.`,
      );
    } else {
      console.error("Usage: pnpm consent:passkeys list | revoke <id>");
      process.exitCode = 2;
    }
  };
  run().catch((err: unknown) => {
    console.error(
      forTerminal(err instanceof Error ? err.message : "Failed", 500),
    );
    process.exitCode = 1;
  });
}
