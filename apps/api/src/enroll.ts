/**
 * `pnpm consent:enroll [--reset]`: prints a one-time link that adds a passkey to the approvals
 * app, waits for the passkey, shows what it says it is and asks whether to activate it. A new
 * passkey cannot sign in or confirm anything until you say yes here, within ten minutes. It signs
 * with the approver key, so run it from your own shell, never one an agent controls, and open the
 * link in a browser profile no agent controls. `--reset` first removes every passkey and session
 * (a lost or stolen device).
 */
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  Ulid,
  approverSecretFile,
  forTerminal,
  readKeyFile,
} from "@consent-layer/core";
import { z } from "zod";
import { approverClient } from "./approver-client.js";
import { parseWebOrigins } from "./env.js";
import { knownProvider } from "./passkey-providers.js";
import { ABORTED_EXIT, PromptAborted, askLine, stopOnCtrlC } from "./prompt.js";

export const IssuedSchema = z.object({
  id: Ulid,
  url: z.url(),
  expires_at: z.iso.datetime(),
});
const Removed = z.object({ sessions: z.int(), passkeys: z.int() });
export const PasskeySchema = z.object({
  // Better Auth's ids: a fake API (a process on the port while the API is down) cannot put escape
  // sequences into a path or a line.
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  credential: z.string(),
  name: z.string().nullable(),
  aaguid: z.string().nullable(),
  provider: z.string(),
  device_type: z.string(),
  backed_up: z.boolean(),
  transports: z.array(z.string()),
  created_at: z.string().nullable(),
  activated_at: z.string().nullable(),
});
export type Passkey = z.infer<typeof PasskeySchema>;
const Status = z.discriminatedUnion("status", [
  z.object({ status: z.literal("waiting"), expires_at: z.string() }),
  z.object({
    status: z.literal("registered"),
    activate_by: z.string(),
    passkey: PasskeySchema,
  }),
  z.object({ status: z.literal("active"), passkey: PasskeySchema }),
  z.object({ status: z.enum(["removed", "expired", "void"]) }),
]);

interface Connection {
  apiUrl: string;
  approverSecret: Buffer;
}

/** Issues the one-time link (after removing every passkey and session, with `reset`). */
export async function enroll({
  apiUrl,
  approverSecret,
  reset = false,
}: Connection & { reset?: boolean }): Promise<
  z.infer<typeof IssuedSchema> & { removed?: z.infer<typeof Removed> }
> {
  const call = approverClient(apiUrl, approverSecret);
  const removed = reset
    ? Removed.parse(await call("POST", "/enrollments/reset"))
    : undefined;
  return {
    ...IssuedSchema.parse(await call("POST", "/enrollments")),
    ...(removed ? { removed } : {}),
  };
}

/**
 * The link the API sent, if it is exactly `<an approvals app origin>/enroll#<code>`: something else
 * answering on the API's port (started while the API was down) cannot send you to another site,
 * or put escape sequences on your terminal.
 */
export function enrollmentLink(
  url: string,
  origins: readonly string[],
): string {
  let parsed: URL | undefined;
  try {
    parsed = new URL(url);
  } catch {
    // refused below
  }
  if (
    !parsed ||
    parsed.href !== url ||
    !origins.includes(parsed.origin) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/enroll" ||
    parsed.search !== "" ||
    !/^#[A-Za-z0-9_-]{43}$/.test(parsed.hash)
  )
    throw new Error(
      `The API sent a link that is not ${origins.join(" or ")}/enroll#<code>, so it is not shown. If the API has CONSENT_WEB_ORIGINS set, set the same here; otherwise something else may be answering on the API's port.`,
    );
  return url;
}

const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString() : "unknown";

/**
 * What the terminal shows before asking: what the new passkey says it is, and when it came. Every
 * field the authenticator chose goes through forTerminal: no escape sequence can rewrite or hide
 * a line.
 */
export function describeNewPasskey(p: Passkey): string[] {
  return [
    `A passkey was added with this link at ${when(p.created_at)}:`,
    `  provider    ${forTerminal(p.provider)} (as the authenticator reports it: it can claim anything)`,
    `  AAGUID      ${forTerminal(p.aaguid ?? "none")}`,
    `  kind        ${p.device_type === "multiDevice" ? "synced (multi-device)" : "this device only"}${p.backed_up ? ", backed up" : ""}`,
    `  transports  ${forTerminal(p.transports.join(", ")) || "not reported"}`,
    ...(recognised(p)
      ? []
      : [
          "",
          "!!! WARNING: Unknown authenticator. If you didn't just see your OS biometric/security-key prompt, answer N. !!!",
          "",
        ]),
    "You should have just approved this with your own device: your OS's fingerprint, face or PIN prompt, your phone, or your security key.",
    "Activate it only if you just created it yourself, in a browser profile no agent controls.",
    "If your browser said the link was used or had expired, someone else used it: answer N.",
  ];
}

/** An AAGUID in the built-in table: anything else (none, or one it does not know) is unknown. */
export const recognised = (p: Pick<Passkey, "aaguid">) =>
  knownProvider(p.aaguid) !== undefined;

/** The question: an unknown authenticator has to be activated by typing the word. */
export const activationQuestion = (p: Pick<Passkey, "aaguid">) =>
  recognised(p)
    ? "Activate this passkey? [y/N] "
    : 'Unknown authenticator. Type "activate" to activate it; anything else deletes it: ';

