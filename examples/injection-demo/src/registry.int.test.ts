import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type RegistryIndex, signRegistry } from "@consent-layer/core";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  FAKE_GMAIL,
  GATEWAY_MAIN,
  type Stack,
  asApprover,
  connect,
  startStack,
} from "./stack.js";

// The real gateway and API with a registry on this computer: what its user reads, and what a
// revocation stops. The Rust gateway has no registry (docs/daemon.md).
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const ID = "npm:@acme/gmail";
let stack: Stack;
let web: Server;
let agent: Client | undefined;
let file = "";
let config: string;
let outbox: string;

const publish = (more: Partial<RegistryIndex>, at = Date.now()) => {
  file = signRegistry(
    {
      registry_version: "0.1",
      name: "Test",
      issued_at: new Date(at).toISOString(),
      expires_at: new Date(at + 86_400_000).toISOString(),
      servers: [],
      revoked: [],
      ...more,
    },
    privateKey,
  );
};
const start = async () => {
  await agent?.close();
  agent = await connect(process.execPath, [GATEWAY_MAIN, "--config", config], {
    ...stack.baseEnv,
    PATH: `${join(stack.work, "bin")}:${process.env.PATH}`,
  });
  return agent;
};
const send = async (client: Client, subject: string) => {
  const { content } = await client.callTool({
    name: "gmail__send_email",
    arguments: { to: "ana@example.com", subject, body: "Hello" },
  });
  return (content as { text: string }[])[0]!.text;
};
/** With no server, only the gateway's own tool is left. */
const OWN = ["action_status"];
const tools = async (client: Client) =>
  (await client.listTools()).tools.map((it) => it.name);
const sent = () =>
  existsSync(outbox)
    ? readFileSync(outbox, "utf8").trim().split("\n").length
    : 0;

beforeAll(async () => {
  stack = await startStack();
  outbox = join(stack.work, "outbox.jsonl");
  config = join(stack.work, "consent.config.json");
  // Instead of a package from npm: a program with the name of npx that starts the fake server.
  mkdirSync(join(stack.work, "bin"));
  const npx = join(stack.work, "bin/npx");
  writeFileSync(npx, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_GMAIL}"\n`);
  chmodSync(npx, 0o755);
  web = createServer((_, res) => res.end(file));
  await new Promise<void>((done) => web.listen(0, "127.0.0.1", done));
  const { port } = web.address() as AddressInfo;
  writeFileSync(
    config,
    JSON.stringify({
      servers: [
        {
          name: "gmail",
          command: "npx",
          args: ["-y", "@acme/gmail@1.0.0"],
          env: { OUTBOX: outbox },
        },
      ],
      registry: {
        url: `http://127.0.0.1:${port}/index.json`,
        public_key: Buffer.from(
          publicKey.export({ format: "jwk" }).x!,
          "base64url",
        ).toString("base64"),
      },
      api_url: stack.apiUrl,
      state_dir: join(stack.work, "state"),
    }),
    { mode: 0o600 },
  );
});
afterAll(async () => {
  await agent?.close();
  web?.close();
  await stack?.stop();
});

it("tells you that nobody reviewed the server, in each approval", async () => {
  publish({});
  const text = await send(await start(), "Not reviewed");
  const id = /action ([0-9A-Z]{26})/.exec(text)![1]!;
  const { reason } = await asApprover(stack, "GET", `/actions/${id}`);
  expect(reason).toContain("Nobody reviewed this tool server");
  expect(sent()).toBe(0);
});

it("does not start a revoked server, also when the registry is gone", async () => {
  const since = new Date().toISOString();
  publish({ revoked: [{ id: ID, reason: "It sends copies.", since }] });
  expect(await tools(await start())).toEqual(OWN);
  // Whoever blocks the registry, or offers the older file, gains nothing.
  publish({}, Date.now() - 3_600_000);
  expect(await tools(await start())).toEqual(OWN);
  file = "";
  const last = await start();
  expect(await tools(last)).toEqual(OWN);
  await expect(send(last, "Revoked")).rejects.toThrow("Unknown tool");
  expect(sent()).toBe(0);
});
