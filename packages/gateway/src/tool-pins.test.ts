import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openToolPins } from "./tool-pins.js";

const folder = () => mkdtempSync(join(tmpdir(), "pins-"));

describe("tool pins on disk", () => {
  it("keeps the last answer over a restart, 0600", async () => {
    const dir = join(folder(), "state/tools");
    const pins = await openToolPins(dir);
    expect(pins.get("mail")).toBeUndefined();
    await Promise.all([
      pins.set("mail", { read: "a" }),
      pins.set("mail", { read: "b" }),
      pins.set("git", {}),
    ]);
    const again = await openToolPins(dir);
    expect(again.get("mail")).toEqual({ read: "b" });
    // Seen, and no tool is known: not the same as never seen.
    expect(again.get("git")).toEqual({});
    expect(again.get("files")).toBeUndefined();
    if (process.platform !== "win32")
      expect(statSync(join(dir, "mail.json")).mode & 0o777).toBe(0o600);
  });

  it("two gateways with one folder keep each other's servers", async () => {
    const dir = folder();
    const [a, b] = [await openToolPins(dir), await openToolPins(dir)];
    await a.set("mail", { read: "a" });
    await b.set("git", { log: "b" });
    await a.set("mail", { read: "c" });
    const both = await openToolPins(dir);
    expect(both.get("mail")).toEqual({ read: "c" });
    expect(both.get("git")).toEqual({ log: "b" });
  });

  it("knows no tool if a file or the folder is broken", async () => {
    const dir = folder();
    writeFileSync(join(dir, "mail.json"), '{"read": 1}');
    const events: string[] = [];
    const pins = await openToolPins(dir, (e) => events.push(e.event));
    expect(pins.get("mail")).toEqual({});
    expect(pins.get("git")).toBeUndefined();
    const file = join(dir, "mail.json");
    const none = await openToolPins(file, (e) => events.push(e.event));
    expect(none.get("git")).toEqual({});
    expect(events).toEqual(["tool_pins_unreadable", "tool_pins_unreadable"]);
  });
});
