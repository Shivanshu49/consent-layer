/**
 * `pnpm consent:setup`: creates the key directory (chmod 700) and every key and credential file
 * the API, the gateway and `pnpm infra:up` read that is missing, each chmod 600 in the format its
 * reader expects. It never overwrites a file (`--rotate <name>` replaces one), never prints a
 * value, and ends with the doctor's report.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  ABORTED_EXIT,
  PromptAborted,
  askLine,
  approverPublicKey,
  approverPublicKeyFile,
  approverSecretFile,
  auditKeyFile,
  consentCommand,
  credentialFile,
  fileId,
  forwarderSecretFile,
  vapidKeyFile,
  forTerminal,
  isEntry,
  keyDirectory,
  parseKey,
  pathForms,
  projectDirectory,
  readSecretFile,
  serviceSecretFile,
  sessionSecretFile,
} from "@consent-layer/core";
import { z } from "zod";
import { doctor, dotenv, report } from "./doctor.js";
import { newVapidKey, parseVapidKey } from "./web-push.js";

type Env = NodeJS.ProcessEnv;
interface Spec {
  name: string;
  /** `vapid`: a key that must also be a P-256 private key. `public`: approver.key's public half. */
  kind: "key" | "public" | "vapid" | "password" | "url";
  path: (env: Env, home: string) => string;
  /** A URL: the password file it is built from and the variable naming its role. */
  from?: { password: string; user: "POSTGRES_USER" | "CONSENT_DB_APP_USER" };
  /** What else has to change after `--rotate`. */
  rotated: string;
  /** `--rotate` loses what the old one protects, or changes who can approve: you type "rotate" first. */
  confirm?: true;
}

const ALTER = `Postgres keeps the old password: set the new one there too (ALTER ROLE ... PASSWORD, as the owner) or recreate the volume (${consentCommand("down")} -v deletes the data).`;

/** In order: a URL comes after the password it is built from, approver.pub after approver.key. */
export const FILES: readonly Spec[] = [
  { name: "approver.key", kind: "key", path: approverSecretFile, rotated: "approver.pub is replaced with it. Restart the API.", confirm: true },
  { name: "approver.pub", kind: "public", path: approverPublicKeyFile, rotated: "The API takes approvals from the key it was made from only. Restart the API.", confirm: true },
  { name: "service.key", kind: "key", path: serviceSecretFile, rotated: "Restart the API and the gateway." },
  { name: "audit.key", kind: "key", path: auditKeyFile, rotated: "Restart the API. Checkpoints signed with the old key no longer verify.", confirm: true },
  { name: "session.key", kind: "key", path: sessionSecretFile, rotated: "Restart the API. Every browser session ends." },
  { name: "forwarder.key", kind: "key", path: forwarderSecretFile, rotated: "Restart the API and the approvals app." },
  { name: "vapid.key", kind: "vapid", path: vapidKeyFile, rotated: "Restart the API. Each phone must turn notifications on again." },
  { name: "data.key", kind: "key", path: (e, h) => credentialFile("data_key", e, h), rotated: "Restart the API. Actions held now were encrypted with the old key and can no longer run.", confirm: true },
  { name: "postgres.password", kind: "password", path: (e, h) => credentialFile("postgres_password", e, h), rotated: ALTER },
  { name: "postgres-app.password", kind: "password", path: (e, h) => credentialFile("postgres_app_password", e, h), rotated: ALTER },
  { name: "redis.password", kind: "password", path: (e, h) => credentialFile("redis_password", e, h), rotated: `Restart Redis (${consentCommand("down")} && ${consentCommand("up")}) and the API.` },
  { name: "migration-database.url", kind: "url", path: (e, h) => credentialFile("migration_database_url", e, h), from: { password: "postgres.password", user: "POSTGRES_USER" }, rotated: "Restart the API." },
  { name: "database.url", kind: "url", path: (e, h) => credentialFile("database_url", e, h), from: { password: "postgres-app.password", user: "CONSENT_DB_APP_USER" }, rotated: "Restart the API." },
]; // prettier-ignore

/** What `pnpm infra:up` (docker-compose.yml) calls things, from the environment, then `.env`. */
const Names = z.object({
  POSTGRES_USER: z.string().min(1).default("consent"),
  POSTGRES_DB: z.string().min(1).default("consent"),
  CONSENT_DB_APP_USER: z.string().min(1).default("consent_app"),
  POSTGRES_PORT: z.coerce.number().int().min(1).max(65_535).default(5432),
});
type Names = z.infer<typeof Names>;

const PostgresUrl = z.url({ protocol: /^postgres(ql)?$/ });

