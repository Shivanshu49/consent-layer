import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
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
import { KEY_CLIS, spellings } from "../../core/test/cli-spellings.js";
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

it("starts the installed stdio gateway outside the checkout and protects Claude Desktop and Cursor settings offline", async () => {
  const home = realpathSync.native(
    mkdtempSync(join(tmpdir(), "consent-install-")),
  );
  homes.push(home);
  const keys = keyDirectory({}, home);
  mkdirSync(keys, { recursive: true, mode: 0o700 });
  writeFileSync(join(keys, "service.key"), randomBytes(32).toString("base64"), {
    mode: 0o600,
  });
  const cwd = join(home, "sample project");
  const appData =
    process.platform === "win32" ? join(home, "AppData", "Roaming") : undefined;
  const claudeFile = join(
    appData ?? join(home, "Library", "Application Support"),
    "Claude",
    "claude_desktop_config.json",
  );
  const globalCursorFile = join(home, ".cursor", "mcp.json");
  const projectCursorFile = join(cwd, ".cursor", "mcp.json");
  const original = JSON.stringify({
    mcpServers: {
      fixture: {
        command: process.execPath,
        args: [join(import.meta.dirname, "upstream.ts")],
        env: { FIXTURE_VALUE: "present" },
      },
    },
  });
  for (const configFile of [claudeFile, globalCursorFile, projectCursorFile]) {
    mkdirSync(dirname(configFile), { recursive: true });
    writeFileSync(configFile, original);
  }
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
  const childEnvBase = {
    HOME: home,
    USERPROFILE: home,
    ...(appData ? { APPDATA: appData } : {}),
  };
  const io = {
    env: { API_PORT: "1", ...(appData ? { APPDATA: appData } : {}) },
    cwd,
    home,
    assets,
    interactive: true,
    print: () => {},
    ask: () => Promise.resolve("install"),
  };
  expect(await runInstaller(["init"], io)).toBe(0);

  const LaunchEntry = z.object({
    command: z.string(),
    args: z.array(z.string()),
    env: z.record(z.string(), z.string()),
  });
  const readLaunch = (configFile: string, alias: string) =>
    z
      .object({
        mcpServers: z.record(z.string(), LaunchEntry),
      })
      .parse(JSON.parse(readFileSync(configFile, "utf8"))).mcpServers[alias]!;

  const claudeLaunch = readLaunch(claudeFile, "consent-layer");
  const globalCursorLaunch = readLaunch(globalCursorFile, "consent-layer");
  const projectCursorLaunch = readLaunch(
    projectCursorFile,
    "consent-layer-project",
  );
  for (const launch of [
    claudeLaunch,
    globalCursorLaunch,
    projectCursorLaunch,
  ]) {
    expect(
      existsSync(join(dirname(launch.args[0]!), "protected-checks.mjs")),
    ).toBe(true);
  }

  const verifyClient = async (
    launch: z.infer<typeof LaunchEntry>,
    expectedCwd: string,
    protectedFile: string,
  ) => {
    const client = new Client({ name: "mcp-client", version: "1" });
    const transport = new StdioClientTransport({
      ...launch,
      cwd: expectedCwd,
      env: { ...launch.env, ...childEnvBase },
      stderr: "ignore",
    });
    try {
      await client.connect(transport);
      const list = await client.listTools();
      expect(list.tools.map((tool) => tool.name)).toEqual([
        "fixture__read_file",
        "fixture__send_email",
        "fixture__run_command",
      ]);
      const call = (name: string, path: string) =>
        client.callTool({ name: "fixture__" + name, arguments: { path } });
      expect(await call("read_file", "sample.txt")).toMatchObject({
        content: [{ type: "text", text: expectedCwd }],
      });
      expect(await call("read_file", protectedFile)).toMatchObject({
        isError: true,
      });
      expect(await call("send_email", "sample.txt")).toMatchObject({
        isError: true,
      });
      for (const command of KEY_CLIS.flatMap(spellings))
        expect(
          JSON.stringify(
            await client.callTool({
              name: "fixture__run_command",
              arguments: { command },
            }),
          ),
          command,
        ).toContain("runs a Consent Layer command");
    } finally {
      await client.close();
    }
  };

  await verifyClient(claudeLaunch, home, claudeFile);
  await verifyClient(projectCursorLaunch, cwd, ".cursor/mcp.json");

  expect(
    await runInstaller(["uninstall"], {
      ...io,
      ask: () => Promise.resolve("uninstall"),
    }),
  ).toBe(0);
  for (const configFile of [claudeFile, globalCursorFile, projectCursorFile]) {
    expect(readFileSync(configFile, "utf8")).toBe(original);
  }
}, 30_000);
