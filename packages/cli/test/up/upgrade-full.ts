import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  openSync,
  readdirSync,
  rmSync,
  statfsSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { after, before as first } from "node:test";
import { KIND, home, ids, keys, named, step, typed, unpacked } from "./harness.ts"; // prettier-ignore
import {
  PGDATA,
  REDISDATA,
  TAKE_OVER,
  contents,
  dropKept,
  newWorks,
  oldWorks,
  stopOld,
  usedOld,
  type Tables,
} from "./old.ts";

// The key directory is on a small disk of its own, which is really full. Run it with TMPDIR on such a
// disk (200 MB): CI mounts one.

const MB = 1024 * 1024;
const free = () => {
  const { bavail, bsize } = statfsSync(home);
  return bavail * bsize;
};
const filler = () => join(home, "filler");
/** Writes until only so much is left. */
function fill(left: number) {
  const fd = openSync(filler(), "a");
  const block = Buffer.alloc(MB, 1);
  try {
    while (free() > left)
      writeSync(fd, block, 0, Math.max(1, Math.min(MB, free() - left)));
  } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "ENOSPC");
  } finally {
    closeSync(fd);
  }
}

let before: Tables;
let files: string[];
first(() => {
  const { blocks, bsize } = statfsSync(home);
  assert.ok(blocks * bsize < 400 * MB, "TMPDIR must be on a small disk");
});
after(async () => {
  await stopOld();
  dropKept();
});
const up = (watch?: (line: string) => void) =>
  typed(TAKE_OVER, process.execPath, [unpacked(), "up", "--engine", KIND], watch); // prettier-ignore
async function unchanged() {
  rmSync(filler());
  assert.deepEqual(ids(), {});
  assert.deepEqual([contents(PGDATA), contents(REDISDATA)], files);
  await oldWorks(before);
  files = [contents(PGDATA), contents(REDISDATA)];
}

void step("a used v0.1.0", async () => {
  before = await usedOld();
  files = [contents(PGDATA), contents(REDISDATA)];
  unpacked();
});

void step("full from the start", async () => {
  fill(0);
  const { code, out } = await up();
  assert.equal(code, 1, out);
  assert.match(out, /no space left on device|disk is full/i);
  await unchanged();
});

void step("too little space for a backup", async () => {
  const { code, out } = await up((line) => {
    if (line.startsWith("  ok  Installed")) fill(20 * MB);
  });
  assert.equal(code, 1, out);
  assert.match(out, /not enough free disk space for a backup: up needs about \d+ MB in .*consent-layer, and \d+ MB are free/); // prettier-ignore
  await unchanged();
});

void step("full in the middle of the backup", async () => {
  let timer: NodeJS.Timeout | undefined;
  const { code, out } = await up((line) => {
    if (!line.startsWith("  ok  The network")) return;
    // The check of the passwords comes after the look at the disk and before the dump.
    timer = setInterval(() => {
      if (spawnSync(KIND, ["inspect", named("migrate")]).status !== 0) return;
      clearInterval(timer);
      fill(0);
    }, 30);
  });
  clearInterval(timer);
  assert.equal(code, 1, out);
  assert.match(out, /Cannot write the backup/);
  assert.deepEqual(readdirSync(join(keys(), "backups")), []);
  await unchanged();
});

void step("with space again, up finishes", async () => {
  const { code, out } = await up();
  assert.equal(code, 0, out);
  await newWorks(before);
});
