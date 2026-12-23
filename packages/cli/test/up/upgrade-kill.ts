import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { after } from "node:test";
import {
  KIND,
  cl,
  command,
  ids,
  named,
  orphans,
  stack,
  step,
  typed,
  unpacked,
  until,
} from "./harness.ts";
import {
  PGDATA,
  REDISDATA,
  TAKE_OVER,
  backToOld,
  contents,
  dropKept,
  infraUp,
  newWorks,
  oldWorks,
  stopOld,
  usedOld,
  type Tables,
} from "./old.ts";

// `up` is killed at each of these points of the upgrade. Each time v0.1.0 must still work, the next
// `up` must finish, and every row must be there.

interface Point {
  /** At this line of `up`, or as soon as this container runs after it. */
  line: string;
  container?: string;
  /** Killed too, at the same time: what a power cut does. */
  crash?: string[];
}
const POINTS: Point[] = [
  { line: "  ok  Checked" },
  { line: "  ok  Installed the command" },
  { line: "  ok  The key files" },
  { line: "  ok  All images" },
  { line: "  ok  Containers can read" },
  { line: "  ok  The network" },
  // The copy.
  { line: "  ok  The network", container: "backup" },
  // The check of the passwords, on the copy.
  { line: "  ok  The network", container: "migrate", crash: ["backup"] },
  { line: "      Wrote the backup" },
  { line: "      Wrote the backup", container: "restore" },
  { line: "  ok  Made a backup" },
  // From here on your volumes are in use.
  { line: "  ok  Made a backup", container: "postgres", crash: ["postgres"] },
  { line: "  ok  Postgres runs" },
  { line: "  ok  Redis runs", crash: ["redis", "postgres"] },
  { line: "  ok  Redis runs", container: "migrate" },
  { line: "  ok  Redis runs", container: "migrate", crash: ["migrate", "postgres"] }, // prettier-ignore
  { line: "  ok  The database is prepared" },
  { line: "  ok  The database is prepared", container: "api", crash: ["api"] },
  { line: "  ok  The API answers" },
];
/** Up to here `up` has not written to the volumes. */
const UNTOUCHED = POINTS.findIndex(({ container }) => container === "postgres");
const [shard, shards] = [Number(/\d$/.exec(basename(process.argv[1]!, ".mjs"))![0]), 4]; // prettier-ignore

let before: Tables;
let files: string[];
after(async () => {
  await stopOld();
  dropKept();
});

void step("a used v0.1.0", async () => {
  before = await usedOld();
  files = [contents(PGDATA), contents(REDISDATA)];
});

POINTS.forEach(({ line, container, crash = [] }, i) => {
  if (i % shards !== shard - 1) return;
  const name = `${line.trim()}${container ? `, ${container}` : ""}${crash.length ? `, and ${crash.join(" and ")}` : ""}`; // prettier-ignore
  void step(`killed at: ${name}`, async () => {
    // Some containers run for a tenth of a second. If it was gone before the kill, `up` was further.
    const inTime = () =>
      !container ||
      out.split("\n").findLast((it) => /^ {2}ok | {6}Wrote /.test(it))?.startsWith(line); // prettier-ignore
    let out = "";
    let killed = false;
    let tries = 0;
    let timer: NodeJS.Timeout | undefined;
    do {
      assert.ok(tries++ < 6, `never killed in time: ${out}`);
      killed = false;
      backToOld();
      assert.deepEqual([contents(PGDATA), contents(REDISDATA)], files);
      ({ out } = await typed(
        TAKE_OVER,
        process.execPath,
        [unpacked(), "up", "--engine", KIND],
        (said, kill) => {
          if (killed || !said.startsWith(line)) return;
          killed = true;
          const now = () => {
            kill("SIGKILL");
            for (const it of crash) spawnSync(KIND, ["kill", "-s", "KILL", named(it)]); // prettier-ignore
          };
          if (!container) return now();
          const end = Date.now() + 20_000;
          timer = setInterval(() => {
            const state = spawnSync(
              KIND,
              ["inspect", "--format={{.State.Status}}", named(container)],
              { encoding: "utf8" },
            );
            if (state.stdout.trim() !== "running" && Date.now() < end) return;
            clearInterval(timer);
            now();
          }, 30);
        },
      ));
      clearInterval(timer);
      await until("its engine commands to end", () => !orphans());
    } while (!inTime());
    assert.ok(killed, out);
    assert.doesNotMatch(out, /Consent Layer runs/);

    if (i < UNTOUCHED)
      assert.deepEqual([contents(PGDATA), contents(REDISDATA)], files);
    if (named("postgres") in ids()) {
      // Ours has the volume: v0.1.0 cannot start a second server on it.
      const old = await infraUp();
      assert.notEqual(old.code, 0, old.out);
      assert.match(old.out, /already in use/);
    }
    // To go back, as the docs say.
    if (existsSync(command)) {
      const down = await cl("down");
      assert.equal(down.code, 0, down.out);
    }
    await oldWorks(before);

    // To go on.
    const up = await typed(TAKE_OVER, process.execPath, [unpacked(), "up", "--engine", KIND]); // prettier-ignore
    assert.equal(up.code, 0, up.out);
    // Also if it was taken over already: v0.1.0 has used it since.
    assert.match(up.out, /Your data is from v0\.1\.0/);
    assert.match(up.out, /ok {2}Made a backup and checked it/);
    await newWorks(before);
  });
});

/** The next `up` right after a kill, with everything that the killed one left. */
// On one volume, one kill after the other. Once is enough: it takes as long as the points above.
const oneOf = shard === shards ? step : () => undefined;
void oneOf("killed again and again, then up", async () => {
  backToOld();
  for (const { line } of POINTS.slice(5)) {
    let killed = false;
    await typed(
      TAKE_OVER,
      process.execPath,
      [unpacked(), "up", "--engine", KIND],
      (said, kill) => {
        if (killed || !said.startsWith(line)) return;
        killed = true;
        kill("SIGKILL");
      },
    );
    if (line.includes("API answers")) break;
  }
  const up = await typed(TAKE_OVER, process.execPath, [unpacked(), "up", "--engine", KIND]); // prettier-ignore
  assert.equal(up.code, 0, up.out);
  await newWorks(before);
  assert.equal(stack.name, named("api").replace(/-api$/, ""));
});