export interface SetupInput {
  env: Env;
  home: string;
  /** The project whose `.env` is read, if any. */
  cwd: string | undefined;
  /** `--rotate <name>`: replace this one file. */
  rotate?: string;
  /** `up` is about to replace these: what is in them now does not matter. */
  replaced?: readonly string[];
  /** Who you are (process.getuid()); existing files must be yours. */
  uid?: number;
  /** Asks a question; absent when stdin is not a terminal (nothing is then removed). */
  ask?: (question: string) => Promise<string>;
  print: (line: string) => void;
}

const LABEL = { created: "created", kept: "kept   ", fixed: "fixed  ", rotated: "rotated", removed: "removed", problem: "PROBLEM" } as const; // prettier-ignore

/**
 * Temp files writeSecret leaves when setup or `up` is killed mid-write (and the older
 * `<name>.<pid>.tmp`). `<name>.next` is a rotation of the installed command that has begun.
 */
const STALE_TEMP = new RegExp(
  `^\\.?(?:${[...FILES.flatMap((f) => [f.name, `${f.name}.next`]), "settings.json", "delete-data.json"].map((name) => name.replace(/[.]/g, "\\.")).join("|")})\\.\\d+(?:\\.[0-9a-f]{8})?\\.tmp$`,
);

/** Whether a process of yours has this id. One of another user cannot have made your file. */
function yoursRuns(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

function lstat(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/** The file's value, trimmed, or undefined if it is not readable as one. */
function read(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
}

/**
 * Writes a secret, chmod 600, so that no reader ever sees it half-written: into a new temp file in
 * the same directory (`wx`; hidden, so no config can name it), fsync'd, then linked to its name (a
 * new file: fails if one is there, never replacing it) or renamed over it (`replace`, a rotation).
 */
export function writeSecret(path: string, value: string, replace: boolean) {
  const tmp = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
  );
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, `${value}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    if (replace) renameSync(tmp, path);
    else linkSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Whether two paths are one file: the same path, a link (also through a directory, or to a file
 * not there yet), a hard link or another letter case. Opens neither.
 */
function sameFile(a: string, b: string, home: string): boolean {
  const id = fileId(a);
  if (id !== undefined && id === fileId(b)) return true;
  const spec = { base_dir: process.cwd(), home_dir: home, paths: [] };
  const forms = (path: string) =>
    pathForms(path, spec).map((form) => form.toLowerCase());
  const others = new Set(forms(b));
  return forms(a).some((form) => others.has(form));
}

/** The password in a postgres URL file, if it has one (to keep the two files in step). */
function urlPassword(path: string): string | undefined {
  const text = read(path);
  if (!text) return undefined;
  try {
    const password = decodeURIComponent(new URL(text).password);
    return password || undefined;
  } catch {
    return undefined;
  }
}

const buildUrl = (user: string, password: string, n: Names) =>
  `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${n.POSTGRES_PORT}/${encodeURIComponent(n.POSTGRES_DB)}`;

/** Why an existing file's value would be refused by its reader, or undefined if it is fine. */
function invalid(spec: Spec, value: string): string | undefined {
  if (spec.kind === "key")
    try {
      parseKey(spec.name, value);
    } catch (err) {
      return (err as Error).message;
    }
  if (spec.kind === "vapid")
    try {
      parseVapidKey(value);
    } catch {
      return "is not a valid key";
    }
  if (spec.kind === "url" && !PostgresUrl.safeParse(value).success)
    return "is not a postgres:// URL";
  return undefined;
}

/**
 * A directory where a file should be: docker makes one (owned by root) when a bind-mounted file
 * is missing. Removed only if empty and you say yes; true once it is gone.
 */
async function clearDirectory(
  path: string,
  ask: SetupInput["ask"],
  problem: (text: string) => void,
): Promise<boolean> {
  const why = `${path} is a directory, not a file (docker or podman makes one when a file it mounts is missing)`;
  let entries: string[];
  try {
    entries = readdirSync(path);
  } catch {
    entries = ["?"];
  }
  if (entries.length > 0) {
    problem(
      `${why}, and it is not empty: move it away, then run ${consentCommand("setup")} again`,
    );
    return false;
  }
  const answer = ask ? await ask(`${why}. Remove it? [y/N] `) : "";
  if (!/^y(es)?$/i.test(answer.trim())) {
    problem(
      `${why}: remove it (rmdir ${path}), then run ${consentCommand("setup")} again`,
    );
    return false;
  }
  try {
    rmdirSync(path);
    return true;
  } catch (err) {
    problem(`${why}: could not remove it (${(err as Error).message})`);
    return false;
  }
}

/** Creates what is missing; returns how many problems it reported (each says what to do). */
export async function setup(input: SetupInput): Promise<number> {
  const { env, home, rotate } = input;
  if (rotate !== undefined && !FILES.some((f) => f.name === rotate))
    throw new Error(
      `--rotate takes one of: ${FILES.map((f) => f.name).join(", ")}`,
    );
  let problems = 0;
  const say = (label: keyof typeof LABEL, text: string) => {
    if (label === "problem") problems++;
    input.print(`  ${LABEL[label]} ${forTerminal(text, 600)}`);
  };
  const problem = (text: string) => say("problem", text);

  const keyDir = keyDirectory(env, home);
  input.print(forTerminal(`Consent Layer setup: ${keyDir}`, 600));
  // Before anything is written: another file that is an approver file, a lost approver.key, a
  // first approver.pub or a rotation declined, or with no terminal to ask on. Nothing changes.
  const approverKey = approverSecretFile(env, home);
  const approverPub = approverPublicKeyFile(env, home);
  // Where they are, and where they are by default. Setup writes only to the paths in FILES, so
  // checking each of them covers every write.
  const defaults = {
    ...env,
    CONSENT_APPROVER_SECRET_FILE: undefined,
    CONSENT_APPROVER_PUBLIC_KEY_FILE: undefined,
  };
  const approverFiles = [
    { name: "approver.key", path: approverKey },
    { name: "approver.pub", path: approverPub },
    { name: "approver.key", path: approverSecretFile(defaults, home) },
    { name: "approver.pub", path: approverPublicKeyFile(defaults, home) },
  ];
  // Last first, so that approver.key is the one to keep.
  for (const spec of FILES.toReversed()) {
    const path = spec.path(env, home);
    const twin = approverFiles.find(
      (f) => f.name !== spec.name && sameFile(path, f.path, home),
    );
    if (!twin) continue;
    problem(
      `${spec.name} ${path} is the same file as ${twin.name} ${twin.path}: nothing was changed. Keep ${twin.name}, give ${spec.name} its own path or remove that link, then run ${consentCommand("setup")} again`,
    );
    return problems;
  }
  const isFile = (path: string) => {
    const s = lstat(path);
    return s !== undefined && !s.isDirectory();
  };
  // A new approver.key would not match the approver.pub the API trusts.
  const lost = isFile(approverPub) && !isFile(approverKey);
  if (lost && rotate !== "approver.key") {
    problem(
      `approver.key ${approverKey} is ${lstat(approverKey) ? "a directory, not a file" : "missing"}, but approver.pub ${approverPub} is there. Nothing was changed. Restore approver.key from a backup, or, if it is lost, make a new pair: ${consentCommand("setup --rotate approver.key")}`,
    );
    return problems;
  }
  /** Asks for a typed word; without it, or without a terminal, reports why nothing changed. */
  const typed = async (
    word: string,
    what: string,
    needs: string,
    declined: string,
  ) => {
    const answer = await input.ask?.(`Type "${word}" to ${what}: `);
    if (answer?.trim().toLowerCase() === word) return true;
    problem(input.ask ? declined : needs);
    return false;
  };
  const showPair = () =>
    input.print(
      forTerminal(
        `${approverPub} will be made from ${approverKey}${isFile(approverKey) ? "" : " (a new key)"}.`,
        600,
      ),
    );
  // A variable you did not set could make your first approver.pub from someone else's key.
  const moved = [
    "CONSENT_APPROVER_SECRET_FILE",
    "CONSENT_APPROVER_PUBLIC_KEY_FILE",
  ].filter((name) => env[name] !== undefined);
  if (moved.length > 0 && !isFile(approverPub)) {
    showPair();
    if (
      !(await typed(
        "create",
        "make approver.pub (anything else stops)",
        `approver.pub needs a terminal to confirm, because ${moved.join(" and ")} ${moved.length > 1 ? "are" : "is"} set: nothing was changed. Whoever holds that approver.key can approve. Run ${consentCommand("setup")} in a terminal`,
        "approver.pub was not created: nothing was changed",
      ))
    )
      return problems;
  }
  const target = FILES.find((f) => f.name === rotate);
  if (target?.confirm && (lost || isFile(target.path(env, home)))) {
    input.print(forTerminal(`--rotate ${target.name}: ${target.rotated}`, 600));
    if (target.kind === "public") showPair();
    if (
      !(await typed(
        "rotate",
        `replace ${target.name} (anything else keeps it)`,
        `${target.name} needs a terminal to confirm: nothing was changed`,
        `${target.name} was not rotated: nothing was changed`,
      ))
    )
      return problems;
  }
  const uid = input.uid ?? process.getuid?.();
  try {
    const made = mkdirSync(keyDir, { recursive: true, mode: 0o700 });
    const dir = lstatSync(keyDir);
    if (!dir.isDirectory()) throw new Error("not a directory");
    // Docker makes it, owned by root, when it mounts a file from it that is missing.
    if (uid !== undefined && dir.uid !== uid) {
      problem(
        `key directory ${keyDir} is owned by uid ${dir.uid}, not you (uid ${uid}): sudo chown -R "$(id -un)" ${keyDir}, then run ${consentCommand("setup")} again`,
      );
      return problems;
    }
    if (made) say("created", `key directory ${keyDir} (mode 700)`);
    else if ((dir.mode & 0o077) !== 0) {
      chmodSync(keyDir, 0o700);
      say("fixed", `key directory ${keyDir}: now mode 700`);
    }
  } catch (err) {
    problem(`key directory ${keyDir}: ${(err as Error).message}`);
    return problems;
  }
  // ponytail: two setups at once may remove each other's temp file; the loser reports a problem
  // and nothing is half-written. Run one at a time.
  for (const name of readdirSync(keyDir).filter((n) => STALE_TEMP.test(n))) {
    const path = join(keyDir, name);
    const found = lstat(path);
    if (!found?.isFile() || (uid !== undefined && found.uid !== uid)) continue;
    // The number in its name is its process: another setup may be writing it now.
    if (yoursRuns(Number(/\.(\d+)(?:\.[0-9a-f]{8})?\.tmp$/.exec(name)![1])))
      continue;
    rmSync(path, { force: true });
    say("removed", `${path} (a temp file an interrupted setup left)`);
  }

  let fromDotenv = new Map<string, string>();
  const dotenvText =
    input.cwd === undefined ? undefined : read(join(input.cwd, ".env"));
  if (dotenvText !== undefined) fromDotenv = dotenv(dotenvText);
  const names = Names.safeParse(
    Object.fromEntries(
      Object.keys(Names.shape).map((k) => [
        k,
        env[k] || fromDotenv.get(k) || undefined,
      ]),
    ),
  );
  if (!names.success)
    problem(
      `${names.error.issues.map((i) => i.path.join(".")).join(", ")} in the environment or .env is not valid: the database URLs were not built`,
    );

  /** Every key and password now in place, by name (to check that no two are the same). */
  const values = new Map<string, string>();
  /** URLs already given a rotated password. */
  const updated = new Set<string>();
  for (const spec of FILES) {
    if (updated.has(spec.name)) continue;
    const path = spec.path(env, home);
    let found = lstat(path);
    if (found && input.replaced?.includes(spec.name)) continue;
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      if (found?.isDirectory()) {
        if (!(await clearDirectory(path, input.ask, problem))) continue;
        found = undefined;
      }
      // approver.pub follows approver.key: the API refuses every approval while they differ.
      const rotating =
        found !== undefined &&
        (rotate === spec.name ||
          (spec.kind === "public" && rotate === "approver.key"));
      let publicKey: string | undefined;
      if (spec.kind === "public") {
        const approver = values.get("approver.key");
        if (!approver) {
          problem(`${spec.name} ${path}: needs a usable approver.key (above)`);
          continue;
        }
        publicKey = approverPublicKey(
          parseKey("approver.key", approver),
        ).toString("base64");
      }
      if (found && !rotating) {
        // As its reader would: a regular file, yours, chmod 600, not empty; then its format.
        let value: string;
        try {
          value = readSecretFile(spec.name, path, input.uid);
        } catch (err) {
          problem(
            `${(err as Error).message} (or replace it: ${consentCommand("setup --rotate")} ${spec.name})`,
          );
          continue;
        }
        if (publicKey && value !== publicKey) {
          // Maybe swapped: whoever holds the other key could approve. Nothing after it is touched.
          problem(
            `${spec.name} ${path} does not match approver.key, so the API would refuse your approvals and take another key's. If you did not change either file, find out who did. Setup stopped and left both as they are. To rebuild it from approver.key: ${consentCommand("setup --rotate")} ${spec.name}`,
          );
          return problems;
        }
        const why = invalid(spec, value);
        if (why)
          problem(
            `${spec.name} ${path} ${why}. Replace it: ${consentCommand("setup --rotate")} ${spec.name}`,
          );
        else {
          if (spec.kind !== "url") values.set(spec.name, value);
          say("kept", `${spec.name} ${path}`);
        }
        continue;
      }

      let value: string;
      let note = "";
      if (spec.kind === "key") value = randomBytes(32).toString("base64");
      else if (spec.kind === "vapid") value = newVapidKey();
      else if (publicKey) {
        value = publicKey;
        // At its default path it is created without asking, as a new install and an upgrade need:
        // say whose key can approve.
        note = ` (made from ${approverKey})`;
      } else if (spec.kind === "password") {
        // A URL already holding a password (an older .env moved by hand): keep the two in step.
        const url = FILES.find((f) => f.from?.password === spec.name);
        const fromUrl =
          url && !rotating ? urlPassword(url.path(env, home)) : undefined;
        // Someone else's text: never to a path a variable chose, which may be your approver.pub.
        const usual = join(keyDir, spec.name);
        if (fromUrl && path !== usual) {
          problem(
            `${spec.name} ${path}: not created. Setup copies the password in ${url!.name} only to ${usual}. If you did not move this file, unset the variable that names it and find out who set it. If you did, create it yourself (chmod 600), then run ${consentCommand("setup")} again`,
          );
          continue;
        }
        value = fromUrl ?? randomBytes(32).toString("hex");
        if (fromUrl) note = ` (taken from ${url!.name}, so the two match)`;
      } else {
        const password = values.get(spec.from!.password);
        if (!names.success || password === undefined) {
          problem(
            `${spec.name} ${path}: not built, ${spec.from!.password} or the names are not usable (above)`,
          );
          continue;
        }
        value = buildUrl(names.data[spec.from!.user], password, names.data);
      }

      const old = rotating ? read(path) : undefined;
      writeSecret(path, value, rotating);
      if (spec.kind !== "url") values.set(spec.name, value);
      if (!rotating) {
        say("created", `${spec.name} ${path}${note}`);
        continue;
      }
      say("rotated", `${spec.name} ${path}. ${spec.rotated}`);
      // A URL holding the old password gets the new one; anything else (a socket URL) is left.
      const url = FILES.find((f) => f.from?.password === spec.name);
      if (url && old && urlPassword(url.path(env, home)) === old) {
        const next = new URL(read(url.path(env, home))!);
        next.password = encodeURIComponent(value);
        writeSecret(url.path(env, home), next.toString(), true);
        updated.add(url.name);
        say("rotated", `${url.name} ${url.path(env, home)}: the new password`);
      }
    } catch (err) {
      problem(`${spec.name} ${path}: ${(err as Error).message}`);
    }
  }

  // The API refuses two equal keys; equal passwords are as bad.
  const seen = new Map<string, string>();
  for (const [name, value] of values) {
    const twin = seen.get(value);
    if (twin)
      problem(
        `${twin} and ${name} hold the same value: replace one (${consentCommand("setup --rotate")} ${name})`,
      );
    else seen.set(value, name);
  }
  return problems;
}

