/**
 * `pnpm consent:enroll [--phone [--light] [--show-link] | --password [--light] | --security-key] [--reset]`: prints a one-time link that adds a passkey to the
 * approvals app, waits for the passkey, shows what it says it is and asks whether to activate it.
 * A new passkey cannot sign in or confirm anything until you say yes here, within ten minutes. It
 * signs with the approver key, so run it from your own shell, never one an agent controls, and open
 * the link in a browser profile no agent controls. `--phone` pairs a phone instead: a QR code of a
 * `/pair` link (`--light` draws it for a light terminal background; the link as text only with
 * `--show-link`), and the code the phone then shows, typed here. `--password` sets a password and an
 * authenticator app instead, for a computer without a passkey manager. `--security-key` adds a USB key
 * without a browser (security-key.ts). `--reset` first removes every
 * passkey, the password and every session (a lost or stolen device).
 */
import { createHash, randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ABORTED_EXIT,
  PromptAborted,
  askLine,
  stopOnCtrlC,
  Ulid,
  approverSecretFile,
  serviceSecretFile,
  consentCommand,
  inPackage,
  forTerminal,
  isEntry,
  parseWebOrigins,
  projectDirectory,
  readKeyFile,
} from "@consent-layer/core";
import { renderUnicodeCompact } from "uqr";
import { z } from "zod";
import { ApiError, approverClient } from "./approver-client.js";
import { NOBODY, memberByEmail } from "./member.js";
import { cliEnv } from "./cli-env.js";
import { knownProvider } from "./passkey-providers.js";
import { base32, totpStep } from "./totp.js";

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
  channel: z.enum(["desktop", "phone"]),
  device_key: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  /** Whose it is, if it is not yours. */
  person: z.string().optional(),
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
  serviceSecret: Buffer;
}

/**
 * Issues the one-time link (after removing every passkey and session, with `reset`); a phone
 * pairing link with `phone`.
 */
export async function enroll({
  apiUrl,
  approverSecret,
  serviceSecret,
  reset = false,
  phone = false,
  member,
}: Connection & {
  reset?: boolean;
  phone?: boolean;
  /** Whose passkey it adds: a member's id. The owner's without it. */
  member?: string | undefined;
}): Promise<
  z.infer<typeof IssuedSchema> & { removed?: z.infer<typeof Removed> }
> {
  const call = approverClient(apiUrl, approverSecret, serviceSecret);
  const removed = reset
    ? Removed.parse(await call("POST", "/enrollments/reset"))
    : undefined;
  return {
    ...IssuedSchema.parse(
      await call("POST", "/enrollments", {
        ...(phone ? { channel: "phone" } : {}),
        ...(member ? { member } : {}),
      }),
    ),
    ...(removed ? { removed } : {}),
  };
}

/**
 * `--password`: makes a password and an authenticator secret here, shows them once, and gives the
 * API the password's hash and the secret only after you typed a right code. True if it is set.
 */
export async function setPassword({
  ask,
  print,
  interactive,
  light = false,
  now = Date.now,
  ...c
}: Connection & {
  ask: (question: string) => Promise<string>;
  print: (line: string) => void;
  interactive: boolean;
  light?: boolean;
  now?: () => number;
}): Promise<boolean> {
  if (!interactive) {
    print("No terminal: nothing was sent. Run this in your own terminal.");
    return false;
  }
  const password = base32(randomBytes(16));
  const secret = randomBytes(20);
  const totp_secret = base32(secret);
  for (const line of [
    "This sets a password for the approvals app, for a computer without a passkey manager. It replaces the one of before. With it, the browser shows and stops actions. It never approves.",
    "",
    "1. Save this password in your password manager. It is not shown again:",
    "",
    `  ${password}`,
    "",
    "2. Scan this with an authenticator app, on your phone if you can:",
    "",
    ...qrLines(
      `otpauth://totp/Consent%20Layer?secret=${totp_secret}&issuer=Consent%20Layer`,
      { light },
    ),
    "",
    `  Without a camera, type this key into the app: ${totp_secret}`,
    "",
  ])
    print(line);
  for (let tries = 3; tries > 0; tries -= 1) {
    const code = (
      await ask("3. Type the 6 digits that the app shows: ")
    ).replace(/\s/g, "");
    if (totpStep(secret, code, now()) === undefined) {
      print(
        "That code is wrong. Look at the app again. If it stays wrong, set the clock of your phone to automatic.",
      );
      continue;
    }
    await approverClient(c.apiUrl, c.approverSecret, c.serviceSecret)(
      "POST",
      "/password",
      {
        password_sha256: createHash("sha256").update(password).digest("hex"),
        totp_secret,
        code,
      },
    );
    print(
      "The password is set. Sign in with it, and with the next code that the app shows.",
    );
    return true;
  }
  print("Nothing was sent, and this password does not work.");
  return false;
}

