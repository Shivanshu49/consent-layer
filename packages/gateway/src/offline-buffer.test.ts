import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BufferEntry,
  memoryBuffer,
  openOfflineBuffer,
} from "./offline-buffer.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});
async function tempFile() {
  const dir = await mkdtemp(join(tmpdir(), "consent-buffer-"));
  dirs.push(dir);
  return join(dir, "state", "offline-events.jsonl");
}

const cancel = (n: number): BufferEntry => ({
  kind: "withdraw",
  id: `01JABCDEFGHJKMNPQRSTVWX${String(n).padStart(3, "0")}`,
});
const logs: unknown[] = [];
const log = (e: unknown) => logs.push(e);

describe("offline buffer", () => {
  it("persists entries (0600) and reloads them after a restart", async () => {
    const file = await tempFile();
    const one = await openOfflineBuffer(file, log);
    await one.add(cancel(1));
    await one.add(cancel(2));
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const two = await openOfflineBuffer(file, log);
    expect(two.entries).toEqual([cancel(1), cancel(2)]);
  });

  it("drains from the front, keeps what was not sent, and removes it from disk", async () => {
    const file = await tempFile();
    const buffer = await openOfflineBuffer(file, log);
    for (const n of [1, 2, 3]) await buffer.add(cancel(n));
    let calls = 0;
    await expect(
      buffer.drain((pending) => {
        calls += 1;
        if (calls === 2) throw new Error("API down again");
        expect(pending[0]).toEqual(cancel(1));
        return Promise.resolve(1);
      }),
    ).rejects.toThrow("API down again");
    expect(buffer.entries).toEqual([cancel(2), cancel(3)]);
    const reloaded = await openOfflineBuffer(file, log);
    expect(reloaded.entries).toEqual([cancel(2), cancel(3)]);
    await reloaded.drain((pending) => Promise.resolve(pending.length));
    expect(reloaded.entries).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("");
  });

  it("is bounded: refuses new entries when full, and says so every time", async () => {
    logs.length = 0;
    const buffer = memoryBuffer({ entries: 2, bytes: 1_000_000 }, log);
    const added = [];
    for (const n of [1, 2, 3, 4]) added.push(await buffer.add(cancel(n)));
    expect(added).toEqual([true, true, false, false]);
    expect(buffer.entries).toEqual([cancel(1), cancel(2)]);
    expect(
      logs.filter(
        (e) => (e as { event: string }).event === "offline_buffer_full",
      ),
    ).toHaveLength(2);
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "offline_buffer_full",
        level: "error",
        refused_total: 2,
      }),
    );
    const bytes = memoryBuffer({ entries: 100, bytes: 100 }, log);
    await bytes.add(cancel(1));
    await bytes.add(cancel(2));
    expect(bytes.entries).toHaveLength(1);
  });

  it("skips corrupt lines (a crash mid-write) and keeps the rest", async () => {
    logs.length = 0;
    const file = await tempFile();
    await openOfflineBuffer(file, log);
    await writeFile(
      file,
      `${JSON.stringify(cancel(1))}\n{"kind":"cancel","id":"nope"}\n{"kind":"canc`,
    );
    const buffer = await openOfflineBuffer(file, log);
    expect(buffer.entries).toEqual([cancel(1)]);
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "offline_buffer_corrupt", lines: 2 }),
    );
    expect(await readFile(file, "utf8")).toBe(`${JSON.stringify(cancel(1))}\n`);
  });
});

describe("offline buffer reservations", () => {
  it("holds room before an offline read runs, so the read is always recorded", async () => {
    const buffer = memoryBuffer({ entries: 2, bytes: 1_000_000 }, log);
    const first = buffer.reserve(200);
    const second = buffer.reserve(200);
    expect(first && second).toBeTruthy();
    // Full: neither another reservation nor a plain add gets in.
    expect(buffer.reserve(200)).toBeUndefined();
    expect(await buffer.add(cancel(9))).toBe(false);
    await first?.commit(cancel(1));
    second?.release();
    second?.release(); // idempotent
    expect(buffer.entries).toEqual([cancel(1)]);
    expect(buffer.reserve(200)).toBeDefined();
  });

  it("counts reserved bytes against the byte limit", () => {
    const buffer = memoryBuffer({ entries: 100, bytes: 300 }, log);
    expect(buffer.reserve(200)).toBeDefined();
    expect(buffer.reserve(200)).toBeUndefined();
  });
});
