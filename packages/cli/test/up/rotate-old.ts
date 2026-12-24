import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { after } from "node:test";
import { ok } from "./api.ts";
import { ALL, PASSWORDS, agree, cut, read, sql, withoutStoppedDocker } from "./cut.ts"; // prettier-ignore
import {
  KIND,
  cl,
  engine,
  keys,
  rows,
  stack,
  step,
  typed,
  unpacked,
} from "./harness.ts";
import {
  PGDATA,
  REDISDATA,
  TAKE_OVER,
  backToOld,
  consent,
  contents,
  dropKept,
  infraDown,
  infraUp,
  newWorks,
  stopOld,
  useNewKeys,
  usedOld,
  type Tables,
} from "./old.ts";

// The passwords of a database that v0.1.0 made.
const ROLES = ALL.filter((name) => PASSWORDS[name]);
const volumes = () => [contents(PGDATA), contents(REDISDATA)];
const waiting = () =>
  readdirSync(keys()).filter((name) => name.endsWith(".next"));

let before: Tables;
let files: string[];
after(async () => {
  await stopOld();
  dropKept();
});

void step("v0.1.0, with new passwords in its files only", async () => {
  before = await usedOld();
  files = volumes();
  const old = ROLES.map(read);
  for (const name of ROLES) {
    const it = await consent("setup", "--rotate", name);
    assert.equal(it.code, 0, it.out);
  }
  assert.ok(ROLES.every((name, i) => read(name) !== old[i]));
  // `up` changes no password by itself.
  const up = await typed(TAKE_OVER, process.execPath, [unpacked(), "up", "--engine", KIND]); // prettier-ignore
  assert.equal(up.code, 1, up.out);
  assert.match(up.out, /setup --rotate postgres\.password\. If this database is not from this installation, stop here/); // prettier-ignore
  assert.match(up.out, /v0\.1\.0 can use it again/);
  assert.deepEqual(volumes(), files);
  useNewKeys();
});

void step(
  "--rotate repairs one after the other, after a checked backup",
  async () => {
    const first = await cut(`${TAKE_OVER}\nrotate`, 0, "setup", "--rotate", "postgres.password"); // prettier-ignore
    assert.equal(first.code, 1, first.out);
    assert.match(first.out, /setup --rotate postgres-app\.password/);
    assert.deepEqual(waiting(), ["postgres.password.next"]);
    assert.deepEqual(volumes(), files, "only the copy got a password");

    const second = await cut(`${TAKE_OVER}\nrotate`, 0, "setup", "--rotate", "postgres-app.password"); // prettier-ignore
    assert.equal(second.code, 0, second.out);
    assert.match(second.out, /ok {2}Made a backup and checked it[^]*Finishing the rotation of postgres\.password/); // prettier-ignore
    agree();
    await newWorks(before);
  },
);

void step("each password on the database that was taken over", async () => {
  for (const name of ALL) {
    const old = read(name);
    const it = await cut("rotate", 0, "setup", "--rotate", name);
    assert.equal(it.code, 0, it.out);
    assert.notEqual(read(name), old);
    assert.ok(!(it.out + it.programs).includes(old));
    assert.ok(!(it.out + it.programs).includes(read(name)));
    agree();
    await newWorks(before);
  }
});

void step(
  "delete-data: not while v0.1.0 has the data, and only this data",
  async () => {
    assert.equal((await cl("down")).code, 0);
    const old = await infraUp();
    assert.equal(old.code, 0, old.out);
    const undo = withoutStoppedDocker();
    const refused = await cut("delete data", 0, "delete-data");
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.out, /uses Consent Layer's data .*\(or pnpm infra:down in its checkout\)/); // prettier-ignore
    assert.deepEqual(refused.did, []);
    undo();
    const gone = await infraDown();
    assert.equal(gone.code, 0, gone.out);

    const pristine = [`${PGDATA}-pristine`, `${REDISDATA}-pristine`];
    const others = pristine.map(contents);
    const again = withoutStoppedDocker();
    const it = await cut("delete data", 0, "delete-data");
    again();
    assert.equal(it.code, 0, it.out);
    for (const name of [PGDATA, REDISDATA])
      assert.ok(
        it.out.includes(`${name}, from v0.1.0 (pnpm infra:up)`),
        it.out,
      );
    assert.match(it.out, /Your backups stay too, in .*: 1,/);
    assert.deepEqual(
      rows(engine("volume", "ls", "--format={{.Name}}"))
        .filter((name) => name.startsWith(stack.name))
        .sort(),
      pristine,
    );
    assert.deepEqual(pristine.map(contents), others);

    const up = await cl("up");
    assert.equal(up.code, 0, up.out);
    assert.equal(sql("select count(*) from actions"), "0");
    const report = (await ok("approver", "GET", "/audit/verify")) as { valid: boolean }; // prettier-ignore
    assert.ok(report.valid, JSON.stringify(report));
    agree();
  },
);

/** Where a kill leaves different things behind, and how the one that finishes finds them. */
const POINTS: [string, RegExp][] = [
  ["it has begun", /renameSync .*\.next$/],
  ["Postgres has it", /exec --interactive .*/],
  ["the URL has it", /renameSync .*database\.url$/],
  ["both files have it", /renameSync .*\.password$/],
];
for (const name of ROLES)
  void step(`${name}: killed while v0.1.0 is taken over`, async () => {
    const begin = async () => {
      backToOld();
      // Only to install the command and to save the engine: another one can run here too.
      await typed(
        TAKE_OVER,
        process.execPath,
        [unpacked(), "up", "--engine", KIND],
        (line, kill) => {
          // prettier-ignore
          if (line.startsWith("  ok  The key files and settings are in")) kill("SIGKILL");
        },
      );
    };
    await begin();
    const words = `${TAKE_OVER}\nrotate`;
    const whole = await cut(words, 0, "setup", "--rotate", name);
    assert.equal(whole.code, 0, whole.out);
    agree();
    await newWorks(before);
    for (const [what, line] of POINTS) {
      const at = whole.did.findLastIndex((it) => line.test(it)) + 1;
      assert.ok(at, `${what}\n${whole.did.join("\n")}`);
      await begin();
      const old = read(name);
      const killed = await cut(words, at, "setup", "--rotate", name);
      const up = await typed(TAKE_OVER, process.execPath, [unpacked(), "up"]);
      assert.equal(up.code, 0, `${what}\n${killed.out}\n${up.out}`);
      assert.notEqual(read(name), old, what);
      agree();
      await newWorks(before);
    }
  });
