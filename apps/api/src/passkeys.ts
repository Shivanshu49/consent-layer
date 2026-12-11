/**
 * `pnpm consent:passkeys list | remove <id>`: the approvals app's passkeys, from the terminal,
 * with the approver key. Removing (`revoke` is the same) deletes that passkey, with a phone's
 * device key and its notifications, and ends every session.
 */
import { pathToFileURL } from "node:url";
import {
  approverSecretFile,
  forTerminal,
  readKeyFile,
} from "@consent-layer/core";
import { z } from "zod";
import { approverClient } from "./approver-client.js";
import { cliEnv } from "./cli-env.js";
import { type Passkey, PasskeySchema } from "./enroll.js";

interface Connection {
  apiUrl: string;
  approverSecret: Buffer;
}

const Revoked = z.object({
  passkey: z
    .object({ id: z.string(), channel: z.enum(["desktop", "phone"]) })
    .loose(),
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

/** A device key's fingerprint as the list shows it: its first 16 hex characters, in fours. */
const deviceKeyShown = (fingerprint: string | null) =>
  fingerprint ? (fingerprint.slice(0, 16).match(/.{4}/g) ?? []).join(" ") : "-";

/**
 * One line per passkey: id, state, provider, AAGUID, channel and device key, when it was added
 * (fields made safe to print).
 */
export function formatPasskeys(passkeys: Passkey[]): string[] {
  if (passkeys.length === 0) return ["No passkeys."];
  return passkeys.map(
    (p) =>
      `${forTerminal(p.id, 64)}  ${p.activated_at ? "active " : "WAITING"}  ${forTerminal(p.provider)}  ${forTerminal(p.aaguid ?? "no AAGUID")}  ${p.channel}  ${deviceKeyShown(p.device_key)}  added ${p.created_at ? new Date(p.created_at).toLocaleString() : "unknown"}`,
  );
}

/** `list`, or `remove <id>` (also spelled `revoke`); null for anything else. */
export function passkeyCommand(
  argv: readonly string[],
): { command: "list" } | { command: "remove"; id: string } | null {
  const [command, id] = argv;
  if (command === "list") return { command: "list" };
  if ((command === "remove" || command === "revoke") && id)
    return { command: "remove", id };
  return null;
}

/** What `remove` says it took away. */
export const removedMessage = (
  id: string,
  channel: "desktop" | "phone",
  sessions: number,
) =>
  `Removed passkey ${forTerminal(id, 64)} (${channel})${channel === "phone" ? ", its device key and its notifications," : ""} and ended ${sessions} session(s): sign in again with a passkey you still trust.`;

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const connection = {
    apiUrl: cliEnv(process.env, process.cwd()).apiUrl,
    approverSecret: readKeyFile(
      "CONSENT_APPROVER_SECRET_FILE",
      approverSecretFile(),
    ),
  };
  const parsed = passkeyCommand(process.argv.slice(2));
  const run = async () => {
    if (parsed?.command === "list") {
      for (const line of formatPasskeys(await listPasskeys(connection)))
        console.log(line);
    } else if (parsed?.command === "remove") {
      const { passkey, sessions } = await revokePasskey(connection, parsed.id);
      console.log(removedMessage(parsed.id, passkey.channel, sessions));
    } else {
      console.error("Usage: pnpm consent:passkeys list | remove <id>");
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
