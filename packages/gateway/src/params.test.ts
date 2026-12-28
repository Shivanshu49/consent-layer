import { expect, it } from "vitest";
import { paramsProblem } from "./params.js";

const schema = {
  type: "object",
  required: ["to"],
  properties: {
    to: { type: "string" },
    count: { type: "integer" },
    size: { type: ["number", "null"] },
    cc: {
      type: "array",
      items: { type: "object", required: ["address"] },
    },
    loop: { $ref: "#" },
    either: { anyOf: [{ type: "string" }, { type: "number" }] },
  },
};

it.each([
  [{}, "to is missing"],
  [{ to: 5 }, "to must be string, not number"],
  [{ to: null }, "to must be string, not null"],
  [{ to: "a", count: 1.5 }, "count must be integer, not number"],
  [{ to: "a", size: true }, "size must be number or null, not boolean"],
  [{ to: "a", cc: {} }, "cc must be array, not object"],
  [{ to: "a", cc: [{ address: "b" }, {}] }, "cc.1.address is missing"],
])("%j: %s", (params, problem) => {
  expect(paramsProblem(schema, params)).toBe(problem);
});

it.each([
  { to: "a" },
  { to: "a", count: 2, size: null, cc: [] },
  // A text that a server can read, and what only the server can check.
  { to: "a", count: "2", cc: '[{"address":"b"}]' },
  { to: "a", other: 1, loop: 5, either: {} },
])("lets %j through", (params) => {
  expect(paramsProblem(schema, params)).toBeUndefined();
});

it("does not trust the schema, which the server writes", () => {
  for (const odd of [
    null,
    "x",
    [],
    { type: 5, required: "to", properties: [] },
    { type: [], required: [5], items: [] },
    { properties: { __proto__: { type: "string" } } },
    // Names that some servers write, and no JSON Schema has.
    { properties: { to: { type: "dict" } } },
    { properties: { to: { type: ["any", "string"] } } },
  ])
    expect(paramsProblem(odd, { to: { a: [1] } })).toBeUndefined();
  expect(paramsProblem({ required: ["toString"] }, { a: 1 })).toBe(
    "toString is missing",
  );
});

it("knows a param that can be null", () => {
  const to = { type: "string", nullable: true };
  expect(paramsProblem({ properties: { to } }, { to: null })).toBeUndefined();
  expect(paramsProblem({ properties: { to } }, { to: 5 })).toContain("string");
});

it("takes linear time, whatever the schema and the params are", () => {
  let deep: unknown = 1;
  const nested: Record<string, unknown> = { type: "object" };
  nested.properties = { a: nested };
  for (let i = 0; i < 5000; i += 1) deep = { a: deep };
  const wide = Array.from({ length: 200_000 }, () => ({ a: 1 }));
  const keys = Array.from({ length: 20_000 }, (_, i) => `k${i}`);
  const start = performance.now();
  expect(paramsProblem(nested, { a: deep })).toBeUndefined();
  paramsProblem(
    { properties: { a: { items: { required: keys } } } },
    { a: wide },
  );
  // All there, so that no row ends early.
  const row = Object.fromEntries(keys.slice(0, 5000).map((k) => [k, 1]));
  const types = Array.from({ length: 20_000 }, () => "string");
  for (const items of [{ required: Object.keys(row) }, { type: types }])
    paramsProblem(
      { properties: { a: { items } } },
      { a: Array.from({ length: 5000 }, () => row) },
    );
  paramsProblem(
    { properties: { a: { type: "array", items: { properties: { a: {} } } } } },
    { a: wide },
  );
  expect(performance.now() - start).toBeLessThan(500);
});
