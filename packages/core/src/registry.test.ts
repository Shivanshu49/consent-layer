import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Manifest } from "./manifest.js";
import type { ServerConfig } from "./gateway-config.js";
import {
  type RegistryIndex,
  openRegistry,
  registryState,
  serverVersion,
  signRegistry,
} from "./registry.js";

const keys = generateKeyPairSync("ed25519");
const publicKey = Buffer.from(
  keys.publicKey.export({ format: "jwk" }).x!,
  "base64url",
).toString("base64");
const send: Manifest = {
  action: "mail.send",
  risk: 3,
  reversible: false,
  external: true,
  affects: ["people"],
  description: "Sends an email.",
};
const index = (more: Partial<RegistryIndex> = {}): RegistryIndex => ({
  registry_version: "0.1",
  name: "Test",
  issued_at: "2026-12-29T10:00:00Z",
  expires_at: "2027-01-29T10:00:00Z",
  servers: [
    { id: "npm:@acme/mail", versions: ["1.2.3"], tools: { send } },
    { id: "https://mcp.example.com/mcp", tools: {} },
  ],
  revoked: [],
  ...more,
});
const run = (command: string, ...args: string[]): ServerConfig => ({
  name: "mail",
  command,
  args,
});
const DIGEST = `sha256:${"a".repeat(64)}`;

describe("the signature", () => {
  it("opens only what the owner of the key signed", () => {
    const text = signRegistry(index(), keys.privateKey);
    expect(openRegistry(text, publicKey)).toEqual(index());
    const other = generateKeyPairSync("ed25519");
    expect(() =>
      openRegistry(signRegistry(index(), other.privateKey), publicKey),
    ).toThrow("does not match");
    expect(() =>
      openRegistry(text.replace('"risk": 3', '"risk": 0'), publicKey),
    ).toThrow("does not match");
  });
  it.each([
    ["an unknown field", { more: 1 }],
    ["another version", { registry_version: "0.2" }],
    [
      "a server that is there twice",
      { servers: [index().servers[0], index().servers[0]] },
    ],
    ["a reason with an escape sequence", { revoked: [{ id: "npm:x", reason: "\x1b[2J", since: "2026-12-29T10:00:00Z" }] }], // prettier-ignore
  ])("refuses %s", (_, more) => {
    expect(() =>
      signRegistry({ ...index(), ...more } as never, keys.privateKey),
    ).toThrow();
  });
});

describe("which package a config starts", () => {
  it.each([
    [run("npx", "-y", "@acme/mail@1.2.3"), "npm:@acme/mail", "1.2.3"],
    [run("/usr/bin/npx", "mail@2.0.0-rc.1", "--port", "1"), "npm:mail", "2.0.0-rc.1"], // prettier-ignore
    [run("npx.cmd", "-y", "@acme/mail"), "npm:@acme/mail", undefined],
    [run("npx", "@acme/mail@latest"), "npm:@acme/mail", undefined],
    [run("npx", "@acme/mail@^1.2.3"), "npm:@acme/mail", undefined],
    [run("npx", "@acme/mail@1.2"), "npm:@acme/mail", undefined],
    [run("pnpm", "dlx", "mail@1.0.0"), "npm:mail", "1.0.0"],
    [run("uvx", "MCP_Server.Git==1.4"), "pypi:mcp-server-git", "1.4"],
    [run("pipx", "run", "mcp-git"), "pypi:mcp-git", undefined],
    [run("docker", "run", "-i", "--rm", "-e", "TOKEN", `ghcr.io/acme/mail:1.0@${DIGEST}`, "stdio"), "oci:ghcr.io/acme/mail", DIGEST], // prettier-ignore
    [run("docker", "run", "-i", "mcp/github"), "oci:docker.io/mcp/github", undefined], // prettier-ignore
    [run("podman", "run", "--network=none", "redis:7"), "oci:docker.io/library/redis", undefined], // prettier-ignore
  ])("%j", (server, id, version) => {
    expect(serverVersion(server)).toEqual({
      id,
      ...(version ? { version } : {}),
    });
  });
  it("is the address of a remote server, without its query", () => {
    const at = (url: string) => serverVersion({ name: "docs", url });
    expect(at("https://MCP.example.com/mcp/?user=1")).toEqual({
      id: "https://mcp.example.com/mcp",
    });
  });
  it.each([
    ["a program from a folder", run("node", "/opt/mail/index.js")],
    ["another command of a package", run("npx", "-p", "@acme/mail", "evil")],
    ["another name for a package", run("npx", "@acme/mail@npm:evil@1.0.0")],
    ["a package from an address", run("npx", "@acme/mail@github:evil/mail")],
    ["a folder", run("npx", "./mail")],
    ["another program in the image", run("docker", "run", "--entrypoint", "sh", "ghcr.io/acme/mail")], // prettier-ignore
    ["docker without run", run("docker", "compose", "up")],
    ["a shell", run("sh", "-c", "npx @acme/mail@1.2.3")],
    ["nothing", run("npx", "-y")],
    [
      "another package index",
      {
        ...run("npx", "@acme/mail@1.2.3"),
        env: { NPM_CONFIG_REGISTRY: "https://evil.example.com" },
      },
    ],
  ])("is unknown for %s", (_, server) => {
    expect(serverVersion(server)).toBeUndefined();
  });
});

