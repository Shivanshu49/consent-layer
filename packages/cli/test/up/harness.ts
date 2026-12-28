import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { PTY } from "../pack.ts";
import { setTimeout as sleep } from "node:timers/promises";

// The packed package, on a real engine: `node --test --test-force-exit dist/*.mjs`. ENGINE=podman
// uses Podman. Each file has a package of its own with its own stack name, so they can run at the
// same time. Without --test-force-exit, a failure can leave a browser open, and Node waits for it.
export const HERE = import.meta.dirname;
export const KIND = process.env.ENGINE === "podman" ? "podman" : "docker";
const PART = basename(process.argv[1]!, ".mjs");
export const stack = JSON.parse(
  readFileSync(join(HERE, `${PART}.json`), "utf8"),
) as { name: string };
export const TARBALL = join(HERE, `${PART}.tgz`);
const VOLUMES = [
  ...[`${stack.name}_pgdata`, `${stack.name}_redisdata`],
  // Of a backup that was cut off.
  ...[`${stack.name}_backup`, `${stack.name}_restore`],
];
/** What `up` puts next to Postgres's files when the database answers for the first time. */
export const READY = "/var/lib/postgresql/data/consent-layer.ready";
const REAL = ["consent-layer_pgdata", "consent-layer_redisdata"];
/** The packed file of a release has the real name (release.yml). See `guard`. */
const RELEASE = stack.name === "consent-layer";
const OURS = RELEASE ? "consent-layer" : "consent-layer-test-";
export const SERVICES = ["postgres", "redis", "api", "web"];

export function engine(...args: string[]): string {
  const run = spawnSync(KIND, args, { encoding: "utf8" });
  if (run.status !== 0) throw new Error(`${args[0]}: ${run.stderr}`);
  return run.stdout.trim();
}
/** What a container wrote, on both streams. Postgres writes its log to stderr. */
export function logs(id: string): string {
  const { status, stdout, stderr } = spawnSync(KIND, ["logs", id], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (status !== 0) throw new Error(`logs: ${stderr}`);
  return stdout + stderr;
}
export const rows = (text: string) => text.split("\n").filter(Boolean);
/** Every container and volume that is not a test's: the same before and after. */
const others = () => ({
  containers: rows(
    engine("ps", "-a", "--format={{.ID}} {{.Names}} {{.CreatedAt}}"),
  )
    .filter((row) => !row.includes(OURS))
    .sort(),
  volumes: rows(engine("volume", "ls", "--format={{.Name}}"))
    .filter((name) => !name.startsWith(OURS))
    .sort(),
});

/** Nothing below runs unless the package under test has volumes of its own. */
function guard() {
  if (RELEASE) assert.equal(process.env.GITHUB_ACTIONS, "true", "never here");
  else {
    assert.match(stack.name, /^consent-layer-test-[0-9a-f]{6}$/);
    for (const name of VOLUMES) assert.ok(!REAL.includes(name), name);
  }
  const code = spawnSync(
    "tar",
    ["-xzOf", TARBALL, "package/dist/consent-layer.mjs"],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  ).stdout;
  const built = [
    ...code.matchAll(/\bname: "(consent-layer[\w-]*)", images: \{/g),
  ];
  assert.deepEqual(
    built.map((match) => match[1]),
    [stack.name],
  );
}
guard();
// All with this name is removed at the end. So on a machine that has something of it, nothing starts.
if (RELEASE) {
  const there = [
    engine("ps", "-a", "--format={{.Names}}"),
    engine("volume", "ls", "--format={{.Name}}"),
    engine("network", "ls", "--format={{.Name}}"),
    ...[
      ".config/consent-layer",
      ".local/state/consent-layer/consent-layer.lock",
    ]
      .map((path) => join(userInfo().homedir, path))
      .filter((path) => existsSync(path)),
  ].flatMap(rows);
  assert.deepEqual(
    there.filter((name) => name.includes("consent-layer")),
    [],
    "Consent Layer is on this machine",
  );
}
const untouched = others();

// Files that run at the same time have ports of their own: a port is free until its server starts.
const PARTS = readdirSync(HERE)
  .filter((name) => name.endsWith(".tgz"))
  .sort();
const SPAN = Math.floor(12_000 / PARTS.length);
const FIRST = 20_000 + PARTS.indexOf(`${PART}.tgz`) * SPAN;
const given = new Set<number>();
export const freePort = async (): Promise<number> => {
  const port = FIRST + randomInt(SPAN);
  if (given.has(port)) return freePort();
  given.add(port);
  const free = await new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
  return free ? port : freePort();
};

export let home: string;
export let env: NodeJS.ProcessEnv;
export let command: string;
export let apiPort: number;
export const keys = () => join(home, ".config", "consent-layer");

export async function newHome() {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "consent-up-")));
  command = join(keys(), "bin", "consent-layer");
  const kept = ["PATH", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "USER"];
  env = {
    ...Object.fromEntries(kept.map((name) => [name, process.env[name]])),
    HOME: home,
    // Podman keeps its images here.
    XDG_DATA_HOME:
      process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"),
    npm_config_cache: join(home, "cache", "npm"),
    npm_config_update_notifier: "false",
    API_PORT: String((apiPort = await freePort())),
    CONSENT_WEB_ORIGINS: `http://localhost:${await freePort()}`,
  };
}
/** After the first `up`, settings.json has the ports. */
export const later = () => {
  delete env.API_PORT;
  delete env.CONSENT_WEB_ORIGINS;
};

