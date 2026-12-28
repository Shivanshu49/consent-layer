import { describe, expect, it } from "vitest";
import type { Undo } from "./manifest.js";
import { undoCall } from "./undo.js";

const undo = (params: Undo["params"]) => ({
  undo: { tool: "restore", params },
});
const text = (value: unknown) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});

describe("undoCall", () => {
  it("takes values from the call, from the result, and fixed ones", () => {
    expect(
      undoCall(
        undo({
          to: { param: "from" },
          id: { result: "file.id" },
          force: { value: false },
        }),
        { from: "a.txt", other: 1 },
        { structuredContent: { file: { id: "f1" } } },
      ),
    ).toEqual({
      tool: "restore",
      params: { to: "a.txt", id: "f1", force: false },
    });
  });

  it("reads the result from the first text, if there is no structured one", () => {
    const manifest = undo({ id: { result: "drafts.0.id" } });
    expect(undoCall(manifest, {}, text({ drafts: [{ id: "d1" }] }))).toEqual({
      tool: "restore",
      params: { id: "d1" },
    });
  });

  it("leaves out a parameter that the call did not have", () => {
    expect(undoCall(undo({ a: { param: "a" } }), {}, {})?.params).toEqual({});
    // Not one that it inherited either.
    expect(
      undoCall(undo({ a: { param: "toString" } }), {}, {})?.params,
    ).toEqual({});
  });

  it.each([
    ["no result", {}],
    ["no JSON", { content: [{ type: "text", text: "Draft created" }] }],
    ["another shape", text({ draft: "d1" })],
    ["an empty value", text({ id: "" })],
    ["an object", text({ id: { a: 1 } })],
    ["a very long value", text({ id: "x".repeat(1001) })],
    // JSON.parse makes 1234567890123456800 of it: the id of something else.
    [
      "a number that was rounded",
      { content: [{ type: "text", text: '{"id":1234567890123456789}' }] },
    ],
    ["a very long result", text({ id: "d1", more: "x".repeat(1_000_001) })],
    ["no content list", { content: "d1" }],
  ])("makes none if the value is missing: %s", (_name, result) => {
    expect(undoCall(undo({ id: { result: "id" } }), {}, result)).toBe(
      undefined,
    );
  });

  it("does not follow a path into what every object has", () => {
    const manifest = undo({ id: { result: "constructor.name" } });
    expect(undoCall(manifest, {}, text({ id: "d1" }))).toBeUndefined();
  });

  it("makes none without `undo`", () => {
    expect(undoCall({}, { id: "x" }, {})).toBeUndefined();
  });

  it("keeps a parameter named __proto__ as a plain one", () => {
    const params = JSON.parse('{"__proto__": {"param": "a"}}') as never;
    const call = undoCall(undo(params), { a: "x" }, {});
    expect(Object.keys(call!.params)).toEqual(["__proto__"]);
  });
});
