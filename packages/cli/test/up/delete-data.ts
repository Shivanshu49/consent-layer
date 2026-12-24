import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { ok, propose } from "./api.ts";
import { cut, shard, sql, withoutStoppedDocker } from "./cut.ts";
import {
  KIND,
  cl,
  engine,
  firstUp,
  ids,
  keys,
  later,
  named,
  rows,
  stack,
  step,
} from "./harness.ts";

// Only the first part has the steps without a kill.
const SHARDS = 2;
const alone = shard() === 0 ? step : () => undefined;
const WORDS = "delete data";
const LOG = "audit-checkpoints.log";
const DATA = [`${stack.name}_pgdata`, `${stack.name}_redisdata`];
const volumes = () =>
  rows(engine("volume", "ls", "--format={{.Name}}"))
    .filter((name) => name.startsWith(stack.name))
    .sort();
const archives = () =>
  readdirSync(keys())
    .filter((name) => name.startsWith(`${LOG}.deleted-`))
    .sort();
/** All files that must stay, and their contents. */
const kept = () =>
  readdirSync(keys(), { recursive: true, withFileTypes: true })
    .filter((it) => it.isFile() && !it.name.startsWith(LOG) && it.name !== "delete-data.json") // prettier-ignore
    .map((it) => join(it.parentPath, it.name))
    .sort()
    .map((path) => [path, statSync(path).mode, readFileSync(path).toString("base64")]); // prettier-ignore
const count = () => Number(sql("select count(*) from actions"));

/** Something to delete: an action, and a log that belongs to no other database. */
async function use() {
  await propose(2);
  assert.ok(count() > 0);
  appendFileSync(join(keys(), LOG), '{"seq":100,"head_hash":"of the data"}\n');
}
/** Empty, and all works: a new action, and an audit log without one problem. */
async function emptyAndWorks(what: string) {
  const status = await cl("status");
  assert.equal(status.code, 0, `${what}\n${status.out}`);
  assert.equal(count(), 0, what);
  const report = (await ok("approver", "GET", "/audit/verify")) as { valid: boolean }; // prettier-ignore
  assert.ok(report.valid, `${what}\n${JSON.stringify(report)}`);
  const audit = await cl("audit");
  assert.equal(audit.code, 0, `${what}\n${audit.out}`);
  assert.deepEqual(volumes(), DATA, what);
  assert.ok(!existsSync(join(keys(), "delete-data.json")), what);
  assert.deepEqual(
    readdirSync(keys()).filter((name) => /^\.|\.tmp$/.test(name)),
    [],
    what,
  );
}

let files: ReturnType<typeof kept>;
/** What `delete-data` changes, in order. */
let steps: string[];
void step("up, and a backup", async () => {
  const up = await firstUp();
  assert.equal(up.code, 0, up.out);
  later();
  withoutStoppedDocker();
  const backup = join(keys(), "backups", "2026-12-20T10-00-00Z");
  mkdirSync(backup, { recursive: true, mode: 0o700 });
  for (const name of ["database.dump", "about.txt", LOG])
    writeFileSync(join(backup, name), "a backup", { mode: 0o600 });
  await use();
  files = kept();
});

void alone("without a terminal, or without the words, all stays", async () => {
  const before = ids();
  const plain = await cl("delete-data");
  assert.equal(plain.code, 1, plain.out);
  assert.match(plain.out, /run it in a terminal\. Nothing was deleted/);
  for (const words of ["delete", "yes", "Delete Data"]) {
    const it = await cut(words, 0, "delete-data");
    assert.equal(it.code, 1, it.out);
    assert.match(it.out, /You did not confirm it\./);
    assert.match(it.out, /Your data is unchanged/);
    assert.deepEqual(it.did, []);
  }
  assert.deepEqual(ids(), before);
  assert.deepEqual(kept(), files);
});

