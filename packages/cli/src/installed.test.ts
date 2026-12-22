import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installedCommand } from "@consent-layer/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { isInstalled } from "./installed.js";

let home: string;
let fixed: string;
let packed: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "consent-fixed-"));
  fixed = installedCommand({}, home);
  packed = join(home, "consent-layer.mjs");
  mkdirSync(dirname(fixed), { recursive: true });
  writeFileSync(packed, "the packed file");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
const installed = (file: string, env: NodeJS.ProcessEnv = {}) =>
  isInstalled(file, env, home);

it("accepts only the regular file at the fixed path", () => {
  expect(installed(fixed)).toBe(false);
  expect(installed(packed)).toBe(false);
  copyFileSync(packed, fixed);
  expect(installed(fixed)).toBe(true);
  expect(installed(packed)).toBe(false);
  // The same file, reached through a link: its real path is the installed one.
  symlinkSync(fixed, join(home, "shortcut"));
  expect(installed(join(home, "shortcut"))).toBe(true);
});

it("refuses a copy, a symlink and a hard link of the installed file", () => {
  copyFileSync(packed, fixed);
  const copy = join(home, "copy");
  copyFileSync(fixed, copy);
  expect(installed(copy)).toBe(false);
  linkSync(fixed, join(home, "hard"));
  expect(installed(join(home, "hard"))).toBe(false);
  // Whoever can write the other name changes what you run.
  expect(installed(fixed)).toBe(false);
});

it("refuses a symlink or a hard link to the packed file at the fixed path", () => {
  symlinkSync(packed, fixed);
  expect(installed(fixed)).toBe(false);
  unlinkSync(fixed);
  linkSync(packed, fixed);
  expect(installed(fixed)).toBe(false);
});

it("refuses a bin directory that is a link, and takes a linked config directory", () => {
  copyFileSync(packed, fixed);
  const bin = dirname(fixed);
  renameSync(bin, join(home, "elsewhere"));
  symlinkSync(join(home, "elsewhere"), bin, "dir");
  expect(installed(fixed)).toBe(false);
  unlinkSync(bin);
  renameSync(join(home, "elsewhere"), bin);
  renameSync(join(home, ".config"), join(home, "dotfiles"));
  symlinkSync(join(home, "dotfiles"), join(home, ".config"), "dir");
  expect(installed(fixed)).toBe(true);
});

it("follows XDG_CONFIG_HOME, as the key directory does", () => {
  copyFileSync(packed, fixed);
  const env = { XDG_CONFIG_HOME: join(home, "other") };
  expect(installed(fixed, env)).toBe(false);
});