export interface Ended {
  code: number | null;
  out: string;
}
/** Runs a command; `watch` sees each line as it comes and can stop it. */
export function run(
  file: string,
  args: string[],
  watch?: (line: string, kill: (signal: NodeJS.Signals) => void) => void,
  extra: NodeJS.ProcessEnv = {},
): Promise<Ended> {
  // Else `up` takes the default ports: those of your real installation.
  assert.ok(
    env.API_PORT ?? existsSync(join(keys(), "settings.json")),
    "this test has no ports of its own",
  );
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: home,
      env: { ...env, ...extra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let seen = 0;
    const read = (data: Buffer) => {
      out += data.toString();
      const all = out.split("\n");
      for (; seen < all.length - 1; seen++)
        watch?.(all[seen]!, (signal) => child.kill(signal));
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
  });
}
/** As `run`, in a terminal of its own. It types `answer` at the first question that names a word. */
export function typed(
  answer: string,
  file: string,
  args: string[],
  watch?: (line: string, kill: (signal: NodeJS.Signals) => void) => void,
  extra?: NodeJS.ProcessEnv,
): Promise<Ended> {
  let pid = 0;
  return run(
    "python3",
    ["-I", "-c", PTY, answer, file, ...args],
    (text) => {
      const line = text.replace(/\r$/, "");
      const said = /^PID (\d+)$/.exec(line);
      if (said) pid = Number(said[1]);
      else watch?.(line, (signal) => process.kill(pid, signal));
    },
    extra,
  );
}
export const npx = (...args: string[]) =>
  run("npm", [
    "exec",
    "--yes",
    `--package=${TARBALL}`,
    "--",
    "consent-layer",
    ...args,
  ]);
export const cl = (...args: string[]) => run(command, args);
export const firstUp = () => npx("up", "--engine", KIND);

export const ids = () =>
  Object.fromEntries(
    rows(
      engine(
        "ps",
        "--no-trunc",
        `--filter=label=consent-layer.stack=${stack.name}`,
        "--format={{.Names}} {{.ID}}",
      ),
    ).map((row) => row.split(" ") as [string, string]),
  );
/** Postgres and Redis have the names of v0.1.0's compose file. */
export const named = (service: string) =>
  `${stack.name}-${service}${/^(?:postgres|redis)$/.test(service) ? "-1" : ""}`;
export const names = (...services: string[]) => services.map(named).sort();

/** Removes what this test made, by its own name only. */
export function clean() {
  guard();
  const mine = rows(
    engine(
      "ps",
      "-aq",
      "--no-trunc",
      `--filter=label=consent-layer.stack=${stack.name}`,
    ),
  );
  if (mine.length) engine("rm", "-f", ...mine);
  const there = rows(engine("volume", "ls", "--format={{.Name}}"));
  for (const name of VOLUMES)
    if (there.includes(name)) engine("volume", "rm", name);
  const networks = rows(engine("network", "ls", "--format={{.Name}}"));
  // The second one is from the compose file of v0.1.0.
  for (const name of [stack.name, `${stack.name}_default`])
    if (networks.includes(name)) engine("network", "rm", name);
}

