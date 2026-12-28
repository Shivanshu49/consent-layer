import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalJson } from "@consent-layer/core";
import {
  type ProposalRecord,
  hashParams,
  sameParams,
  loadGatewayId,
  memoryProposalStore,
  openProposalStore,
} from "./proposal-store.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "consent-proposals-"));
  dirs.push(dir);
  return dir;
}

const key = Buffer.alloc(32, 1);
const record = (
  n: number,
  over: Partial<ProposalRecord> = {},
): ProposalRecord => ({
  id: `01JABCDEFGHJKMNPQRSTVWX${String(n).padStart(3, "0")}`,
  server: "mail",
  tool: "send_email",
  params_hmac: hashParams({ to: `r${n}@x.com` }, key),
  provenance: "agent",
  status: "pending_approval",
  proposed_at: 1000,
  keep_until: 10_000,
  ...over,
});
const logs: unknown[] = [];
const log = (e: unknown) => logs.push(e);

describe("proposal store", () => {
  it("persists (0600) and reloads after a restart; deletes stick", async () => {
    const file = join(await tempDir(), "state", "proposals.json");
    const one = await openProposalStore(file, log, 100, () => 5000);
    await one.put(record(1));
    await one.put(record(2));
    await one.delete(record(1).id);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const two = await openProposalStore(file, log, 100, () => 5000);
    expect(two.get(record(1).id)).toBeUndefined();
    expect(two.get(record(2).id)).toEqual(record(2));
  });

  it("drops records that can no longer come due, and refuses new ones when full", async () => {
    let now = 5000;
    const store = memoryProposalStore(2, () => now);
    expect(await store.put(record(1))).toBe(true);
    expect(await store.put(record(2))).toBe(true);
    expect(await store.put(record(3))).toBe(false);
    now = 20_000; // past keep_until: both pruned
    expect(await store.put(record(3, { keep_until: 30_000 }))).toBe(true);
    expect(store.get(record(1).id)).toBeUndefined();
  });

  it("prunes expired records on load and hides expired entries in get()", async () => {
    const file = join(await tempDir(), "state", "proposals.json");
    const writer = await openProposalStore(file, log, 100, () => 1000);
    await writer.put(record(1, { keep_until: 4000 }));
    await writer.put(record(2, { keep_until: 10_000 }));
    let now = 5000;
    const loaded = await openProposalStore(file, log, 100, () => now);
    expect(loaded.get(record(1).id)).toBeUndefined();
    expect(loaded.get(record(2).id)).toEqual(record(2, { keep_until: 10_000 }));
    expect(JSON.parse(await readFile(file, "utf8"))).toHaveLength(1);
    now = 20_000;
    expect(loaded.get(record(2).id)).toBeUndefined();
  });

  it("an unreadable or tampered file loads as empty (nothing it held can run) and says so", async () => {
    logs.length = 0;
    const dir = await tempDir();
    const file = join(dir, "proposals.json");
    await writeFile(file, "{not json");
    const store = await openProposalStore(file, log);
    expect(store.get(record(1).id)).toBeUndefined();
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "proposal_store_unreadable",
        level: "error",
      }),
    );
    await writeFile(
      file,
      JSON.stringify([{ ...record(1), status: "approved" }]),
    );
    expect(
      (await openProposalStore(file, log)).get(record(1).id),
    ).toBeUndefined();
  });

  it("hashes params canonically (key order does not matter)", () => {
    expect(hashParams({ a: 1, b: 2 }, key)).toBe(
      hashParams({ b: 2, a: 1 }, key),
    );
    expect(hashParams({ a: 1 }, key)).not.toBe(hashParams({ a: 2 }, key));
  });

  it("knows the params again, also in a record of an older version, and only with its key", () => {
    const params = { to: "r1@x.com" };
    const other = Buffer.alloc(32, 2);
    const plain = createHash("sha256")
      .update(canonicalJson(params))
      .digest("hex");
    expect(record(1).params_hmac).not.toBe(plain);
    expect(sameParams(record(1), params, key)).toBe(true);
    expect(sameParams(record(1), params, other)).toBe(false);
    expect(sameParams(record(1), { to: "r2@x.com" }, key)).toBe(false);
    const older = { ...record(1), params_hmac: undefined };
    expect(sameParams({ ...older, params_sha256: plain }, params, key)).toBe(
      true,
    );
    expect(
      sameParams({ ...older, params_sha256: plain }, { to: "x" }, key),
    ).toBe(false);
    expect(sameParams(older, params, key)).toBe(false);
  });
});

describe("gateway id", () => {
  it("is created once (0600) and reused, and a bad file is replaced", async () => {
    const dir = join(await tempDir(), "state");
    const id = await loadGatewayId(dir);
    expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(await loadGatewayId(dir)).toBe(id);
    expect((await stat(join(dir, "gateway-id"))).mode & 0o777).toBe(0o600);
    await writeFile(join(dir, "gateway-id"), "nope");
    const fresh = await loadGatewayId(dir);
    expect(fresh).not.toBe(id);
    expect((await readFile(join(dir, "gateway-id"), "utf8")).trim()).toBe(
      fresh,
    );
  });
});
