#!/usr/bin/env node
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { askLine } from "@consent-layer/core";
import { runInstaller } from "./install.js";

process.exitCode = await runInstaller(process.argv.slice(2), {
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