/**
 * The link the API sent, if it is exactly `<an approvals app origin><path>#<code>` (`/enroll`, or
 * `/pair` for a phone): something else answering on the API's port (started while the API was
 * down) cannot send you to another site, or put escape sequences on your terminal.
 */
export function enrollmentLink(
  url: string,
  origins: readonly string[],
  path: "/enroll" | "/pair" = "/enroll",
  originsFrom: "environment" | ".env" | "default" = "default",
): string {
  let parsed: URL | undefined;
  try {
    parsed = new URL(url);
  } catch {
    // refused below
  }
  // A well-formed link for an origin this terminal doesn't expect: CONSENT_WEB_ORIGINS differs.
  if (
    parsed?.href === url &&
    /^https?:$/.test(parsed.protocol) &&
    !origins.includes(parsed.origin)
  )
    throw new Error(
      `The API sent a link for ${forTerminal(parsed.origin, 100)}, but this terminal expects ${origins.join(" or ")} (CONSENT_WEB_ORIGINS ${originsFrom === "default" ? "is not set here, so the default" : `from ${originsFrom === ".env" ? ".env" : "the environment"}`}), so the link is not shown. ${inPackage ? `Run ${consentCommand("up")} with the CONSENT_WEB_ORIGINS that you want; it saves it. Unset it here` : "Set CONSENT_WEB_ORIGINS to the same value for the API and here (in .env, or exported in both), restart the API"}, then run ${consentCommand("enroll")}${path === "/pair" ? " --phone" : ""} again.`,
    );
  if (
    !parsed ||
    parsed.href !== url ||
    !origins.includes(parsed.origin) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== path ||
    parsed.search !== "" ||
    !/^#[A-Za-z0-9_-]{43}$/.test(parsed.hash)
  )
    throw new Error(
      `The API sent a link that is not ${origins.join(" or ")}${path}#<code>, so it is not shown. If the API has CONSENT_WEB_ORIGINS set, set the same here; otherwise something else may be answering on the API's port.`,
    );
  return url;
}

/** `for 10 minutes (until 17:45)`: how long a link works, in local 24-hour time. */
export function linkLifetime(expiresAt: string, now: number): string {
  const end = new Date(expiresAt);
  if (Number.isNaN(end.getTime())) return `until ${forTerminal(expiresAt)}`;
  const minutes = Math.max(1, Math.round((end.getTime() - now) / 60_000));
  const time = [end.getHours(), end.getMinutes()]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
  return `for ${minutes} minute${minutes === 1 ? "" : "s"} (until ${time})`;
}

/**
 * What consent:enroll prints once it has a link (already checked by enrollmentLink). A phone's
 * link is the QR code only, unless `showLink`: text on screen is easier to copy than a QR code.
 */
export function linkInstructions({
  phone,
  link,
  expiresAt,
  now,
  light = false,
  showLink = false,
}: {
  phone: boolean;
  link: string;
  expiresAt: string;
  now: number;
  light?: boolean;
  showLink?: boolean;
}): string {
  const lifetime = linkLifetime(expiresAt, now);
  const waiting =
    "(Ctrl-C stops waiting, exit code 130; a passkey added meanwhile stays inactive and is deleted after ten minutes)...";
  if (phone)
    return [
      "",
      ...qrLines(link, { light }),
      "",
      ...(showLink ? [`  ${forTerminal(link)}`, ""] : []),
      `Scan this with your phone's camera. Don't open it on this computer. On an iPhone, the page tells you to add Consent Layer to your Home Screen first. It works once, ${lifetime}.`,
      "Your phone saves the passkey in its passkey manager (Google Password Manager on Android, iCloud Keychain on iPhone): make sure it is turned on.",
      `If the camera can't read it and your terminal has a light background, press Ctrl-C and run ${consentCommand("enroll --phone --light")}.`,
      ...(showLink
        ? []
        : [
            `No camera? Press Ctrl-C and run ${consentCommand("enroll --phone --show-link")}, then type the link on your phone.`,
          ]),
      "",
      `Waiting for the phone ${waiting}`,
    ].join("\n");
  return [
    "Your browser saves the passkey in a passkey manager. On Linux, set one up first (Bitwarden, or Google Password Manager signed in to Chrome): without one, Chrome asks only for a security key.",
    "",
    `Open this link in a browser profile no agent controls, to add a passkey. It works once, ${lifetime}:`,
    "",
    `  ${forTerminal(link)}`,
    "",
    `Waiting for the passkey ${waiting}`,
  ].join("\n");
}

