import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installedCommand } from "@consent-layer/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runCommand } from "./commands.js";
import type { Terminal } from "./install.js";

const FIXED_ONLY = [
  "approve", "deny", "cancel", "kill-switch", "revisions", "gateways", "audit",
  "enroll", "passkeys", "setup", "doctor", "phone", "hook",
]; // prettier-ignore

let home: string;
let output: string[];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "consent-commands-"));
  output = [];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
const run = (
  argv: string[],
  file = import.meta.filename,
  platform: NodeJS.Platform = "linux",
) =>
  runCommand(
    argv,
    file,
    {
      home,
      cwd: home,
      env: {},
      assets: home,
      interactive: false,
      print: (line) => output.push(line),
      ask: () => Promise.reject(new Error("asked")),
    } satisfies Terminal,
    platform,
    file,
  );

it.each(FIXED_ONLY)("%s runs from the installed path only", async (name) => {
  expect(await run([name, "\u001b[2K--secret-looking"])).toBe(1);
  expect(output[0]).toBe(`Not run. ${name} runs from its installed path only:`);
  // Never the arguments: only names from the list are printed.
  expect(output.join("\n")).not.toContain("secret-looking");
});

it.each(FIXED_ONLY)("%s says that Windows is not supported", async (name) => {
  expect(await run([name], import.meta.filename, "win32")).toBe(1);
  expect(output).toEqual([
    `${name} is not supported on Windows yet. No files changed.`,
  ]);
});

it("runs init and uninstall from anywhere, on Windows too", async () => {
  for (const name of ["init", "uninstall"])
    expect(await run([name], import.meta.filename, "win32")).toBe(1);
  expect(output).toEqual([
    "Run this command in an interactive terminal.",
    "Run this command in an interactive terminal.",
  ]);
});

it("lists the commands for anything else, compile and the migration step included", async () => {
  for (const argv of [[], ["compile"], ["migrate"], ["toString"], ["--help"]])
    expect(await run(argv)).toBe(2);
  const usage = output.slice(0, 5).join("\n");
  for (const name of FIXED_ONLY) expect(usage).toContain(name);
  expect(usage).not.toMatch(/compile|migrate/);
});

it("runs from the installed path", async () => {
  const fixed = installedCommand({}, home);
  mkdirSync(dirname(fixed), { recursive: true, mode: 0o700 });
  copyFileSync(import.meta.filename, fixed);
  expect(await run(["hook", "install"], fixed)).toBe(1);
  expect(output).toEqual(["Run this command in an interactive terminal."]);
});
