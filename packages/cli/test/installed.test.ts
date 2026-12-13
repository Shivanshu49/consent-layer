import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { keyDirectory } from "@consent-layer/core";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { runInstaller } from "../src/install.js";

const assets = join(import.meta.dirname, "../dist");
const homes: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const home of homes.splice(0))
    rmSync(home, { recursive: true, force: true });
});

it("refuses piped confirmation at the executable", () => {
  const run = spawnSync(process.execPath, [join(assets, "cli.mjs"), "init"], {
    input: "install\n",
    encoding: "utf8",
  });
  expect(run.error).toBeUndefined();
  expect(run.status).toBe(1);
  expect(run.stdout, run.stderr).toContain("interactive terminal");
  expect(run.stderr).toBe("");
});

it("starts the installed stdio gateway outside the checkout and protects the client settings offline", async () => {
  const home = mkdtempSync(join(tmpdir(), "consent-install-"));
  homes.push(home);
  const keys = keyDirectory({}, home);
  mkdirSync(keys, { recursive: true, mode: 0o700 });
  writeFileSync(join(keys, "service.key"), randomBytes(32).toString("base64"), {
    mode: 0o600,
  });
  const cwd = join(home, "sample project");
  mkdirSync(join(cwd, ".cursor"), { recursive: true });
  const file = join(cwd, ".cursor", "mcp.json");
  const original = JSON.stringify({
    mcpServers: {
      fixture: {
        command: process.execPath,
        args: [join(import.meta.dirname, "upstream.ts")],
        env: { FIXTURE_VALUE: "present" },
      },
    },
  });
  writeFileSync(file, original);
  // Only the installer sees this response. The child process cannot reach an API at port 1.
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      Response.json({
        confirmed_revision: null,
        pending_revisions: [],
        policies: [],
        limits: [],
      }),
    ),
  );
  const io = {
    env: { API_PORT: "1" },
    cwd,
    home,
    assets,
    interactive: true,
    print: () => {},
    ask: () => Promise.resolve("install"),
  };
  expect(await runInstaller(["init"], io)).toBe(0);
  const launch = z
    .object({
      mcpServers: z.object({
        "consent-layer-project": z.object({
          command: z.string(),
          args: z.array(z.string()),
          env: z.record(z.string(), z.string()),
        }),
      }),
    })
    .parse(JSON.parse(readFileSync(file, "utf8"))).mcpServers[
    "consent-layer-project"
  ];
  expect(
    existsSync(join(dirname(launch.args[0]!), "protected-checks.mjs")),
  ).toBe(true);
  const client = new Client({ name: "mcp-client", version: "1" });
  const transport = new StdioClientTransport({
    ...launch,
    cwd: home,
    env: { ...launch.env, HOME: home, USERPROFILE: home },
    stderr: "ignore",
  });
  try {
    await client.connect(transport);
    const list = await client.listTools();
    expect(list.tools.map((tool) => tool.name)).toEqual([
      "fixture__read_file",
      "fixture__send_email",
    ]);
    const call = (name: string, path: string) =>
      client.callTool({ name: "fixture__" + name, arguments: { path } });
    expect(await call("read_file", "sample.txt")).toMatchObject({
      content: [{ type: "text", text: cwd }],
    });
    expect(await call("read_file", ".cursor/mcp.json")).toMatchObject({
      isError: true,
    });
    expect(await call("send_email", "sample.txt")).toMatchObject({
      isError: true,
    });
  } finally {
    await client.close();
  }
  expect(
    await runInstaller(["uninstall"], {
      ...io,
      ask: () => Promise.resolve("uninstall"),
    }),
  ).toBe(0);
  expect(readFileSync(file, "utf8")).toBe(original);
}, 20_000);
