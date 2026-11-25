import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const dirs: string[] = [];
async function configFile(content: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "consent-config-"));
  dirs.push(dir);
  const file = join(dir, "consent.config.json");
  await writeFile(
    file,
    typeof content === "string" ? content : JSON.stringify(content),
  );
  return file;
}
afterAll(() =>
  Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))),
);

describe("loadConfig", () => {
  it("loads stdio and http servers and resolves paths against the config file", async () => {
    const file = await configFile({
      servers: [
        {
          name: "gmail",
          command: "node",
          args: ["gmail.js"],
          env: { TOKEN: "x" },
        },
        { name: "remote-docs", url: "https://mcp.example.com/mcp" },
      ],
      manifests_dir: "./manifests",
      aliases: { "gmail.send_email": "gmail.send" },
    });
    const config = await loadConfig(file);
    const dir = join(file, "..");
    expect(config.dir).toBe(dir);
    expect(config.manifests_dir).toBe(join(dir, "manifests"));
    expect(config.servers).toHaveLength(2);
    expect(config.aliases).toEqual({ "gmail.send_email": "gmail.send" });
  });

  it("defaults args and aliases", async () => {
    const config = await loadConfig(
      await configFile({ servers: [{ name: "fs", command: "fs-server" }] }),
    );
    expect(config.servers[0]).toEqual({
      name: "fs",
      command: "fs-server",
      args: [],
    });
    expect(config.aliases).toEqual({});
    expect(config.manifests_dir).toBeUndefined();
  });

  it.each([
    ["no servers", { servers: [] }],
    [
      "both command and url",
      { servers: [{ name: "a", command: "x", url: "https://a.b" }] },
    ],
    ["neither command nor url", { servers: [{ name: "a" }] }],
    ["an uppercase name", { servers: [{ name: "Gmail", command: "x" }] }],
    [
      "an underscore in the name",
      { servers: [{ name: "g_mail", command: "x" }] },
    ],
    [
      "duplicate names",
      {
        servers: [
          { name: "a", command: "x" },
          { name: "a", command: "y" },
        ],
      },
    ],
    ["a non-http url", { servers: [{ name: "a", url: "file:///etc/passwd" }] }],
    [
      "an unknown field",
      { servers: [{ name: "a", command: "x" }], sevrers: [] },
    ],
    [
      "a non-string env value",
      { servers: [{ name: "a", command: "x", env: { N: 1 } }] },
    ],
  ])("rejects %s", async (_name, content) => {
    await expect(loadConfig(await configFile(content))).rejects.toThrow(
      /^Invalid /,
    );
  });

  it("does not echo env values in errors", async () => {
    const file = await configFile({
      servers: [
        { name: "a", command: "x", env: { TOKEN: "sk-do-not-print" }, oops: 1 },
      ],
    });
    const error = (await loadConfig(file).catch((e: unknown) => e)) as Error;
    expect(error.message).not.toContain("sk-do-not-print");
  });

  it("reports unreadable or malformed files", async () => {
    await expect(
      loadConfig(join(tmpdir(), "consent-missing.json")),
    ).rejects.toThrow(/^Cannot read .*ENOENT/);
    await expect(loadConfig(await configFile("{ nope"))).rejects.toThrow(
      /^Cannot read /,
    );
  });
});
