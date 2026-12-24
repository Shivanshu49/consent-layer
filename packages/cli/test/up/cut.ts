import assert from "node:assert/strict";
import { createHash, createHmac, pbkdf2Sync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  KIND,
  command,
  engine,
  env,
  home,
  keys,
  named,
  orphans,
  rows,
  typed,
  until,
} from "./harness.ts";

/**
 * Loaded into the command with NODE_OPTIONS. It writes down every program that the command starts,
 * and numbers what changes something: engine commands when they end, and files that get their place
 * or go. After number CUT_AT it kills the command.
 */
const PRELOAD = `
import cp from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { CUT_AT, CUT_LOG } = process.env;
const { appendFileSync, existsSync, fstatSync } = fs;
let n = 0;
const did = (what) => {
  appendFileSync(CUT_LOG, ++n + " " + what + "\\n");
  if (n === Number(CUT_AT)) process.kill(process.pid, "SIGKILL");
};
const changes = ([first, second, ...rest]) =>
  /^(?:create|start|stop|kill|rm|unpause)$/.test(first) ||
  (first === "run" && ![second, ...rest].some((it) => /^--name=.*-check$/.test(it))) ||
  (/^(?:volume|network)$/.test(first) && /^(?:create|rm)$/.test(second)) ||
  (first === "exec" && (second === "--interactive" || /dd of=/.test(rest.at(-1))));
const { spawn } = cp;
cp.spawn = (file, args, options) => {
  appendFileSync(CUT_LOG + ".programs", JSON.stringify([file, args, options.env]) + "\\n");
  const child = spawn(file, args, options);
  if (/docker|podman/.test(file) && changes(args))
    child.on("close", () => did(args.filter((it) => !/^--(?:e?nv|label|mount|security)/.test(it)).join(" ").slice(0, 120)));
  return child;
};
for (const name of ["renameSync", "linkSync", "rmSync", "unlinkSync"]) {
  const real = fs[name];
  fs[name] = (...args) => {
    const there = existsSync(args[0]);
    const result = real(...args);
    if (there && !/mount-check/.test(args[0])) did(name + " " + args.filter((it) => typeof it === "string").join(" "));
    return result;
  };
}
const { fsyncSync } = fs;
fs.fsyncSync = (fd) => {
  fsyncSync(fd);
  if (fstatSync(fd).isFile()) did("wrote a file");
};
syncBuiltinESMExports();
`;

export interface Cut {
  code: number | null;
  out: string;
  /** What it changed, in order. */
  did: string[];
  /** Every program that it started, with its arguments and environment. */
  programs: string;
}
/** Runs the installed command in a terminal and kills it after its change number `at` (0: never). */
export async function cut(
  answer: string,
  at: number,
  ...args: string[]
): Promise<Cut> {
  const file = join(home, "cut.mjs");
  const log = join(home, "cut.log");
  if (!existsSync(file)) writeFileSync(file, PRELOAD);
  for (const old of [log, `${log}.programs`]) rmSync(old, { force: true });
  const { code, out } = await typed(answer, command, args, undefined, {
    NODE_OPTIONS: `--import=${file}`,
    CUT_AT: String(at),
    CUT_LOG: log,
  });
  const read = (path: string) =>
    existsSync(path) ? readFileSync(path, "utf8") : "";
  const did = rows(read(log));
  if (at) {
    assert.equal(did.length, at, `${did.join("\n")}\n${out}`);
    assert.notEqual(code, 0, out);
    await until("its engine commands to end", () => !orphans());
  }
  return { code, out, did, programs: read(`${log}.programs`) };
}

/** Which of `count` parts of the same test this is: its name ends with a number from 1. */
export const shard = () =>
  Number(/(\d)$/.exec(basename(process.argv[1]!, ".mjs"))?.[1] ?? 1) - 1;

/**
 * This machine can have Docker's command and no Docker that runs. `delete-data` rightly refuses that.
 * Then the tests get a `docker` that says it is Podman, as podman-docker does. Returns how to undo it.
 */
export function withoutStoppedDocker(): () => void {
  // With the command's environment: yours can point `docker` to Podman.
  const server = spawnSync("docker", ["version"], { env });
  if (KIND !== "podman" || server.status === 0) return () => {};
  const dir = join(home, "no-docker");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "docker"), "#!/bin/sh\necho podman\n", { mode: 0o755 }); // prettier-ignore
  const path = env.PATH;
  env.PATH = `${dir}:${path}`;
  return () => (env.PATH = path);
}

export const PASSWORDS = {
  "postgres.password": "migration-database.url",
  "postgres-app.password": "database.url",
  "redis.password": undefined,
} as const;
export type Password = keyof typeof PASSWORDS;
export const ALL = Object.keys(PASSWORDS) as Password[];

export const read = (name: string) =>
  readFileSync(join(keys(), name), "utf8").trim();
/** The role and the database in a URL file. */
export const login = (file: string) => {
  const { username, password, pathname } = new URL(read(file));
  return {
    role: decodeURIComponent(username),
    password: decodeURIComponent(password),
    name: decodeURIComponent(pathname.slice(1)),
  };
};
export const sql = (text: string) => {
  const { role, name } = login("migration-database.url");
  return engine(
    ...["exec", "--user=postgres", named("postgres"), "psql", "-XqAt"],
    ...["-v", "ON_ERROR_STOP=1", "-U", role, "-d", name, "-c", text],
  );
};
/** What Postgres stores for a role (RFC 5803). */
export const stored = (role: string) =>
  sql(`select rolpassword from pg_authid where rolname = '${role}'`);
export function accepts(verifier: string, password: string): boolean {
  const [, count, salt, key] = /^SCRAM-SHA-256\$(\d+):([^$]+)\$([^:]+):/.exec(verifier)!; // prettier-ignore
  const salted = pbkdf2Sync(password, Buffer.from(salt!, "base64"), Number(count), 32, "sha256"); // prettier-ignore
  const client = createHmac("sha256", salted).update("Client Key").digest();
  return createHash("sha256").update(client).digest("base64") === key;
}
const redis = (password: string) =>
  engine(
    ...["exec", `--env=REDISCLI_AUTH=${password}`, named("redis")],
    ...["redis-cli", "--no-auth-warning", "ping"],
  );
/** Whether a server takes this password now. */
export const works = (name: Password, password: string) =>
  name === "redis.password"
    ? redis(password) === "PONG"
    : accepts(stored(login(PASSWORDS[name]).role), password);

/** One password everywhere: in Postgres or Redis, in its file and in its URL. Nothing is left over. */
export function agree() {
  for (const name of ALL) {
    const file = PASSWORDS[name];
    if (file) assert.equal(login(file).password, read(name), name);
    assert.ok(works(name, read(name)), name);
  }
  assert.deepEqual(
    readdirSync(keys()).filter((it) => /\.next|\.tmp|^\./.test(it)),
    [],
  );
}