/** The terminal command, with its arguments. */
export async function main(args: string[]): Promise<void> {
  const rotate = args[0] === "--rotate" ? args[1] : undefined;
  if (args.length > 0 && !(rotate && args.length === 2)) {
    console.error(`Usage: ${consentCommand("setup")} [--rotate <file name>]`);
    process.exitCode = 2;
  } else {
    const ask = process.stdin.isTTY
      ? async (question: string) => {
          const rl = createInterface({
            input: process.stdin,
            output: process.stdout,
          });
          try {
            return await askLine(rl, forTerminal(question, 600));
          } finally {
            rl.close();
          }
        }
      : undefined;
    await setup({
      env: process.env,
      home: homedir(),
      cwd: projectDirectory(),
      ...(process.getuid ? { uid: process.getuid() } : {}),
      ...(rotate ? { rotate } : {}),
      ...(ask ? { ask } : {}),
      print: (line) => console.log(line),
    })
      .then((problems) => {
        console.log(
          problems
            ? `${problems} problem(s). Each says what to do.\n`
            : "Done. No value was printed.\n",
        );
        const { lines } = report(
          doctor({
            env: process.env,
            home: homedir(),
            cwd: projectDirectory(),
            uid: process.getuid?.() ?? -1,
            user: userInfo().username,
          }),
        );
        for (const line of lines) console.log(line);
        process.exitCode = problems ? 1 : 0;
      })
      .catch((err: unknown) => {
        if (err instanceof PromptAborted) {
          console.log("Stopped. Files written so far are kept.");
          process.exitCode = ABORTED_EXIT;
          return;
        }
        console.error(
          forTerminal(err instanceof Error ? err.message : "Setup failed", 500),
        );
        process.exitCode = 1;
      });
  }
}

if (isEntry(import.meta.url)) await main(process.argv.slice(2));
