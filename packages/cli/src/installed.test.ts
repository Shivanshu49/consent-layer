import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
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
/** `file` as node gets it: its real path is the program's own file. */
const installed = (file: string, env: NodeJS.ProcessEnv = {}, typed = file) =>
  isInstalled(file, typed, env, home);

it("accepts only the regular file at the fixed path", () => {
  expect(installed(fixed)).toBe(false);
  expect(installed(packed)).toBe(false);
  copyFileSync(packed, fixed);
  expect(installed(fixed)).toBe(true);
  expect(installed(packed)).toBe(false);
  // From the folder itself, and as a program that another one loads.
  expect(installed(fixed, {}, `${dirname(fixed)}/../bin/consent-layer`)).toBe(
    true,
  );
  expect(isInstalled(fixed, undefined, {}, home)).toBe(false);
  expect(installed(fixed, {}, packed)).toBe(false);
});

it("refuses the installed file under another name, which rule 1c would not know", () => {
  copyFileSync(packed, fixed);
  symlinkSync(fixed, join(home, "cl"));
  expect(installed(join(home, "cl"))).toBe(false);
  symlinkSync(dirname(fixed), join(home, "b"), "dir");
  expect(installed(join(home, "b", "consent-layer"))).toBe(false);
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
  // `cd` there and `./consent-layer`: node gives the real folder.
  const real = realpathSync.native(fixed);
  expect(real).toContain("dotfiles");
  expect(installed(real)).toBe(true);
});

it("follows XDG_CONFIG_HOME, as the key directory does", () => {
  copyFileSync(packed, fixed);
  const env = { XDG_CONFIG_HOME: join(home, "other") };
  expect(installed(fixed, env)).toBe(false);
});