void alone(
  "another container has the data, running or not: it refuses",
  async () => {
    const image = engine("inspect", "--format={{.Image}}", named("redis"));
    const other = `${stack.name}-other`;
    const path = engine("volume", "inspect", "--format={{.Mountpoint}}", DATA[1]!); // prettier-ignore
    // Docker's volumes belong to root, but Docker itself can still mount one by its path.
    for (const mount of [
      ...DATA.map((name) => `type=volume,src=${name},dst=/x`),
      `type=bind,src=${path},dst=/x`,
    ])
      for (const how of ["create", "run"]) {
        engine(how, ...(how === "run" ? ["--detach"] : []), `--name=${other}`, "--network=none", `--mount=${mount}`, "--entrypoint=sleep", image, "600"); // prettier-ignore
        const before = ids();
        const it = await cut(WORDS, 0, "delete-data");
        engine("rm", "-f", "-v", other);
        assert.equal(it.code, 1, it.out);
        assert.ok(it.out.includes(`The container ${other} in `), it.out);
        assert.doesNotMatch(it.out, /Type "/);
        assert.deepEqual(it.did, []);
        assert.deepEqual(ids(), before);
      }
    assert.deepEqual(volumes(), DATA);
  },
);

void alone(
  "it deletes the data only, and the next up is empty and works",
  async () => {
    const old = readFileSync(join(keys(), LOG), "utf8");
    const it = await cut(WORDS, 0, "delete-data");
    assert.equal(it.code, 0, it.out);
    steps = it.did;
    const [before, after] = it.out.split('Type "');
    assert.match(before!, new RegExp(`in ${KIND === "docker" ? "Docker" : "Podman"}, for ever`)); // prettier-ignore
    for (const name of DATA) assert.ok(before!.includes(`${name}, made by up`), it.out); // prettier-ignore
    assert.match(after!, /Your backups stay too, in .*backups: 1,/);
    assert.match(after!, /They still hold private data/);
    assert.match(after!, /rm -r ~\/\.config\/consent-layer\/backups/);
    assert.deepEqual(volumes(), []);
    assert.deepEqual(ids(), {});
    assert.ok(!rows(engine("network", "ls", "--format={{.Name}}")).includes(stack.name)); // prettier-ignore
    assert.deepEqual(kept(), files);
    assert.deepEqual(archives().length, 1);
    assert.equal(readFileSync(join(keys(), archives()[0]!), "utf8"), old);

    const again = await cut(WORDS, 0, "delete-data");
    assert.equal(again.code, 1, again.out);
    assert.match(again.out, /There is no data of Consent Layer here/);

    const up = await cl("up");
    assert.equal(up.code, 0, up.out);
    await emptyAndWorks("after delete-data");
    assert.deepEqual(kept(), files);
  },
);

// Docker's daemon does this alone. A Podman that is killed forgets the volume, and leaves its files.
void alone(
  "Podman itself is killed while it deletes: its files go too",
  async () => {
    if (KIND !== "podman") return;
    const at =
      steps.findIndex((it) => it.endsWith(` volume rm ${DATA[0]}`)) + 1;
    assert.ok(at, steps.join("\n"));
    const unshare = (...args: string[]) => engine("unshare", ...args);
    for (const by of ["up", "delete-data"]) {
      assert.equal((await cl("up")).code, 0);
      await use();
      const dir = dirname(engine("volume", "inspect", "--format={{.Mountpoint}}", DATA[0]!)); // prettier-ignore
      assert.equal(basename(dir), DATA[0]);
      const saved = `${dir}-saved`;
      unshare("cp", "-a", dir, saved);
      // And a copy of a backup, from an `up` that was killed the same way.
      const copy = join(dirname(dir), `${stack.name}_backup`);
      unshare("cp", "-a", dir, copy);
      try {
        await cut(WORDS, at, "delete-data");
        assert.deepEqual(volumes(), [DATA[1]]);
        assert.ok(!existsSync(dir));
        unshare("mv", saved, dir);
        const it = await cut("not asked", 0, by);
        assert.equal(it.code, 0, it.out);
        assert.doesNotMatch(it.out, /Type "/);
        assert.match(it.out, /Deleted what was left of/);
        assert.ok(!existsSync(copy));
        if (by === "delete-data") {
          assert.ok(!existsSync(dir));
          assert.equal((await cl("up")).code, 0);
        }
        await emptyAndWorks(`Podman was killed, then ${by}`);
      } finally {
        if (existsSync(saved)) unshare("rm", "-rf", saved);
      }
    }

    // The next delete-data was cut off too, after it made the volume again. You keep that database.
    await use();
    const mine = count();
    const dir = dirname(engine("volume", "inspect", "--format={{.Mountpoint}}", DATA[0]!)); // prettier-ignore
    const saved = `${dir}-saved`;
    unshare("cp", "-a", dir, saved);
    try {
      await cut(WORDS, at, "delete-data");
      unshare("mv", saved, dir);
    } finally {
      if (existsSync(saved)) unshare("rm", "-rf", saved);
    }
    engine("volume", "create", `--label=consent-layer.stack=${stack.name}`, "--label=consent-layer.made-by=delete-data", DATA[0]!); // prettier-ignore
    const marker = join(keys(), "delete-data.json");
    const old = readFileSync(marker);
    rmSync(marker);
    const kept = await cl("up");
    assert.equal(kept.code, 0, kept.out);
    assert.equal(count(), mine);
    // An old copy of that file comes back. Without a terminal nothing is deleted.
    writeFileSync(marker, old, { mode: 0o600 });
    for (const by of [
      ["up"],
      ["delete-data"],
      ["setup", "--rotate", "postgres.password"],
    ]) {
      // prettier-ignore
      const plain = await cl(...by);
      assert.equal(plain.code, 1, plain.out);
      assert.match(plain.out, /in a terminal/);
      const no = await cut("no", 0, ...by);
      assert.equal(no.code, 1, no.out);
      assert.match(no.out, /Type "delete data"/);
      assert.deepEqual(volumes(), DATA);
      assert.equal(count(), mine);
    }
    rmSync(marker);
    // Later: cut off just before the database goes. Nothing deletes it without the words.
    await cut(WORDS, at - 1, "delete-data");
    for (const by of ["up", "delete-data"]) {
      const no = await cut("no", 0, by);
      assert.equal(no.code, 1, no.out);
      assert.match(no.out, /up can have used it since[^]*Type "delete data"/);
      assert.deepEqual(volumes(), DATA);
    }
    const yes = await cut(WORDS, 0, "up");
    assert.equal(yes.code, 0, yes.out);
    await emptyAndWorks("deleted after all");
  },
);

let turn = 0;
void step(
  "killed after every step, then up or delete-data finishes",
  async (t) => {
    await use();
    const whole = await cut(WORDS, 0, "delete-data");
    assert.equal(whole.code, 0, whole.out);
    t.diagnostic(whole.did.join("\n"));
    for (let at = 1; at <= whole.did.length; at++)
      for (const by of ["up", "delete-data"]) {
        if (turn++ % SHARDS !== shard()) continue;
        const start = await cl("up");
        assert.equal(start.code, 0, start.out);
        await use();
        const before = archives().length;
        const what = `killed after ${whole.did[at - 1]}, then ${by}`;
        const killed = await cut(WORDS, at, "delete-data");
        const marked = existsSync(join(keys(), "delete-data.json"));
        const there = volumes().includes(DATA[0]!);
        if (!there) assert.ok(marked || archives().length > before, what);
        if (marked && there) {
          // The words of before do not count for a database that is still there.
          const plain = await cl("up");
          assert.equal(plain.code, 1, `${what}\n${plain.out}`);
          assert.ok(volumes().includes(DATA[0]!), what);
        }
        if (by === "up" && !marked && there) {
          // Nothing was deleted yet, so this is a stack that was stopped.
          const up = await cl("up");
          assert.equal(up.code, 0, `${what}\n${killed.out}\n${up.out}`);
          assert.ok(count() > 0, what);
          assert.equal(archives().length, before, what);
          continue;
        }
        const it = await cut(WORDS, 0, by);
        const nothingLeft = by === "delete-data" && !marked && !there;
        assert.equal(it.code, nothingLeft ? 1 : 0, `${what}\n${killed.out}\n${it.out}`); // prettier-ignore
        if (by === "delete-data") {
          assert.deepEqual(volumes(), [], what);
          const up = await cl("up");
          assert.equal(up.code, 0, `${what}\n${up.out}`);
        }
        assert.equal(archives().length, before + 1, what);
        await emptyAndWorks(what);
        assert.deepEqual(kept(), files, what);
      }
  },
);
