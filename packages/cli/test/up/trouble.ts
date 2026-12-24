import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  KIND,
  cl,
  engine,
  firstUp,
  ids,
  keys,
  later,
  named,
  stack,
  step,
  until,
} from "./harness.ts";

const postgres = named("postgres");

void step("up", async () => {
  const up = await firstUp();
  assert.equal(up.code, 0, up.out);
  later();
});

void step(
  "an API that started again and again until Postgres came",
  async () => {
    // As after a restart of the computer: the API comes first, and it needs Postgres to start.
    const api = `${stack.name}-api`;
    engine("stop", "-t", "10", postgres);
    engine("restart", "-t", "5", api);
    const restarts = () => engine("inspect", "--format={{.RestartCount}}", api);
    await until("the API to start again", () => Number(restarts()) >= 4);
    engine("start", postgres);
    const up = await cl("up");
    assert.equal(up.code, 0, up.out);
    assert.equal((await cl("status")).code, 0);
  },
);

void step("a password that Postgres does not have", async () => {
  for (const [role, ...files] of [
    ["consent", "postgres.password", "migration-database.url"],
    ["consent_app", "postgres-app.password", "database.url"],
  ] as const) {
    const old = files.map((name) => readFileSync(join(keys(), name), "utf8"));
    const put = (change: (text: string) => string) => {
      for (const [i, name] of files.entries())
        writeFileSync(join(keys(), name), change(old[i]!));
    };
    put((text) => text.replace(old[0]!.trim(), "0".repeat(64)));
    const up = await cl("up");
    put((text) => text);
    assert.equal(up.code, 1, up.out);
    assert.ok(
      up.out.includes(
        `does not accept the password that your files have for ${role}. That password was not changed. If you have the old one, put it back in ${files.join(" and ")} `,
      ),
      up.out,
    );
    assert.doesNotMatch(up.out, /in time/);
    // The API of before does not use the first password. With a wrong second one it cannot start.
    if (role === "consent") {
      assert.match(up.out, /The version of before runs again/);
      assert.match(up.out, /Still running: Postgres, Redis, the API, the approvals app\./); // prettier-ignore
    } else {
      assert.match(up.out, /The API of before did not start again/);
      assert.match(up.out, /Still running: Postgres, Redis\./);
      assert.match(up.out, /only reads run/);
    }
  }
  const up = await cl("up");
  assert.equal(up.code, 0, up.out);
});

void step("two servers never run on one database", async () => {
  engine("rename", postgres, `${stack.name}-old`);
  const up = await cl("up");
  assert.equal(up.code, 1, up.out);
  assert.ok(up.out.includes(`${KIND} stop ${stack.name}-old`), up.out);
  assert.ok(!(postgres in ids()));
  engine("rename", `${stack.name}-old`, postgres);
  assert.equal((await cl("status")).code, 0);
});

void step("a paused Postgres", async () => {
  engine("pause", postgres);
  assert.match((await cl("status")).out, /Postgres +paused/);
  const up = await cl("up");
  assert.equal(up.code, 0, up.out);
});

void step("down ends while Redis cannot be reached", async () => {
  engine("rm", "-f", named("redis"));
  await sleep(2000);
  const start = Date.now();
  const down = await cl("down");
  assert.equal(down.code, 0, down.out);
  assert.ok(Date.now() - start < 60_000, `${Date.now() - start} ms`);
  assert.deepEqual(ids(), {});
});

void step("a key file is missing: up makes no new one", async () => {
  const file = join(keys(), "data.key");
  const value = readFileSync(file);
  rmSync(file);
  const up = await cl("up");
  assert.equal(up.code, 1);
  assert.match(up.out, /these key files are missing in .*: data\.key\./);
  assert.ok(!existsSync(file));
  writeFileSync(file, value, { mode: 0o600 });
});

void step("a port is taken: nothing is started", async () => {
  const { api_port } = JSON.parse(
    readFileSync(join(keys(), "settings.json"), "utf8"),
  ) as { api_port: number };
  const server = createServer().listen(api_port, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const up = await cl("up");
  server.close();
  assert.equal(up.code, 1);
  assert.match(up.out, new RegExp(`Port ${api_port}, for the API, is in use`));
  assert.deepEqual(ids(), {});
});
