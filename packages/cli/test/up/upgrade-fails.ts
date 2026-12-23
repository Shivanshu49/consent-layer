import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  renameSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after } from "node:test";
import {
  engine,
  KIND,
  cl,
  env,
  home,
  ids,
  keys,
  named,
  names,
  run,
  stack,
  step,
  typed,
  unpacked,
} from "./harness.ts";
import {
  HELPER,
  OLD_POSTGRES,
  DATABASE,
  PGDATA,
  REDISDATA,
  TAKE_OVER,
  contents,
  dropKept,
  lost,
  newWorks,
  oldWorks,
  snapshot,
  stopOld,
  usedOld,
  type Tables,
} from "./old.ts";

// What can go wrong in the upgrade, and in a later one. Each time the version of before works.

let before: Tables;
let files: string[];
after(async () => {
  await stopOld();
  dropKept();
});
const volumes = () => [contents(PGDATA), contents(REDISDATA)];
const takeOver = (version = "", extra?: NodeJS.ProcessEnv) =>
  typed(TAKE_OVER, process.execPath, [unpacked(version), "up", "--engine", KIND], undefined, extra); // prettier-ignore
const backups = () =>
  existsSync(join(keys(), "backups"))
    ? readdirSync(join(keys(), "backups")).sort()
    : [];

void step("a used v0.1.0", async () => {
  before = await usedOld();
  files = volumes();
});

void step("a password that Postgres does not have", async () => {
  for (const [role, ...changed] of [
    [DATABASE.POSTGRES_USER, "postgres.password", "migration-database.url"],
    [DATABASE.CONSENT_DB_APP_USER, "postgres-app.password", "database.url"],
  ] as const) {
    const old = changed.map((name) => readFileSync(join(keys(), name), "utf8"));
    const put = (change: (text: string) => string) => {
      for (const [i, name] of changed.entries())
        writeFileSync(join(keys(), name), change(old[i]!));
    };
    put((text) => text.replace(old[0]!.trim(), "0".repeat(64)));
    const up = await takeOver();
    put((text) => text);
    assert.equal(up.code, 1, up.out);
    assert.ok(
      up.out.includes(`does not accept the password that your files have for ${role}. That password was not changed. If you have the old one, put it back in ${changed.join(" and ")} `), // prettier-ignore
      up.out,
    );
    assert.match(up.out, /v0\.1\.0 can use it again: run pnpm infra:up/);
    assert.deepEqual(ids(), {});
    assert.deepEqual(volumes(), files);
    assert.deepEqual(backups(), []);
  }
});

void step(
  "a checkpoint log that you moved, without the variable that says where",
  async () => {
    const log = join(keys(), "audit-checkpoints.log");
    const moved = join(home, "moved.log");
    renameSync(log, moved);
    const up = await typed(`${TAKE_OVER}\nno`, process.execPath, [unpacked(), "up", "--engine", KIND]); // prettier-ignore
    assert.equal(up.code, 1, up.out);
    assert.match(up.out, /The database has audit checkpoints, but .* is empty/);
    assert.match(up.out, /CONSENT_AUDIT_ANCHOR_FILE/);
    assert.match(up.out, /v0\.1\.0 can use it again/);
    assert.deepEqual(volumes(), files);
    assert.deepEqual(backups(), []);
    renameSync(moved, log);
  },
);

/** An engine that does something else at one command. `"$real" "$@"` is that command. */
function shim(when: string, then: string): NodeJS.ProcessEnv {
  const dir = join(home, "shim");
  mkdirSync(dir, { recursive: true });
  const real = spawnSync("sh", ["-c", `command -v ${KIND}`], { env, encoding: "utf8" }).stdout.trim(); // prettier-ignore
  writeFileSync(
    join(dir, KIND),
    `#!/bin/sh\nreal=${real}\ncase "$*" in\n${when})\n  ${then}\n  ;;\n*) exec "$real" "$@" ;;\nesac\n`,
    { mode: 0o755 },
  );
  return { PATH: `${dir}:${env.PATH}` };
}

void step("a volume of yours with the name of the copy", async () => {
  const yours = `${stack.name}_backup`;
  engine("volume", "create", yours);
  const inside = (...args: string[]) =>
    engine(...HELPER, `--mount=type=volume,src=${yours},dst=/v`, OLD_POSTGRES, "-c", ...args); // prettier-ignore
  inside("echo mine > /v/PG_VERSION");
  const up = await takeOver();
  assert.equal(up.code, 1, up.out);
  assert.match(up.out, /_backup.* exists/);
  assert.equal(inside("ls -A /v; cat /v/PG_VERSION"), "PG_VERSION\nmine");
  assert.deepEqual(volumes(), files);
  engine("volume", "rm", yours);
});

void step("a backup that lost one row is not a backup", async () => {
  const sql = `alter table audit_events disable trigger user; delete from audit_events where seq = 7`;
  const lose = `"$real" exec ${stack.name}-restore psql -U ${DATABASE.POSTGRES_USER} -d ${DATABASE.POSTGRES_DB} -c '${sql}'`;
  const up = await takeOver(
    "",
    shim("*pg_restore*", `"$real" "$@" && ${lose} >&2`),
  );
  assert.equal(up.code, 1, up.out);
  assert.match(up.out, /The backup is not the same as your data: public\.audit_events has (\d+) rows, and \d+ in the backup/); // prettier-ignore
  assert.deepEqual(ids(), {});
  assert.deepEqual(volumes(), files);
  assert.deepEqual(backups(), []);
});