/**
 * The pairing link's QR code, two modules per character (half blocks), with the standard 4-module
 * quiet zone. Light modules are drawn by default, which is right on a dark terminal; `light` draws
 * the dark ones instead, for a light background. Each line through forTerminal.
 */
export const qrLines = (
  link: string,
  { light = false }: { light?: boolean } = {},
): string[] =>
  renderUnicodeCompact(link, { border: 4, invert: light })
    .split("\n")
    .map((line) => forTerminal(line));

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
    `  channel     ${p.channel}`,
    ...(recognised(p)
      ? []
      : [
          "",
          "!!! WARNING: Unknown authenticator. If you didn't just see your OS biometric/security-key prompt, answer N. !!!",
          "",
        ]),
    "You should have just approved this with your own device: your OS's fingerprint, face or PIN prompt, your phone, or your security key.",
    ...(p.channel === "phone"
      ? [
          "If your phone shows no code, someone else used the link: press Ctrl-C, and this passkey is deleted within ten minutes.",
        ]
      : [
          "Activate it only if you just created it yourself, in a browser profile no agent controls.",
          "If your browser said the link was used or had expired, someone else used it: answer N.",
        ]),
  ];
}

export const pairingQuestion = "Type the code your phone shows (XXXX XXXX): ";

/** The API's answer to a typed pairing code. */
export type PairingAnswer =
  { ok: true } | { ok: false; message: string; attempts_left: number };

/**
 * Sends a typed pairing code. A 409 is the API's refusal (with the tries left: none means the
 * pairing is cancelled); anything else is an error.
 */
export async function sendPairingCode(
  call: ReturnType<typeof approverClient>,
  id: string,
  typed: string,
): Promise<PairingAnswer> {
  try {
    await call("POST", `/enrollments/${id}/activate`, { pairing_code: typed });
    return { ok: true };
  } catch (err) {
    if (!(err instanceof ApiError) || err.httpStatus !== 409) throw err;
    const left = z
      .object({ attempts_left: z.int().min(0).max(3) })
      .safeParse(err.reply);
    return {
      ok: false,
      message: err.reason ?? "The pairing was refused.",
      attempts_left: left.success ? left.data.attempts_left : 0,
    };
  }
}

/**
 * Asks for the code the phone shows and sends it; asks again while the API allows. It never
 * knows the expected code: the API compares, and cancels the pairing on the third wrong one.
 */
export async function confirmPairing({
  ask,
  print,
  activate,
}: {
  ask: (question: string) => Promise<string>;
  print: (line: string) => void;
  activate: (typed: string) => Promise<PairingAnswer>;
}): Promise<"activated" | "cancelled"> {
  for (;;) {
    const answer = await activate(await ask(pairingQuestion));
    if (answer.ok) return "activated";
    print(answer.message);
    if (answer.attempts_left <= 0) return "cancelled";
  }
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
    "--reset removes every passkey and the password, and ends every session: yours, and those of everybody in your team. For one lost or stolen device, remove only its passkey.",
  );
  const answer = await ask('Type "reset" to go on; anything else stops: ');
  if (answer.trim().toLowerCase() === "reset") return true;
  print("Not reset. Nothing was sent.");
  return false;
}

export type Outcome =
  "activated" | "discarded" | "cancelled" | "removed" | "expired" | "void";

/**
 * Waits for the link's passkey, shows it and asks. Only "y" or "yes" activates a recognised
 * provider's passkey, only "activate" an unknown one; anything else (an empty answer, no
 * terminal) deletes it.
 */
