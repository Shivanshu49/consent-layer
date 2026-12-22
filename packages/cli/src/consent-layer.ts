#!/usr/bin/env node
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { askLine } from "@consent-layer/core";
import { runCommand } from "./commands.js";

const code = await runCommand(process.argv.slice(2), import.meta.filename, {
  home: homedir(),
  cwd: process.cwd(),
  assets: import.meta.dirname,
  env: process.env,
  interactive: !!(process.stdin.isTTY && process.stdout.isTTY),
  print: (line) => console.log(line),
  async ask(question) {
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
});
if (code !== undefined) process.exitCode = code;
