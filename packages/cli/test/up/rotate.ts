import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { LATER, confirmRules, ok, propose } from "./api.ts";
import {
  ALL,
  PASSWORDS,
  accepts,
  agree,
  cut,
  login,
  read,
  sql,
  stored,
  works,
  type Password,
} from "./cut.ts";
import {
  cl,
  engine,
  firstUp,
  ids,
  keys,
  later,
  logs,
  named,
  stack,
  step,
  typed,
  command,
} from "./harness.ts";

const ROLES = [
  ["postgres.password", "migration-database.url", "consent"],
  ["postgres-app.password", "database.url", "consent_app"],
] as const;
const everyFile = () =>
  ["postgres.password", "postgres-app.password", "redis.password", "database.url", "migration-database.url"].map(read); // prettier-ignore
const put = (name: string, value: string) =>
  writeFileSync(join(keys(), name), value, { mode: 0o600 });
const id = (name: string) => ids()[named(name)];

/** A login from another container on the network, as the API does it. */
function fromOutside(name: Password, password: string): string {
  const url = PASSWORDS[name];
  const args = url
    ? [
        // Else the image makes a volume, and tests that run now look for strange ones.
        "--tmpfs=/var/lib/postgresql/data",
        `--env=PGPASSWORD=${password}`,
        engine("inspect", "--format={{.Image}}", named("postgres")),
        ...["psql", "-XqAt", "-h", "consent-layer-postgres"],
        ...["-U", login(url).role, "-d", login(url).name, "-c", "select 1"],
      ]
    : [
        `--env=REDISCLI_AUTH=${password}`,
        engine("inspect", "--format={{.Image}}", named("redis")),
        ...["redis-cli", "--no-auth-warning", "-h", "consent-layer-redis"],
        "ping",
      ];
  try {
    return engine("run", "--rm", `--network=${stack.name}`, ...args);
  } catch (error) {
    return String(error);
  }
}
/** Not in what it said, in the programs that it started, or in what the engine shows and keeps. */
function nowhere(secrets: string[], ...texts: string[]) {
  const all = Object.values(ids());
  const shown = [
    ...texts,
    engine("inspect", ...all),
    ...all.map(logs),
    // Every command line in Postgres's container, and its server's environment.
    engine("exec", "--user=postgres", named("postgres"), "sh", "-c", "cat /proc/[0-9]*/cmdline /proc/1/environ | tr '\\0' ' '"), // prettier-ignore
  ];
  assert.match(shown.join("\n"), /cluster_name=consent-layer/);
  for (const text of shown)
    for (const secret of secrets) {
      assert.ok(secret.length > 20);
      assert.ok(!text.includes(secret), "a password, or its hash");
    }
}

let held: string;
let delayed: string;
const waiting = async () => {
  for (const [action, status] of [
    [held, "pending_approval"],
    [delayed, "staged"],
  ]) {
    // prettier-ignore
    const it = (await ok("approver", "GET", `/actions/${action}`)) as { status: string }; // prettier-ignore
    assert.equal(it.status, status);
  }
};
void step("up, with one held and one delayed action", async () => {
  const up = await firstUp();
  assert.equal(up.code, 0, up.out);
  later();
  await confirmRules();
  held = (await propose(2)).id;
  delayed = (await propose(2, `one${LATER}`, { undo_window_sec: 3600 })).id;
  await waiting();
  agree();
});

void step(
  "without a terminal, or without the word, nothing changes",
  async () => {
    const before = [ids(), everyFile()];
    for (const name of ALL) {
      const alone = await cl("setup", "--rotate", name);
      assert.equal(alone.code, 1, alone.out);
      assert.match(alone.out, /run it in a terminal/);
      const other = await cut("yes", 0, "setup", "--rotate", name);
      assert.equal(other.code, 1, other.out);
      assert.match(other.out, /You did not confirm it/);
      assert.deepEqual([ids(), everyFile()], before);
      agree();
    }
  },
);

for (const name of ALL)
  void step(
    `a new ${name}: the old one is refused, and the actions wait`,
    async () => {
      const old = read(name);
      const hash = () => PASSWORDS[name] ? [stored(login(PASSWORDS[name]).role)] : []; // prettier-ignore
      const before = hash();
      assert.match(fromOutside(name, old), /^(?:1|PONG)$/);
      const postgres = id("postgres");
      const it = await cut("rotate", 0, "setup", "--rotate", name);
      assert.equal(it.code, 0, it.out);
      const now = read(name);
      assert.notEqual(now, old);
      assert.match(now, /^[0-9a-f]{64}$/);
      assert.match(fromOutside(name, now), /^(?:1|PONG)$/);
      assert.match(fromOutside(name, old), /password authentication failed|WRONGPASS|NOAUTH/); // prettier-ignore
      agree();
      nowhere([old, now, ...before, ...hash()], it.out, it.programs);
      // Only the owner's file is mounted there.
      if (name !== "postgres.password") assert.equal(id("postgres"), postgres);
      await waiting();
      const status = await cl("status");
      assert.equal(status.code, 0, status.out);
      const again = ids();
      const up = await cl("up");
      assert.equal(up.code, 0, up.out);
      assert.deepEqual(ids(), again, "up had nothing to do");
    },
  );

