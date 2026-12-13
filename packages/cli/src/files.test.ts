import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { POLICY_SAVE_FILE } from "@consent-layer/core";
import { applyChanges, snapshot } from "./files.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "consent-swap-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("reverts earlier changes if a subsequent file is busy and leaves the existing temporary file alone", () => {
  const changes = ["first", "second"].map((name) => {
    const folder = join(root, name);
    mkdirSync(folder);
    const path = join(folder, "mcp.json");
    writeFileSync(path, "original");
    return {
      before: snapshot(path),
      after: Buffer.from("changed"),
      mode: 0o600,
    };
  });
  const busy = join(root, "second", POLICY_SAVE_FILE);
  writeFileSync(busy, "keep me");
  expect(() => applyChanges(changes)).toThrow();
  for (const change of changes)
    expect(readFileSync(change.before.path, "utf8")).toBe("original");
  expect(readFileSync(busy, "utf8")).toBe("keep me");
  expect(existsSync(join(root, "first", POLICY_SAVE_FILE))).toBe(false);
});
