/**
 * `pnpm consent:passkeys list | remove <id>`: the approvals app's passkeys, from the terminal,
 * with the approver key. Removing (`revoke` is the same) deletes that passkey, with a phone's
 * device key and its notifications, and ends every session.
 */
import {
  approverSecretFile,
  serviceSecretFile,
  consentCommand,
  forTerminal,
  isEntry,
  projectDirectory,
  readKeyFile,
} from "@consent-layer/core";
import { z } from "zod";
import { approverClient } from "./approver-client.js";
import { cliEnv } from "./cli-env.js";
import { type Passkey, PasskeySchema } from "./enroll.js";

interface Connection {
  apiUrl: string;
  approverSecret: Buffer;
  serviceSecret: Buffer;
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
      await approverClient(
        c.apiUrl,
        c.approverSecret,
        c.serviceSecret,
      )("GET", "/passkeys"),
    );
}

export async function revokePasskey(
  c: Connection,
  id: string,
): Promise<z.infer<typeof Revoked>> {
  return Revoked.parse(
    await approverClient(
      c.apiUrl,
      c.approverSecret,
      c.serviceSecret,
    )("POST", `/passkeys/${encodeURIComponent(id)}/revoke`),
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
      `${forTerminal(p.id, 64)}  ${p.person === undefined ? "" : `${forTerminal(p.person, 80)}'s  `}${p.activated_at ? "active " : "WAITING"}  ${forTerminal(p.provider)}  ${forTerminal(p.aaguid ?? "no AAGUID")}  ${p.channel}  ${deviceKeyShown(p.device_key)}  added ${p.created_at ? new Date(p.created_at).toLocaleString() : "unknown"}`,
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
  id === "password"
    ? `Removed the password and ended ${sessions} session(s).`
    : `Removed passkey ${forTerminal(id, 64)} (${channel})${channel === "phone" ? ", its device key and its notifications," : ""} and ended ${sessions} session(s): sign in again with a passkey you still trust.`;

/** The terminal command, with its arguments. */
export async function main(argv: string[]): Promise<void> {
  const parsed = passkeyCommand(argv);
  try {
    const connection = {
      apiUrl: cliEnv(process.env, projectDirectory()).apiUrl,
      approverSecret: readKeyFile(
        "CONSENT_APPROVER_SECRET_FILE",
        approverSecretFile(),
      ),
      serviceSecret: readKeyFile(
        "CONSENT_SERVICE_SECRET_FILE",
        serviceSecretFile(),
      ),
    };
    if (parsed?.command === "list") {
      for (const line of formatPasskeys(await listPasskeys(connection)))
        console.log(line);
    } else if (parsed?.command === "remove") {
      const { passkey, sessions } = await revokePasskey(connection, parsed.id);
      console.log(removedMessage(parsed.id, passkey.channel, sessions));
    } else {
      console.error(`Usage: ${consentCommand("passkeys")} list | remove <id>`);
      process.exitCode = 2;
    }
  } catch (err) {
    console.error(
      forTerminal(err instanceof Error ? err.message : "Failed", 500),
    );
    process.exitCode = 1;
  }
}

if (isEntry(import.meta.url)) await main(process.argv.slice(2));
