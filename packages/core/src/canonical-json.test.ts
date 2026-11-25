import { describe, expect, it } from "vitest";
import { canonicalJson } from "./canonical-json.js";

describe("canonicalJson", () => {
  it("sorts keys at every depth and keeps array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 1], c: null } })).toBe(
      '{"a":{"c":null,"d":[3,1]},"b":1}',
    );
  });

  it("gives equal strings for equal values regardless of key order", () => {
    expect(canonicalJson({ to: "a", cc: ["b"] })).toBe(
      canonicalJson({ cc: ["b"], to: "a" }),
    );
  });
});
