import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openToolPins } from "./tool-pins.js";

describe("tool pins on disk", () => {
  it("keeps the last answer over a restart, 0600", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "pins-")), "state/tools.json");
    const pins = await openToolPins(file);
    expect(pins.get("mail")).toBeUndefined();
    await Promise.all([
      pins.set("mail", { read: "a" }),
      pins.set("mail", { read: "b" }),
      pins.set("__proto__", { x: "c" }),
    ]);
    const again = await openToolPins(file);
    expect(again.get("mail")).toEqual({ read: "b" });
    expect(again.get("toString")).toBeUndefined();
    if (process.platform !== "win32")
      expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toBeTypeOf("object");
  });

  it("knows no tool if the file is broken", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "pins-")), "tools.json");
    writeFileSync(file, '{"mail": 1}');
    const events: string[] = [];
    const pins = await openToolPins(file, (e) => events.push(e.event));
    expect(pins.get("mail")).toEqual({});
    expect(events).toEqual(["tool_pins_unreadable"]);
  });
});