void step("sessions with the old password end", async () => {
  const url = login("database.url");
  engine("run", "--detach", "--rm", "--tmpfs=/var/lib/postgresql/data", `--network=${stack.name}`, `--name=${stack.name}-session`, `--label=consent-layer.stack=${stack.name}-session`, `--env=PGPASSWORD=${url.password}`, engine("inspect", "--format={{.Image}}", named("postgres")), "psql", "-h", "consent-layer-postgres", "-U", url.role, "-d", url.name, "-c", "select pg_sleep(600)"); // prettier-ignore
  const sessions = () =>
    Number(sql("select count(*) from pg_stat_activity where query = 'select pg_sleep(600)'")); // prettier-ignore
  const end = Date.now() + 20_000;
  while (!sessions()) assert.ok(Date.now() < end);
  const it = await cut("rotate", 0, "setup", "--rotate", "postgres-app.password"); // prettier-ignore
  assert.equal(it.code, 0, it.out);
  assert.equal(sessions(), 0);
  agree();
});

void step(
  "a Postgres that does not let it in: nothing changes, no question",
  async () => {
    const before = [ids(), everyFile()];
    const hba = "/var/lib/postgresql/data/pg_hba.conf";
    const change = (from: string, to: string) => {
      engine("exec", "--user=postgres", named("postgres"), "sed", "-i", `/^local/s/${from}$/${to}/`, hba); // prettier-ignore
      engine("exec", "--user=postgres", named("postgres"), "pg_ctl", "reload", "-D", "/var/lib/postgresql/data"); // prettier-ignore
    };
    change("trust", "scram-sha-256");
    const it = await cut("rotate", 0, "setup", "--rotate", "postgres.password");
    change("scram-sha-256", "trust");
    assert.equal(it.code, 1, it.out);
    assert.match(it.out, /Cannot change a password in Postgres: .*password/);
    assert.doesNotMatch(it.out, /Type "rotate"/);
    assert.deepEqual([ids(), everyFile()], before);
    agree();
  },
);

void step(
  "a change that Postgres refuses: no password in its log, and no API on the old one",
  async () => {
    sql(`alter database ${login("database.url").name} set default_transaction_read_only = on`); // prettier-ignore
    const before = [ids(), everyFile()];
    const refused = await cut("rotate", 0, "setup", "--rotate", "postgres-app.password"); // prettier-ignore
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.out, /read-only transaction/);
    assert.doesNotMatch(refused.out + refused.programs, /SCRAM-SHA-256/);
    assert.deepEqual([ids(), everyFile()], before);

    // As if it began before that.
    const next = randomBytes(32).toString("hex");
    put("postgres-app.password.next", next);
    const up = await cut("", 0, "up");
    assert.equal(up.code, 1, up.out);
    assert.match(up.out, /Finishing the rotation of postgres-app\.password/);
    assert.match(up.out, /only reads run/);
    assert.doesNotMatch(up.out + up.programs, /SCRAM-SHA-256/);
    assert.ok(!id("api"));
    assert.match((await cl("status")).out, /rotation of postgres-app\.password did not finish/); // prettier-ignore
    assert.match((await cl("doctor")).out, /rotation of postgres-app\.password did not finish/); // prettier-ignore
    // Postgres does write the statement that failed: with the hash.
    assert.match(logs(named("postgres")), /SCRAM-SHA-256/);
    nowhere([next, read("postgres-app.password")], up.out, up.programs);

    engine("exec", "--user=postgres", "--env=PGOPTIONS=-c default_transaction_read_only=off", named("postgres"), "psql", "-U", login("migration-database.url").role, "-d", login("database.url").name, "-c", `alter database ${login("database.url").name} reset default_transaction_read_only`); // prettier-ignore
    const done = await cl("up");
    assert.equal(done.code, 0, done.out);
    assert.equal(read("postgres-app.password"), next);
    agree();
    await waiting();
  },
);

void step(
  "roles with other passwords: up changes nothing, --rotate repairs both",
  async () => {
    const other = randomBytes(24).toString("hex");
    for (const [, , role] of ROLES)
      sql(`alter role ${role} password '${other}'`);
    const hashes = ROLES.map(([, , role]) => stored(role));
    const files = everyFile();
    engine("rm", "-f", named("api"));
    const up = await cl("up");
    assert.equal(up.code, 1, up.out);
    assert.match(up.out, /does not accept the password that your files have for consent\. .*postgres\.password and migration-database\.url .*setup --rotate postgres\.password\. If this database is not from this installation, stop here\./); // prettier-ignore
    assert.deepEqual(ROLES.map(([, , role]) => stored(role)), hashes); // prettier-ignore
    assert.deepEqual(everyFile(), files);

    const first = await cut("rotate", 0, "setup", "--rotate", "postgres.password"); // prettier-ignore
    assert.equal(first.code, 1, first.out);
    assert.match(first.out, /for consent_app\. .*setup --rotate postgres-app\.password/); // prettier-ignore
    assert.ok(works("postgres.password", read("postgres.password")));
    assert.ok(accepts(stored("consent_app"), other));
    const second = await cut("rotate", 0, "setup", "--rotate", "postgres-app.password"); // prettier-ignore
    assert.equal(second.code, 0, second.out);
    agree();
    await waiting();
  },
);

void step(
  "rotate while everything is stopped, then approve the held action",
  async () => {
    const down = await cl("down");
    assert.equal(down.code, 0, down.out);
    for (const name of ALL) {
      const it = await cut("rotate", 0, "setup", "--rotate", name);
      assert.equal(it.code, 0, it.out);
      agree();
      if (name !== "redis.password") await cl("down");
    }
    await waiting();
    const approved = await typed("approve", command, ["approve", held]);
    assert.equal(approved.code, 0, approved.out);
  },
);
