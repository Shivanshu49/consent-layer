import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { second } from "../../core/test/second-opinion.js";
import {
  type Config,
  ConfigSchema,
  loadOwnManifests,
  protectedPathsFor,
} from "../src/config.js";

/** What each program makes of the same config, the same environment and the same folder. */

const valid = second(
  "validConfig",
  (raw: unknown) => ConfigSchema.safeParse(raw).success,
);
const command = { name: "a", command: "x" };
const remote = (more: object) => ({
  servers: [{ name: "a", url: "https://docs.example.com/mcp", ...more }],
});

const cases: [string, unknown, boolean][] = [
  ["a header", remote({ headers: { "X-Team": "a" } }), true],
  [
    "a token in a header",
    remote({
      headers: { Authorization: { file: "a.token", prefix: "Bearer " } },
    }),
    true,
  ],
  ...["Host", "content-type", "Content-Length", "MCP-Session-Id", "accept"].map(
      (name) => [name, remote({ headers: { [name]: "a" } }), false] as [string, unknown, boolean],
    ), // prettier-ignore
  ["a header that is no name", remote({ headers: { "a b": "a" } }), false],
  ["a header with a line break", remote({ headers: { a: "a\nb" } }), false],
  ["a list as the config", [[command]], false],
  ["a list as a server", { servers: [["a", "x"]] }, false],
  ["a list as env", { servers: [{ ...command, env: [] }] }, false],
  [
    "a list as a token",
    { servers: [{ ...command, env: { T: ["a.token"] } }] },
    false,
  ],
  ["a list as headers", remote({ headers: [] }), false],
  ["a list as a header", remote({ headers: { "X-A": ["a"] } }), false],
  ["a list as provenance", { servers: [command], provenance: [] }, false],
  ["a list as aliases", { servers: [command], aliases: [] }, false],
  [
    "a list as a policy",
    { servers: [command], policies: [["p", "deny", "*"]] },
    false,
  ],
  [
    "a list as a condition",
    {
      servers: [command],
      policies: [
        { id: "p", effect: "deny", action: "*", when: [["to", "eq", "a"]] },
      ],
    },
    false,
  ],
  [
    "a list as a limit",
    { servers: [command], limits: [["l", "a.*", 1, "day"]] },
    false,
  ],
];
describe("both programs take the same config files", () => {
  it.each(cases)("%s", (_, raw, expected) => {
    expect(valid(raw)).toBe(expected);
  });
});

it("both protect the same paths, and each its own program", () => {
  const program = "/opt/consent/daemon";
  const link = "/home/me/bin/daemon";
  const paths = second(
    "protectedPaths",
    (
      config: object,
      file: string,
      env: Record<string, string>,
      home: string,
      cwd: string,
      ...own: string[]
    ) => [
      ...protectedPathsFor(config as Config, file, env, home, cwd)
        // Its own code. The daemon has one file, and perhaps a link to it.
        .paths.filter(
          (it) =>
            !["the Consent Layer hook", "the Consent Layer rules"].includes(
              it.label,
            ),
        ),
      ...own.map((path) => ({ path, label: "the Consent Layer daemon" })),
    ],
  );
  const home = "/home/me";
  const dir = "/home/me/project";
  const file = `${dir}/consent.config.json`;
  const config = { dir, state_dir: `${dir}/.consent-layer` };
  const env = {
    CLAUDE_CONFIG_DIR: "/etc/claude",
    CLAUDE_PROJECT_DIR: "/srv/p",
    XDG_CONFIG_HOME: "/etc/xdg",
  };
  expect(paths(config, file, {}, home, dir, program)).toContainEqual({
    path: program,
    label: "the Consent Layer daemon",
  });
  const own = { ...config, manifests_dir: `${dir}/manifests` };
  paths(own, file, env, home, "/srv/other", program, link);
  paths(own, file, { XDG_CONFIG_HOME: "relative" }, home, home, program);
});

it("both read the same manifests from a folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "consent-manifests-"));
  const manifest = (action: string) => ({
    manifest_version: "0.1",
    action,
    risk: 1,
    reversible: true,
    external: false,
    affects: [],
    description: "Something.",
  });
  const write = (name: string, it: unknown) =>
    writeFileSync(join(dir, name), JSON.stringify(it));
  write("b.json", [manifest("x.two"), manifest("x.three")]);
  write("a.json", manifest("x.one"));
  write("c.txt", manifest("x.four"));
  mkdirSync(join(dir, "d.json"));
  const elsewhere = mkdtempSync(join(tmpdir(), "consent-manifests-"));
  writeFileSync(join(elsewhere, "e"), JSON.stringify(manifest("x.five")));
  symlinkSync(join(elsewhere, "e"), join(dir, "e.json"));
  const read = second(
    "ownManifests",
    async (manifests_dir: string, aliases: Record<string, string>) =>
      (await loadOwnManifests({ manifests_dir, aliases })).manifests?.map(
        (it) => it.action,
      ),
  );
  expect(await read(dir, { "s.t": "x.three" })).toEqual([
    "x.one",
    "x.two",
    "x.three",
  ]);
  write("f.json", [manifest("x.six"), manifest("x.one")]);
  await expect(read(dir, {})).rejects.toThrow(/duplicate/i);
  write("f.json", [manifest("x.six"), { action: "x.seven" }]);
  await expect(read(dir, {})).rejects.toThrow();
});
