#!/usr/bin/env node
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { askLine } from "@consent-layer/core";
import { runCommand } from "./commands.js";
import type { Stack } from "./stack.js";

/** packages/cli/stack.json, put here by build.ts. */
declare const CONSENT_LAYER_STACK: Stack;

const io = {
  home: homedir(),
  cwd: process.cwd(),
  assets: import.meta.dirname,
  env: process.env,
  interactive: !!(process.stdin.isTTY && process.stdout.isTTY),
  print: (line: string) => console.log(line),
  async ask(question: string) {
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      return await askLine(rl, question);
    } finally {
      rl.close();
    }
  },
};
const code = await runCommand(
  process.argv.slice(2),
  import.meta.filename,
  io,
  process.platform,
  process.argv[1],
  CONSENT_LAYER_STACK,
);
if (code !== undefined) process.exitCode = code;
