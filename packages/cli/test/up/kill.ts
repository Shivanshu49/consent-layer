import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  KIND,
  cl,
  clean,
  home,
  interrupt,
  keys,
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
    const settings = readFileSync(join(keys(), "settings.json"), "utf8");
    assert.match(settings, /creating_database/);
    const up = await cl("up");
    assert.equal(up.code, 0, up.out);
    assert.doesNotMatch(
      readFileSync(join(keys(), "settings.json"), "utf8"),
      /creating_database/,
    );
  },
);
