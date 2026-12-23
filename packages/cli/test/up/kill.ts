import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import {
  KIND,
  READY,
  cl,
  clean,
  engine,
  home,
  interrupt,
  newHome,
  orphans,
  run,
  stack,
  step,
  unpacked,
  until,
} from "./harness.ts";

void interrupt("SIGKILL");

void step(
  "the power fails in Postgres's first start: up starts it over",
  async () => {
    clean();
    rmSync(home, { recursive: true, force: true });
    await newHome();
    let killed = false;
    const { out } = await run(
      process.execPath,
      [unpacked(), "up", "--engine", KIND],
      (line, kill) => {
        if (killed || !/ok {2}The network/.test(line)) return;
        killed = true;
        const name = `${stack.name}-postgres`;
        const end = Date.now() + 20_000;
        const timer = setInterval(() => {
          const state = spawnSync(
            KIND,
            ["inspect", "--format={{.State.Status}}", name],
            { encoding: "utf8" },
          );
          if (state.stdout.trim() !== "running" && Date.now() < end) return;
          clearInterval(timer);
          kill("SIGKILL");
          spawnSync(KIND, ["kill", "-s", "KILL", name]);
        }, 50);
      },
    );
    assert.ok(killed, out);
    await until("its engine commands to end", () => !orphans());
    const up = await cl("up");
    assert.equal(up.code, 0, up.out);
    assert.match(up.out, /was cut off before .* Starting it over/);
    engine("exec", `${stack.name}-postgres`, "test", "-e", READY);
    // An `up` that has to look at the volume again: now the database stays.
    engine("rm", "-f", `${stack.name}-api`);
    const again = await cl("up");
    assert.equal(again.code, 0, again.out);
    assert.doesNotMatch(again.out, /Starting it over/);
  },
);

void step(
  "only up is killed in Postgres's first start: the next up lets it finish",
  async () => {
    clean();
    rmSync(home, { recursive: true, force: true });
    await newHome();
    const name = `${stack.name}-postgres`;
    const state = () =>
      spawnSync(KIND, ["inspect", "--format={{.State.Status}}", name], {
        encoding: "utf8",
      }).stdout.trim();
    let killed = false;
    const { out } = await run(
      process.execPath,
      [unpacked(), "up", "--engine", KIND],
      (line, kill) => {
        if (killed || !/ok {2}The network/.test(line)) return;
        killed = true;
        const end = Date.now() + 20_000;
        const timer = setInterval(() => {
          if (state() !== "running" && Date.now() < end) return;
          clearInterval(timer);
          kill("SIGKILL");
        }, 50);
      },
    );
    assert.ok(killed, out);
    const before = engine("inspect", "--format={{.ID}}", name);
    const up = await cl("up");
    assert.equal(up.code, 0, up.out);
    assert.doesNotMatch(up.out, /Starting it over/);
    assert.equal(engine("inspect", "--format={{.ID}}", name), before);
  },
);
