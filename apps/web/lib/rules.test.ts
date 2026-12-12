import { afterEach, describe, expect, it, vi } from "vitest";
import { gatewayHash, policySetHash } from "@consent-layer/core";
import { readRevision, reviewGateway } from "./rules";

const id = "01KC0000000000000000000000";
const base = "01KC0000000000000000000001";
const at = "2026-12-13T01:20:00.000Z";
const before = {
  policies: [],
  limits: [{ id: "sends", action: "gmail.send", max: 10, per: "day" as const }],
};
const next = {
  policies: [
    { id: "undo", effect: "delay" as const, action: "gmail.send", when: [] },
  ],
  limits: [],
};
const pending = {
  id,
  proposed_by: id,
  created_at: at,
  status: "pending",
  content_hash: policySetHash(next),
  confirmed_revision: base,
  ...next,
  diff: { bogus: true },
};
const confirmed = {
  ...pending,
  ...before,
  id: base,
  content_hash: policySetHash(before),
  status: "confirmed",
};

afterEach(() => vi.unstubAllGlobals());

function reply(first: object, second: object) {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(Response.json(second)),
  );
}

describe("the phone review", () => {
  it("computes the changes locally after it verifies both rule sets", async () => {
    reply(pending, confirmed);
    const shown = await readRevision(pending);
    expect(shown.changes.join(" ")).toContain('- limit "sends"');
    expect(shown.changes.join(" ")).toContain('+ delay policy "undo"');
  });
  it.each([
    [{ ...pending, policies: [] }, confirmed],
    [pending, { ...confirmed, limits: [] }],
    [pending, { ...confirmed, id }],
    [{ ...pending, status: "superseded" }, confirmed],
    [{ ...pending, proposed_by: base }, confirmed],
    [
      { ...pending, policies: [{ ...next.policies[0], when: [{}] }] },
      confirmed,
    ],
  ])("rejects unreadable, different or stale data %#", async (a, b) => {
    reply(a, b);
    await expect(readRevision(pending)).rejects.toThrow();
  });
  it("compares the first upload with no rules", async () => {
    reply({ ...pending, confirmed_revision: null }, confirmed);
    const shown = await readRevision(pending);
    expect(shown.changes).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("binds a gateway decision to the same fields as the CLI", async () => {
    const facts = { id, first_seen_at: at, last_seen_at: at, confirmed: false };
    expect(await reviewGateway(facts)).toBe(gatewayHash(facts));
  });
});
