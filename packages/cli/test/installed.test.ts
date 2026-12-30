import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { keyDirectory, toolHash } from "@consent-layer/core";
import { loadConfig } from "@consent-layer/gateway";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { makeCheckout } from "../../core/test/checkout.js";
import { KEY_CLIS, forms, spellings } from "../../core/test/cli-spellings.js";
import { provenResponse } from "../../gateway/test/proves.js";
import { runInstaller } from "../src/install.js";
import { newHome, pack } from "./pack.js";

const assets = join(import.meta.dirname, "../dist");
/** What locks you out or deletes your data. */
const AGENT_NEVER = [
  "setup --rotate postgres.password",
  "setup --rotate postgres-app.password",
  "setup --rotate redis.password",
  "delete-data",
  "export ./all.jsonl",
  "erase all",
];
const homes: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const home of homes.splice(0))
    rmSync(home, { recursive: true, force: true });
});

it("refuses piped confirmation at the executable", () => {
  const run = spawnSync(
    process.execPath,
    [join(assets, "consent-layer.mjs"), "init"],
    { input: "install\n", encoding: "utf8" },
  );
  expect(run.error).toBeUndefined();
  expect(run.status).toBe(1);
  expect(run.stdout, run.stderr).toContain("interactive terminal");
  expect(run.stderr).toBe("");
});

/** npm with nothing of this machine's: no settings, no cache, no network, no pnpm variables. */
function npm(home: string, ...args: string[]) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name)),
  );
  return spawnSync("npm", [...args, "--offline", "--no-audit", "--no-fund"], {
    cwd: home,
    encoding: "utf8",
    shell: process.platform === "win32",
    env: {
      ...env,
      HOME: home,
      USERPROFILE: home,
      npm_config_userconfig: join(home, ".npmrc"),
      npm_config_cache: join(home, "cache"),
      npm_config_prefix: join(home, "global"),
      npm_config_update_notifier: "false",
    },
  });
}

/** The packed package, installed each way npm does it: the package's folder for each. */
function installPackage(home: string) {
  const tarball = basename(pack(home));
  mkdirSync(join(home, "app"));
  for (const args of [
    ["install", "--prefix", "app", `./${tarball}`],
    ["install", "-g", `./${tarball}`],
  ]) {
    const run = npm(home, ...args);
    expect(run.status, run.stderr).toBe(0);
  }
  // It has no command here: it prints how to use it. npx keeps its copy in the cache.
  const npx = npm(
    home,
    "exec",
    "--yes",
    `--package=./${tarball}`,
    "--",
    "consent-layer",
  );
  expect(npx.stdout, npx.stderr).toContain("consent-layer init");
  const [hash] = readdirSync(join(home, "cache", "_npx"));
  const folders = {
    node_modules: join(home, "app", "node_modules", "consent-layer"),
    global: join(
      home,
      "global",
      process.platform === "win32" ? "" : "lib",
      "node_modules",
      "consent-layer",
    ),
    npx: join(home, "cache", "_npx", hash!, "node_modules", "consent-layer"),
    // Nothing in this path says whose it is: only its package.json does.
    renamed: join(home, "vendor", "tool"),
  };
  cpSync(folders.global, folders.renamed, { recursive: true });
  return folders;
}

