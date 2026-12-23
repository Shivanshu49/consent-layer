import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ALL, agree, cut, read, shard, works, type Cut } from "./cut.ts";
import { cl, firstUp, keys, later, step } from "./harness.ts";

// `setup --rotate` is killed after each thing that it changes. Then one `up`, or one more --rotate,
// must end with one password everywhere.
const SHARDS = 4;

void step("up", async () => {
  const up = await firstUp();
  assert.equal(up.code, 0, up.out);
  later();
});

let turn = 0;
for (const name of ALL)
  void step(`${name}: killed after every step`, async (t) => {
    const whole = await cut("rotate", 0, "setup", "--rotate", name);
    assert.equal(whole.code, 0, whole.out);
    agree();
    t.diagnostic(whole.did.join("\n"));
    const next = join(keys(), `${name}.next`);
    for (let at = 1; at <= whole.did.length; at++)
      for (const by of ["up", "rotate"]) {
        if (turn++ % SHARDS !== shard()) continue;
        const what = `killed after ${whole.did[at - 1]}, then ${by}`;
        const old = read(name);
        const killed = await cut("rotate", at, "setup", "--rotate", name);
        const fresh = existsSync(next)
          ? readFileSync(next, "utf8").trim()
          : read(name);
        const begun = fresh !== old;
        const it: Pick<Cut, "code" | "out"> =
          by === "up"
            ? await cl("up")
            : await cut("rotate", 0, "setup", "--rotate", name);
        assert.equal(it.code, 0, `${what}\n${killed.out}\n${it.out}`);
        agree();
        const now = read(name);
        if (by === "up") assert.equal(now, fresh, what);
        else assert.notEqual(now, old, what);
        if (now !== old) assert.ok(!works(name, old), what);
        if (begun && name !== "redis.password" && existsSync(next)) assert.fail(what); // prettier-ignore
        const status = await cl("status");
        assert.equal(status.code, 0, `${what}\n${status.out}`);
      }
  });
