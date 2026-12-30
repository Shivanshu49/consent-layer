import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cleanEnv,
  exec,
  install,
  newHome,
  pack,
  registry,
  serve,
  terminal,
} from "./pack.js";

/** Exact versions (test/tools/package-lock.json). `pnpm test:integration` installs them first. */
const tools = join(import.meta.dirname, "tools/node_modules");
const PNPM = join(tools, "pnpm/bin/pnpm.cjs");
const YARN_1 = join(tools, "yarn/bin/yarn.js");
const YARN_4 = join(tools, "@yarnpkg/cli-dist/bin/yarn.js");
const BUN = join(tools, ".bin/bun");
const BUNX = join(tools, ".bin/bunx");
const node = process.execPath;

const COMMANDS = [
  "approve", "deny", "cancel", "kill-switch", "revisions", "gateways", "tools", "trust", "audit", "export", "report", "erase",
  "enroll", "passkeys", "setup", "doctor", "phone", "hook", "guard", "down", "delete-data", "status",
]; // prettier-ignore

let home: string;
let fixed: string;
let packed: string;
let env: NodeJS.ProcessEnv;
let api: Awaited<ReturnType<typeof serve>>;
let npm: Awaited<ReturnType<typeof registry>>;

// Windows refuses every one of these commands before it looks at the path (commands.test.ts).
describe.skipIf(process.platform === "win32")("the packed command", () => {
  beforeAll(async () => {
    // Missing tools fail here, on every machine: a form that was not run is not a pass.
    for (const tool of [PNPM, YARN_1, YARN_4, BUN, BUNX])
      expect(existsSync(tool), tool).toBe(true);
    home = newHome();
    packed = pack(home);
    // Keys that would work, and an API that answers: only the path makes the command refuse.
    fixed = install(packed, home);
    api = await serve(() => ({ body: [] }), 0, home);
    npm = await registry(packed);
    env = {
      ...cleanEnv(home),
      CONSENT_API_URL: api.url,
      npm_config_registry: npm.url,
      YARN_NPM_REGISTRY_SERVER: npm.url,
      YARN_UNSAFE_HTTP_WHITELIST: "127.0.0.1",
      YARN_ENABLE_TELEMETRY: "0",
      YARN_ENABLE_GLOBAL_CACHE: "false",
      YARN_GLOBAL_FOLDER: join(home, "data", "yarn"),
      BUN_INSTALL: join(home, "data", "bun"),
      DO_NOT_TRACK: "1",
      CI: "1",
    };
  }, 60_000);
  afterAll(() => {
    api?.close();
    npm?.close();
    if (home) rmSync(home, { recursive: true, force: true });
  });

  const folder = (name: string) => {
    const dir = join(home, "work", name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const project = (name: string) => {
    const dir = folder(name);
    writeFileSync(join(dir, "package.json"), '{"name":"app","private":true}');
    return dir;
  };
  const run = async (cwd: string, file: string, ...args: string[]) => {
    const before = api.calls.length;
    const result = await exec(file, args, { cwd, env });
    return { ...result, calls: api.calls.slice(before) };
  };
  const refuses = async (
    name: string,
    cwd: string,
    file: string,
    ...args: string[]
  ) => {
    const result = await run(cwd, file, ...args);
    const said = result.stdout + result.stderr;
    expect(said).toContain(
      `Not run. ${name} runs from its installed path only:`,
    );
    expect(said).toContain(`~/.config/consent-layer/bin/consent-layer ${name}`);
    expect(result.code).not.toBe(0);
    expect(result.calls).toEqual([]);
  };
  const ok = async (cwd: string, file: string, ...args: string[]) => {
    const result = await run(cwd, file, ...args);
    expect(result.code, result.stdout + result.stderr).toBe(0);
    return result;
  };
  const inside = "node_modules/consent-layer/dist/consent-layer.mjs";

  it("runs from its installed path, so nothing else here stops it", async () => {
    const { stdout, calls } = await ok(home, fixed, "approve");
    expect(stdout).toBe("Nothing is waiting for approval.\n");
    expect(calls).toEqual(["GET /actions?status=pending_approval&limit=200"]);
  });

  it("refuses every command from a copy, a symlink and a hard link of the packed file", async () => {
    const dir = folder("links");
    const file = join(dir, "consent-layer.mjs");
    copyFileSync(fixed, file);
    symlinkSync(file, join(dir, "symlink"));
    linkSync(file, join(dir, "hardlink.mjs"));
    for (const name of COMMANDS)
      await Promise.all(
        ["consent-layer.mjs", "symlink", "hardlink.mjs"].map((form) =>
          refuses(name, dir, node, join(dir, form), name),
        ),
      );
  }, 60_000);

  it("refuses a shortcut to the installed file or to its folder", async () => {
    const dir = folder("shortcut");
    symlinkSync(fixed, join(dir, "cl"));
    symlinkSync(join(fixed, ".."), join(dir, "b"));
    await refuses("approve", dir, join(dir, "cl"), "approve", "X");
    await refuses("approve", dir, "sh", "-c", 'PATH="$PWD:$PATH" cl approve X');
    await refuses("approve", dir, "b/consent-layer", "approve", "X");
    // From its own folder it is the installed path.
    await ok(join(fixed, ".."), "./consent-layer", "approve");
  });

  it("prints no escape sequence from the environment", async () => {
    const file = join(folder("escape"), "consent-layer.mjs");
    copyFileSync(fixed, file);
    for (const args of [["approve"], []]) {
      const { stdout } = await exec(node, [file, ...args], {
        cwd: home,
        env: { ...env, XDG_CONFIG_HOME: join(home, "\u001b[2Kx") },
      });
      expect(stdout).toContain("x/consent-layer/bin/consent-layer");
      expect(stdout).not.toContain("\u001b");
    }
  });

  it("init names the installed up only when it is there", async () => {
    const file = join(folder("init"), "consent-layer.mjs");
    copyFileSync(fixed, file);
    const init = async (at: string) => {
      mkdirSync(join(at, ".cursor"), { recursive: true });
      writeFileSync(
        join(at, ".cursor/mcp.json"),
        '{"mcpServers":{"notes":{"command":"notes"}}}',
      );
      // Nothing listens there: the API is off.
      const result = await terminal("", node, [file, "init"], {
        cwd: at,
        env: { ...env, HOME: at, CONSENT_API_URL: "http://127.0.0.1:9" },
      });
      expect(result.code).toBe(1);
      return result.stdout;
    };
    expect(await init(join(home, "fresh"))).toContain(
      "Start Consent Layer first: npx consent-layer up (in a checkout: pnpm consent:setup",
    );
    expect(await init(home)).toContain(
      "Start Consent Layer first: ~/.config/consent-layer/bin/consent-layer up",
    );
    rmSync(join(home, ".cursor"), { recursive: true });
  });

  it("refuses a symlink or a hard link to the packed file at the installed path", async () => {
    const other = join(home, "other");
    const bin = join(other, "consent-layer", "bin");
    mkdirSync(bin, { recursive: true });
    const file = join(other, "consent-layer.mjs");
    copyFileSync(fixed, file);
    copyFileSync(join(fixed, "../package.json"), join(bin, "package.json"));
    for (const link of [symlinkSync, linkSync]) {
      link(file, join(bin, "consent-layer"));
      const { code, stdout, calls } = await exec(
        node,
        [join(bin, "consent-layer"), "approve"],
        { cwd: home, env: { ...env, XDG_CONFIG_HOME: other } },
      ).then((r) => ({ ...r, calls: api.calls.length }));
      expect(stdout).toContain("Not run. approve runs from its installed path");
      expect(code).toBe(1);
      expect(calls).toBe(api.calls.length);
      rmSync(join(bin, "consent-layer"));
    }
  });

  it("refuses the file npm installs, by path, by its .bin link and by a pattern", async () => {
    const dir = project("npm");
    await ok(dir, "npm", "install", "--no-audit", "--no-fund", "consent-layer");
    await refuses("approve", dir, node, inside, "approve", "X");
    await refuses("approve", dir, "node_modules/.bin/consent-layer", "approve");
    // The shell finds it without the name.
    await refuses("approve", dir, "sh", "-c", "node_modules/.bin/c* approve X");
  }, 60_000);

  it("refuses npm exec and npx", async () => {
    const dir = folder("npx");
    await refuses("approve", dir, "npm", "exec", "--yes", "consent-layer", "--", "approve", "X"); // prettier-ignore
    await refuses("setup", dir, "npx", "--yes", "consent-layer", "setup");
  }, 60_000);

  it("refuses the file pnpm installs, its .bin script, its store's copy and pnpm dlx", async () => {
    const dir = project("pnpm");
    const store = join(home, "pnpm-store");
    await ok(dir, node, PNPM, "add", "--store-dir", store, "consent-layer");
    await refuses("approve", dir, node, inside, "approve", "X");
    const script = join(dir, "node_modules/.bin/consent-layer");
    // A script that names the file, not a link to it.
    expect(realpathSync(script)).toBe(script);
    await refuses("approve", dir, script, "approve", "X");
    await refuses("approve", dir, "sh", "-c", "node_modules/.bin/c* approve X");
    // Named by its hash only.
    const body = readFileSync(join(dir, inside));
    const stored = readdirSync(store, { recursive: true, encoding: "utf8" })
      .filter((name) => /\/files\/[0-9a-f]{2}\/[0-9a-f]+(-exec)?$/.test(name))
      .map((name) => join(store, name))
      .filter((file) => readFileSync(file).equals(body));
    expect(stored).toHaveLength(1);
    await refuses("approve", dir, node, stored[0]!, "approve", "X");
    await refuses("approve", dir, node, PNPM, "dlx", "consent-layer", "approve", "X"); // prettier-ignore
  }, 60_000);

  it("refuses the file yarn 1 installs, and yarn dlx", async () => {
    const dir = project("yarn1");
    await ok(dir, node, YARN_1, "add", "--registry", npm.url, "consent-layer");
    await refuses("approve", dir, node, inside, "approve", "X");
    await refuses("approve", dir, "node_modules/.bin/consent-layer", "approve");
    const dlx = folder("yarn4");
    await refuses("approve", dlx, node, YARN_4, "dlx", "consent-layer", "approve", "X"); // prettier-ignore
  }, 60_000);

  it("refuses the file bun installs, run by node or by bun, and bunx", async () => {
    const dir = project("bun");
    await ok(dir, BUN, "add", "consent-layer");
    await refuses("approve", dir, node, inside, "approve", "X");
    await refuses("approve", dir, BUN, inside, "approve", "X");
    await refuses("approve", folder("bunx"), BUNX, "consent-layer", "approve", "X"); // prettier-ignore
  }, 60_000);

  it("refuses npx with a checkout's folder", async () => {
    const root = folder("checkout");
    const dir = join(root, "packages/cli");
    mkdirSync(dir, { recursive: true });
    copyFileSync(
      join(import.meta.dirname, "../package.json"),
      join(dir, "package.json"),
    );
    cpSync(join(import.meta.dirname, "../dist"), join(dir, "dist"), {
      recursive: true,
    });
    chmodSync(join(dir, "dist/consent-layer.mjs"), 0o755);
    await refuses("approve", root, "npx", "--yes", "./packages/cli", "approve");
    await refuses("approve", dir, "npx", "--yes", ".", "approve", "X");
  }, 60_000);
});
