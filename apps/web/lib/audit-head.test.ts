import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptAuditLog, auditHeadKept } from "./audit-head";

const A = "a".repeat(64);
const B = "b".repeat(64);
const memory = () => {
  const kept = new Map<string, string>();
  return {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  };
};
/** The API's log: the hash of each event, from event 1. */
function log(...hashes: string[]) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", (url: string) => {
    asked.push(url);
    const seen = Number(new URL(url, "http://x").searchParams.get("seen"));
    return Promise.resolve(
      Response.json({
        head: hashes.length
          ? { seq: hashes.length, hash: hashes.at(-1) }
          : null,
        seen: hashes[seen - 1] ?? null,
      }),
    );
  });
  return asked;
}
afterEach(() => vi.unstubAllGlobals());

describe("the audit log that this device saw", () => {
  it("may grow", async () => {
    const storage = memory();
    log();
    expect(await auditHeadKept(storage)).toBe(true);
    log(A);
    expect(await auditHeadKept(storage)).toBe(true);
    const asked = log(A, B);
    expect(await auditHeadKept(storage)).toBe(true);
    expect(asked[0]).toMatch(/\/audit\/head\?seen=1$/);
  });

  it.each([
    ["cut", [A]],
    ["written again", [A, A, A]],
    ["deleted", []],
  ])("is not the same if it was %s, until you accept it", async (_, now) => {
    const storage = memory();
    log(A, B);
    await auditHeadKept(storage);
    log(...now);
    expect(await auditHeadKept(storage)).toBe(false);
    expect(await auditHeadKept(storage)).toBe(false);
    await acceptAuditLog(storage);
    expect(await auditHeadKept(storage)).toBe(true);
  });

  it("starts again if what it kept is damaged", async () => {
    const storage = memory();
    storage.setItem("consent-layer:audit-head", "7");
    const asked = log(A);
    expect(await auditHeadKept(storage)).toBe(true);
    expect(asked[0]).not.toContain("seen");
  });
});