/**
 * Whether `answer` activates the passkey: "y" or "yes" for a recognised provider, only the word
 * "activate" for an unknown one (also accepted for a recognised one). Anything else deletes it.
 */
export function activates(p: Pick<Passkey, "aaguid">, answer: string): boolean {
  const said = answer.trim().toLowerCase();
  if (said === "activate") return true;
  return recognised(p) && (said === "y" || said === "yes");
}

/**
 * `consent:enroll --reset` removes every passkey and ends every session: only on the typed word
 * `reset`, in a terminal. Anything else, or no terminal, sends nothing.
 */
export async function confirmReset({
  ask,
  print,
  interactive,
}: {
  ask: (question: string) => Promise<string>;
  print: (line: string) => void;
  interactive: boolean;
}): Promise<boolean> {
  if (!interactive) {
    print("No terminal: nothing was sent. Run this in your own terminal.");
    return false;
  }
  print(
    "--reset removes every passkey and ends every session, yours included (for a lost or stolen device).",
  );
  const answer = await ask('Type "reset" to go on; anything else stops: ');
  if (answer.trim().toLowerCase() === "reset") return true;
  print("Not reset. Nothing was sent.");
  return false;
}

export type Outcome =
  "activated" | "discarded" | "removed" | "expired" | "void";

/**
 * Waits for the link's passkey, shows it and asks. Only "y" or "yes" activates a recognised
 * provider's passkey, only "activate" an unknown one; anything else (an empty answer, no
 * terminal) deletes it.
 */
export async function confirmPasskey({
  apiUrl,
  approverSecret,
  id,
  ask,
  print,
  pollMs = 1000,
}: Connection & {
  id: string;
  ask: (question: string) => Promise<string>;
  print: (line: string) => void;
  pollMs?: number;
}): Promise<Outcome> {
  const call = approverClient(apiUrl, approverSecret);
  for (;;) {
    const status = Status.parse(await call("GET", `/enrollments/${id}`));
    if (status.status === "waiting") {
      await sleep(pollMs);
      continue;
    }
    if (status.status === "active") return "activated";
    if (status.status !== "registered") return status.status;
    for (const line of describeNewPasskey(status.passkey)) print(line);
    const answer = await ask(activationQuestion(status.passkey));
    if (activates(status.passkey, answer)) {
      await call("POST", `/enrollments/${id}/activate`);
      return "activated";
    }
    await call("POST", `/enrollments/${id}/discard`);
    return "discarded";
  }
}

const SAID: Record<Outcome, string> = {
  activated: "Activated. Sign in to the approvals app with this passkey.",
  discarded: "Discarded: the passkey was deleted and can never be used.",
  removed:
    "That passkey is gone (discarded, expired or reset). Nothing was added.",
  expired:
    "The link or the ten minutes to activate expired. Nothing was added. Run pnpm consent:enroll again.",
  void: "This link was cancelled by a reset. Run pnpm consent:enroll again.",
};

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
  // A link was issued: a passkey added with it meanwhile stays inactive until the sweep.
  let issued = false;
  const stopped = () =>
    issued
      ? "Stopped: nothing was sent. A passkey added meanwhile stays inactive and is deleted within ten minutes."
      : "Stopped: nothing was sent.";
  const run = async () => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    // Ctrl-C works while waiting too, not only at a question (readline holds the terminal).
    stopOnCtrlC(rl, {
      posting: () => false,
      print: () => console.log(`\n${stopped()}`),
      exit: (code) => process.exit(code),
    });
    try {
      const reset = process.argv.includes("--reset");
      if (
        reset &&
        !(await confirmReset({
          ask: (q) => askLine(rl, q),
          print: (line) => console.log(line),
          interactive: Boolean(process.stdin.isTTY),
        }))
      ) {
        process.exitCode = 1;
        return;
      }
      const { id, url, expires_at, removed } = await enroll({
        ...connection,
        reset,
      });
      issued = true;
      const link = enrollmentLink(
        url,
        parseWebOrigins(process.env.CONSENT_WEB_ORIGINS).webOrigins,
      );
      if (removed)
        console.log(
          `Removed ${removed.passkeys} passkey(s) and ${removed.sessions} session(s).`,
        );
      console.log(
        `Open this link in a browser profile no agent controls, to add a passkey. It works once, until ${forTerminal(expires_at)}:\n\n  ${forTerminal(link)}\n\nWaiting for the passkey (Ctrl-C stops waiting, exit code 130; a passkey added meanwhile stays inactive and is deleted after ten minutes)...`,
      );
      const outcome = await confirmPasskey({
        ...connection,
        id,
        // No terminal, no yes: the passkey is discarded.
        ask: (q) =>
          process.stdin.isTTY ? askLine(rl, q) : Promise.resolve(""),
        print: (line) => console.log(line),
      });
      console.log(SAID[outcome]);
      if (outcome !== "activated") process.exitCode = 1;
    } finally {
      rl.close();
    }
  };
  run().catch((err: unknown) => {
    if (err instanceof PromptAborted) {
      console.log(stopped());
      process.exitCode = ABORTED_EXIT;
      return;
    }
    console.error(
      forTerminal(err instanceof Error ? err.message : "Enrolment failed", 500),
    );
    process.exitCode = 1;
  });
}