void step("the disk is full in the middle of the backup", async () => {
  // The dump goes to a device that is always full. Never limit the engine itself: it writes to the
  // database of all your containers. (upgrade-full.ts has a disk that is really full.)
  const full = await takeOver("", shim("*pg_dump*", '"$real" "$@" >/dev/full'));
  assert.equal(full.code, 1, full.out);
  assert.match(full.out, /Cannot write the backup: .*no space left on device/i);
  assert.deepEqual(ids(), {});
  assert.deepEqual(volumes(), files);
  assert.deepEqual(readdirSync(join(keys(), "backups")), []);

  // An engine that says all is well, and wrote only a part.
  const cut = await takeOver("", shim("*pg_dump*", '"$real" "$@" | head -c 9000; exit 0')); // prettier-ignore
  assert.equal(cut.code, 1, cut.out);
  assert.match(cut.out, /Cannot restore the backup, so it is not a good one/);
  assert.deepEqual(volumes(), files);
  assert.deepEqual(readdirSync(join(keys(), "backups")), []);
  await oldWorks(before);
});

void step("v0.1.0 was used between the backup and the start", async () => {
  const image = "docker.io/library/postgres:16-alpine";
  const name = `${stack.name}-intruder`;
  const use = [
    `"$real" "$@"`,
    `{ "$real" run -d --name ${name} --network=none --mount=type=volume,src=${PGDATA},dst=/var/lib/postgresql/data ${image}`,
    `sleep 3`,
    `"$real" stop ${name}`,
    `"$real" rm ${name}; } >&2`,
  ].join(" && ");
  const up = await takeOver("", shim(`"volume rm ${stack.name}_"*`, use));
  assert.equal(up.code, 1, up.out);
  assert.match(up.out, /Something used the database after the backup was made/);
  assert.deepEqual(ids(), {});
  await oldWorks(before);
});

void step("a migration that fails: v0.1.0 has its data back", async () => {
  const made = backups();
  const up = await takeOver(".broken");
  assert.equal(up.code, 1, up.out);
  assert.match(up.out, /Cannot prepare the database: .*division by zero/);
  assert.match(up.out, /v0\.1\.0 can use it again: run pnpm infra:up/);
  const [backup] = backups().filter((name) => !made.includes(name));
  assert.ok(up.out.includes(`The backup from before the change: ${join(keys(), "backups", backup!)}`), up.out); // prettier-ignore
  assert.deepEqual(ids(), {});
  await oldWorks(before);
});

void step("then the upgrade works", async () => {
  const up = await takeOver();
  assert.equal(up.code, 0, up.out);
  await newWorks(before);
});

void step(
  "a later migration that fails: the version of before runs again",
  async () => {
    const now = snapshot();
    const [api, web] = [ids()[named("api")], ids()[named("web")]];
    // Nothing to confirm any more.
    const up = await run(process.execPath, [unpacked(".broken"), "up"]);
    assert.equal(up.code, 1, up.out);
    assert.match(up.out, /Made a backup and checked it/);
    assert.match(up.out, /Cannot prepare the database: .*division by zero/);
    assert.match(up.out, /The database was not changed\. The version of before runs again/); // prettier-ignore
    assert.match(up.out, /Still running: Postgres, Redis, the API, the approvals app/); // prettier-ignore
    assert.deepEqual([ids()[named("api")], ids()[named("web")]], [api, web]);
    assert.equal((await cl("status")).code, 0);
    assert.deepEqual(lost(now, snapshot()), []);
  },
);

void step(
  "a later migration that works, after a backup; three are kept",
  async () => {
    const now = snapshot();
    const made = backups();
    const up = await run(process.execPath, [unpacked(".next"), "up"]);
    assert.equal(up.code, 0, up.out);
    const after = snapshot();
    assert.deepEqual(after.get("public.later")?.length, 1);
    assert.deepEqual(lost(now, after), []);
    assert.equal(backups().length, 3);
    assert.deepEqual(backups().slice(0, 2), made.slice(-2));
    const status = await cl("status");
    assert.equal(status.code, 0, status.out);
    assert.match(status.out, /Backups +3, /);
    // No migration, no backup.
    const again = await cl("up");
    assert.equal(again.code, 0, again.out);
    assert.deepEqual(backups().length, 3);
    assert.doesNotMatch(again.out, /backup/);
  },
);

void step("an older version leaves a newer database alone", async () => {
  const now = snapshot();
  const up = await run(process.execPath, [unpacked(), "up"]);
  assert.equal(up.code, 1, up.out);
  assert.match(up.out, /Cannot check the database: .*newer/);
  assert.match(up.out, /The version of before runs again/);
  assert.deepEqual(Object.keys(ids()).sort(), names("postgres", "redis", "api", "web")); // prettier-ignore
  assert.deepEqual(lost(now, snapshot()), []);
});