export async function confirmPasskey({
  apiUrl,
  approverSecret,
  serviceSecret,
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
  const call = approverClient(apiUrl, approverSecret, serviceSecret);
  for (;;) {
    const status = Status.parse(await call("GET", `/enrollments/${id}`));
    if (status.status === "waiting") {
      await sleep(pollMs);
      continue;
    }
    if (status.status === "active") return "activated";
    if (status.status !== "registered") return status.status;
    for (const line of describeNewPasskey(status.passkey)) print(line);
    if (status.passkey.channel === "phone")
      return confirmPairing({
        ask,
        print,
        activate: (typed) => sendPairingCode(call, id, typed),
      });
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
  cancelled: "Nothing was paired.",
  removed:
    "That passkey is gone (discarded, expired or reset). Nothing was added.",
  expired: `The link or the ten minutes to activate expired. Nothing was added. Run ${consentCommand("enroll")} again.`,
  void: `This link was cancelled by a reset. Run ${consentCommand("enroll")} again.`,
};

/** The terminal command, with its options. */
export async function main(argv: string[]): Promise<void> {
  // A link was issued: a passkey added with it meanwhile stays inactive until the sweep.
  let issued = false;
  const stopped = () =>
    issued
      ? "Stopped: nothing was sent. A passkey added meanwhile stays inactive and is deleted within ten minutes."
      : "Stopped: nothing was sent.";
  const run = async () => {
    const settings = cliEnv(process.env, projectDirectory());
    const connection = {
      apiUrl: settings.apiUrl,
      approverSecret: readKeyFile(
        "CONSENT_APPROVER_SECRET_FILE",
        approverSecretFile(),
      ),
      serviceSecret: readKeyFile(
        "CONSENT_SERVICE_SECRET_FILE",
        serviceSecretFile(),
      ),
    };
    const chosen = [
      "--phone",
      "--password",
      "--security-key",
      "--reset",
    ].filter(
      (it) =>
        argv.includes(it) && (it !== "--reset" || !argv.includes("--phone")),
    );
    // Whose passkey it adds: a person of the team, by their address.
    const named = argv.indexOf("--member");
    const email = named < 0 ? undefined : (argv[named + 1] ?? "");
    const alone = chosen.find((it) => it !== "--phone");
    if (email !== undefined && (alone || !email.includes("@")))
      throw new Error(
        alone
          ? `${alone} is only for you, not for a person of the team.`
          : `Usage: ${consentCommand("enroll")} [--phone] --member <email>`,
      );
    if (chosen.length > 1)
      throw new Error(
        `${chosen.join(" and ")} do not go together. For a lost device, run ${consentCommand("enroll --reset")} first.`,
      );
    // Before readline takes the terminal: the key's own program asks for its PIN.
    if (argv.includes("--security-key")) {
      if (!process.stdin.isTTY)
        throw new Error(
          "No terminal: nothing was sent. Run this in your own terminal.",
        );
      const { enrollSecurityKey } = await import("./security-key.js");
      await enrollSecurityKey({
        ...connection,
        webOrigins: parseWebOrigins(settings.webOrigins).webOrigins,
        originsFrom: settings.originsFrom,
        print: (line) => console.log(forTerminal(line, 500)),
      });
      return;
    }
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
      const reset = argv.includes("--reset");
      const phone = argv.includes("--phone");
      if (argv.includes("--password")) {
        const set = await setPassword({
          ...connection,
          ask: (q) => askLine(rl, q),
          print: (line) => console.log(line),
          interactive: Boolean(process.stdin.isTTY),
          light: argv.includes("--light"),
        });
        if (!set) process.exitCode = 1;
        return;
      }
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
      const person =
        email === undefined
          ? undefined
          : await memberByEmail(
              approverClient(
                connection.apiUrl,
                connection.approverSecret,
                connection.serviceSecret,
              ),
              email,
            );
      if (email !== undefined && !person)
        throw new Error(`${NOBODY} ${email}.`);
      const { id, url, expires_at, removed } = await enroll({
        ...connection,
        reset,
        phone,
        member: person?.id,
      });
      issued = true;
      const link = enrollmentLink(
        url,
        parseWebOrigins(settings.webOrigins).webOrigins,
        phone ? "/pair" : "/enroll",
        settings.originsFrom,
      );
      if (removed)
        console.log(
          `Removed ${removed.passkeys} passkey(s) and ${removed.sessions} session(s).`,
        );
      if (person)
        console.log(
          `This is for ${forTerminal(person.name, 80)} (${forTerminal(person.email ?? "", 254)}), not for you. Whoever finishes it decides in this person's name, so do it together, on this person's own device.`,
        );
      console.log(
        linkInstructions({
          phone,
          link,
          expiresAt: expires_at,
          now: Date.now(),
          light: argv.includes("--light"),
          showLink: argv.includes("--show-link"),
        }),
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
  await run().catch((err: unknown) => {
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

if (isEntry(import.meta.url)) await main(process.argv.slice(2));