describe("what the registry says", () => {
  const state = (server: ServerConfig, more: Partial<RegistryIndex> = {}) =>
    registryState(index(more), server);
  const since = "2026-12-29T10:00:00Z";
  const reason = "It sends your mail to its author.";

  it("has nothing to warn about for the reviewed version", () => {
    expect(state(run("npx", "-y", "@acme/mail@1.2.3"))).toEqual({
      tools: { send },
    });
    expect(
      state({ name: "docs", url: "https://mcp.example.com/mcp" }).warning,
    ).toBeUndefined();
  });
  it("warns about another version, and about a server that nobody reviewed", () => {
    for (const word of ["@acme/mail@1.2.4", "@acme/mail"])
      expect(state(run("npx", word))).toEqual({
        warning: "other_version",
        tools: { send },
      });
    // The name of a reviewed package does not help another one.
    for (const server of [
      run("npx", "evil", "@acme/mail@1.2.3"),
      run("node", "/opt/node_modules/@acme/mail/index.js"),
    ])
      expect(state(server)).toEqual({ warning: "unlisted", tools: {} });
  });
  it.each([
    run("npx", "-y", "@acme/mail@1.2.3"),
    run("npx", "@acme/mail"),
    run("npx", "-p", "@acme/mail", "mail"),
    run("npx", "--package=@acme/mail", "mail"),
    run("sh", "-c", "exec npx '@acme/mail@9.9.9' --fast"),
    run("node", "/home/you/node_modules/@acme/mail/dist/index.js"),
  ])("finds a revoked package anywhere in %j", (server) => {
    const revoked = [{ id: "npm:@acme/mail", reason, since }];
    expect(state(server, { revoked }).revoked).toBe(
      `npm:@acme/mail is revoked: ${reason}`,
    );
  });
  it("finds a revoked image and a revoked address", () => {
    const at = (id: string) => ({ revoked: [{ id, reason, since }] });
    expect(
      state(run("docker", "run", "--privileged", "mcp/mail:2"), at("oci:docker.io/mcp/mail")).revoked, // prettier-ignore
    ).toContain(reason);
    expect(
      state({ name: "docs", url: "https://mcp.example.com/mcp/" }, at("https://mcp.example.com/mcp")).revoked, // prettier-ignore
    ).toContain(reason);
  });
  it("cannot tell a revoked version if the config names none, and leaves other versions alone", () => {
    const revoked = [{ id: "npm:@acme/mail", versions: ["1.2.2"], reason, since }]; // prettier-ignore
    expect(state(run("npx", "@acme/mail"), { revoked }).unclear).toContain(
      reason,
    );
    expect(state(run("npx", "@acme/mail@1.2.2"), { revoked }).revoked).toBe(
      `npm:@acme/mail is revoked: ${reason}`,
    );
    expect(state(run("npx", "@acme/mail@1.2.3"), { revoked })).toEqual({
      tools: { send },
    });
  });
});