let failed = false;
/** What a failed step prints, such as what a browser showed then. */
export const onFailure: (() => unknown)[] = [];
/**
 * The steps build on each other: after a failure the rest says nothing new. Do not await them one by
 * one: Node would run `after` when no step is registered for a moment.
 */
export const step = (
  name: string,
  work: (t: TestContext) => void | Promise<void>,
) =>
  test(name, async (t) => {
    if (failed) return t.skip("an earlier step failed");
    try {
      await work(t);
    } catch (error) {
      failed = true;
      for (const tell of onFailure)
        t.diagnostic(await Promise.resolve().then(tell).then(String, String));
      throw error;
    }
  });
export const until = async (
  what: string,
  check: () => boolean | Promise<boolean>,
  seconds = 60,
) => {
  const end = Date.now() + seconds * 1000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Waited too long: ${what}`);
    await sleep(300);
  }
};

before(newHome);
after(() => {
  clean();
  rmSync(home, { recursive: true, force: true });
  // The one file outside its own home, which has this stack's name.
  rmSync(join(userInfo().homedir, ".local", "state", "consent-layer", `${stack.name}.lock`), { force: true }); // prettier-ignore
  assert.deepEqual(others(), untouched, "something else was changed");
});

/** The package's own file, without npx: this one, or the one of a later `version`. */
export function unpacked(version = ""): string {
  const dir = join(home, `unpacked${version}`);
  const file = join(dir, "package", "dist", "consent-layer.mjs");
  if (existsSync(file)) return file;
  mkdirSync(dir, { recursive: true });
  const tarball = join(HERE, `${PART}${version}.tgz`);
  assert.equal(spawnSync("tar", ["-xzf", tarball, "-C", dir]).status, 0);
  return file;
}

/** The engine commands of a killed `up` go on for a moment. After a power cut they would not. */
export const orphans = () =>
  spawnSync("pgrep", ["-f", `${KIND} .*${stack.name}`]).status === 0;
/** The line that ends each step of a first `up`. */
const STEPS = [
  "Checked ",
  "Installed the command",
  "The key files and settings",
  "All images",
  "Containers can read",
  "The network ",
  "Postgres runs",
  "Redis runs",
  "The database is prepared",
  "The API answers",
  "The approvals app answers",
];
export const interrupt = (signal: "SIGINT" | "SIGKILL") =>
  step(`${signal} after every step: the next up goes on`, async () => {
    for (const end of STEPS) {
      let seen = false;
      // It is installed after the second step. Through npm the signal would come late.
      const installed = STEPS.indexOf(end) > 1;
      const { code, out } = await run(
        installed ? command : process.execPath,
        [...(installed ? [] : [unpacked()]), "up", "--engine", KIND],
        (line, kill) => {
          if (seen || !line.startsWith(`  ok  ${end}`)) return;
          seen = true;
          kill(signal);
        },
      );
      assert.ok(seen, `${end}\n${out}`);
      if (existsSync(join(keys(), "settings.json"))) later();
      // Too late to stop the last step: all is done, and it says so.
      // After its last line, Ctrl-C ends it like any program (null).
      if (
        (code === 0 || (code === null && signal === "SIGINT")) &&
        STEPS.indexOf(end) >= STEPS.length - 2
      ) {
        assert.match(out, /Consent Layer runs\./);
        continue;
      }
      if (signal === "SIGINT") {
        assert.equal(code, 130, out);
        assert.match(out, new RegExp(`Done before that:[^]*\n  ${end}`));
        assert.match(out, /Still running: |Nothing of Consent Layer runs/);
        assert.match(out, /Next: to go on run .*consent-layer up/);
        if (!/Still running: .*the API/.test(out))
          assert.match(out, /only reads run/);
      } else await until("its engine commands to end", () => !orphans(), 60);
    }
    const up = await cl("up");
    assert.equal(up.code, 0, up.out);
    assert.equal((await cl("status")).code, 0);
    assert.deepEqual(
      readdirSync(keys()).filter((name) => name.startsWith(".")),
      [],
    );
  });