it("starts the installed stdio gateway outside the checkout and protects Claude Desktop and Cursor settings offline", async () => {
  const home = newHome();
  homes.push(home);
  const keys = keyDirectory({}, home);
  mkdirSync(keys, { recursive: true, mode: 0o700 });
  const service = randomBytes(32);
  writeFileSync(join(keys, "service.key"), service.toString("base64"), {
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
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    Promise.resolve(
      provenResponse(service, url, init, {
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
  // What the commands below name, in both working directories.
  makeCheckout(home);
  makeCheckout(cwd);
  for (const root of [home, cwd]) {
    // A name planted in one of its dist folders does not hide it.
    writeFileSync(
      join(root, "packages/core/dist/package.json"),
      '{"name":"shop"}',
    );
    writeFileSync(join(root, "apps/api/dist/setup.js"), "");
    mkdirSync(join(root, "lib"));
    // It says it is empty and never ends: reading all of it kills the gateway.
    if (process.platform === "linux")
      symlinkSync("/proc/self/pagemap", join(root, "lib/package.json"));
  }
  const packages = installPackage(home);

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
        "action_status",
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
      const says = async (
        command: string | Record<string, unknown>,
        tries = 5,
      ): Promise<string> => {
        const result = await client.callTool({
          name: "fixture__run_command",
          arguments: typeof command === "string" ? { command } : command,
        });
        const text = JSON.stringify(result);
        // On a busy machine a check can go over its 50 ms: that call is blocked too, but the
        // answer says nothing about the rule, so ask again.
        if (tries === 1 || !text.includes("check took too long")) return text;
        expect(result.isError, text).toBe(true);
        return says(command, tries - 1);
      };
      // First: every call after it is still answered.
      if (process.platform === "linux")
        expect(await says("node -r ./lib/x.js test.js")).toContain(
          "couldn't read",
        );
      for (const params of KEY_CLIS.flatMap(spellings).flatMap(forms))
        expect(await says(params), JSON.stringify(params)).toContain(
          "runs a Consent Layer command",
        );
      // It refuses these without a terminal, and an agent can make one.
      const own = `${keys.replaceAll("\\", "/")}/bin/consent-layer`;
      for (const rest of AGENT_NEVER) {
        for (const command of [
          `${own} ${rest}`,
          `echo 'delete data' | ${own} ${rest}`,
          `script -qec "${own} ${rest}" /dev/null`,
        ])
          for (const params of forms(command)) {
            const said = await says(params);
            expect(said, JSON.stringify(params)).toContain('"isError":true');
            expect(said, JSON.stringify(params)).toMatch(
              /protected|Consent Layer/,
            );
          }
        expect(await says(`npx consent-layer ${rest}`)).toMatch(
          /mentions consent-layer.*needs your review/,
        );
      }
      const checkout = expectedCwd.replaceAll("\\", "/");
      for (const command of [
        "node -r ./packages/core/dist/index.js -e 1",
        "node --import ./packages/c*e/dist/index.js -e 1",
        `node -e "import('${checkout}/packages/core/dist/index.js')"`,
      ])
        for (const params of forms(command))
          expect(await says(params), JSON.stringify(params)).toContain(
            "loads Consent Layer's own code",
          );
      expect(await says("node apps/api/dist/setup")).toContain(
        "runs a Consent Layer command",
      );
      for (const folder of Object.values(packages)) {
        const dist = `${folder.replaceAll("\\", "/")}/dist`;
        for (const command of [
          `node ${dist}/consent-layer.mjs approve X`,
          `node -r ./x.cjs ${dist}/consent-layer.mjs approve X`,
          `node < ${dist}/consent-layer.mjs`,
          `cp ${dist}/consent-layer.mjs ./x.mjs`,
          `node ${dist}/con*.mjs approve X`,
        ])
          expect(await says(command), command).toContain(
            "runs a Consent Layer command",
          );
        for (const command of [
          `node -e "import('${dist}/gateway.mjs')"`,
          `node -r ${dist}/gateway.mjs -e 1`,
        ])
          expect(await says(command), command).toContain(
            "loads Consent Layer's own code",
          );
      }
      expect(
        await says("node ./cache/_npx/*/*/c*/dist/*.mjs approve X"),
      ).toContain(
        expectedCwd === home
          ? "runs a Consent Layer command"
          : "high-risk action",
      );
      // Another file of the same shape gets the answer any command gets after a read.
      for (const command of [
        "node apps/api/dist/main.js",
        "node -r ./x.cjs apps/web/dist/main.js",
      ])
        for (const params of [...forms(command), { command, cwd: "apps" }])
          expect(await says(params), JSON.stringify(params)).toContain(
            "high-risk action",
          );
    } finally {
      await client.close();
    }
  };

  // Without the API, the gateway offers what it knows from the API's last answer.
  const direct = new Client({ name: "test", version: "1" });
  await direct.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dirname, "upstream.ts")],
      stderr: "ignore",
    }),
  );
  const { tools } = await direct.listTools();
  await direct.close();
  const known = Object.fromEntries(tools.map((t) => [t.name, toolHash(t)]));
  const knows = async (config: string, pins: Record<string, string>) => {
    const { state_dir } = await loadConfig(config);
    mkdirSync(join(state_dir, "tools"), { recursive: true });
    writeFileSync(join(state_dir, "tools/fixture.json"), JSON.stringify(pins));
  };
  await knows(claudeLaunch.args[2]!, known);
  await verifyClient(claudeLaunch, home, claudeFile);
  await knows(projectCursorLaunch.args[2]!, known);
  await verifyClient(projectCursorLaunch, cwd, ".cursor/mcp.json");

  // This tool is not the one that you know.
  await knows(projectCursorLaunch.args[2]!, { read_file: "0".repeat(64) });
  const client = new Client({ name: "mcp-client", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        ...projectCursorLaunch,
        cwd,
        env: { ...projectCursorLaunch.env, ...childEnvBase },
        stderr: "ignore",
      }),
    );
    const said = await client.callTool({
      name: "fixture__read_file",
      arguments: { path: "sample.txt" },
    });
    expect(said).toMatchObject({ isError: true });
    expect(JSON.stringify(said)).toContain("has not reviewed this tool");
  } finally {
    await client.close();
  }

  expect(
    await runInstaller(["uninstall"], {
      ...io,
      ask: () => Promise.resolve("uninstall"),
    }),
  ).toBe(0);
  for (const configFile of [claudeFile, globalCursorFile, projectCursorFile]) {
    expect(readFileSync(configFile, "utf8")).toBe(original);
  }
}, 60_000);
