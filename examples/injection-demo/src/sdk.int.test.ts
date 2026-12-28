import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  heldParamsHash,
  readKeyFile,
  requestBinding,
  signServiceToken,
} from "@consent-layer/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { GATEWAY_MAIN, type Stack, startStack } from "./stack.js";

// Both SDKs' own examples, with the real command, API and database.
const PYTHON = fileURLToPath(
  new URL("../../../packages/sdk-python", import.meta.url),
);
const TYPESCRIPT = fileURLToPath(
  new URL("../../../packages/sdk-ts/examples/invoice.ts", import.meta.url),
);
const EXAMPLES: [string, string, string[]][] = [
  ["Python", "uv", ["run", "--locked", "--project", PYTHON, join(PYTHON, "examples/invoice.py")]],
  ["TypeScript", process.execPath, [TYPESCRIPT]],
]; // prettier-ignore

let stack: Stack;
let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  stack = await startStack();
  // Where `up` installs the command. Here it starts the one of this checkout.
  const bin = join(stack.keys, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "consent-layer"),
    `#!/bin/sh\n[ "$1" = guard ] && exec "${process.execPath}" "${GATEWAY_MAIN.replace(/main\.js$/, "sdk-main.js")}"\n`,
    { mode: 0o755 },
  );
  env = { ...stack.baseEnv, CONSENT_API_URL: stack.apiUrl };
});
afterAll(() => stack?.stop());

async function user(method: "GET" | "POST", path: string, body?: object) {
  const token = signServiceToken(
    readKeyFile("approver", join(stack.keys, "approver.key")),
    "approver",
    Date.now(),
    requestBinding(method, path, body),
  );
  const reply = await fetch(stack.apiUrl + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!reply.ok) throw new Error(`${path}: ${await reply.text()}`);
  return (await reply.json()) as Record<string, unknown>;
}

const waiting = async () =>
  (await user("GET", "/actions?status=pending_approval")) as unknown as {
    id: string;
    agent: string;
    tool: string;
  }[];

function start(command: string, args: string[]) {
  const child: ChildProcess = spawn(command, args, { env, cwd: stack.work });
  let out = "";
  child.stdout?.on("data", (data) => (out += String(data)));
  child.stderr?.on("data", (data) => (out += String(data)));
  const ended = new Promise<string>((done) =>
    child.once("close", () => done(out)),
  );
  return { ended, sofar: () => out };
}

it.each(EXAMPLES)(
  "%s: the email goes out once, after you approve it, and never if you deny it",
  async (_, command, args) => {
    // Its first start installs what it needs, so do not count that.
    if (command === "uv")
      execFileSync("uv", ["sync", "--locked", "--project", PYTHON], {
        stdio: "ignore",
      });
    for (const answer of ["approve", "deny"]) {
      const example = start(command, args);
      await expect.poll(waiting, { timeout: 10_000 }).toHaveLength(1);
      const [asked] = await waiting();
      expect(asked).toMatchObject({
        ...{ agent: "sdk:invoice-agent", tool: "send_message" },
      });
      expect(example.sofar()).toBe("");
      const { id } = asked!;
      const { params } = await user("GET", `/actions/${id}/params`);
      expect(params).toMatchObject({
        ...{ to: "ada@example.com", subject: "Invoice 7" },
      });
      if (answer === "approve") {
        const content_hash = heldParamsHash(params);
        await user("POST", `/actions/${id}/approve`, { content_hash });
        expect(await example.ended).toBe(
          "Sent to ada@example.com: Invoice 7\n",
        );
        expect(await user("GET", `/actions/${id}`)).toMatchObject({
          status: "done",
        });
      } else {
        await user("POST", `/actions/${id}/deny`, {});
        expect(await example.ended).toBe(
          `Consent Layer blocked this call. Check action ${id}.\n`,
        );
      }
      // It did not ask again.
      expect(await waiting()).toEqual([]);
    }
  },
);
