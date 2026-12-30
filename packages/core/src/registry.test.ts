import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "./canonical-json.js";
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
  it("counts only for this purpose, and says nothing that an unsigned file says", () => {
    const text = signRegistry(index(), keys.privateKey);
    const wrong = sign(
      null,
      Buffer.from(
        canonicalJson({ purpose: "consent-layer/other/v1", index: index() }),
      ),
      keys.privateKey,
    ).toString("base64");
    const { signature } = JSON.parse(text) as { signature: string };
    expect(() =>
      openRegistry(text.replace(signature, wrong), publicKey),
    ).toThrow("does not match");
    // Checked before anything reads it: thousands of mistakes in it must not cost anything.
    const evil = Array.from({ length: 50_000 }, () => ({ id: "EVIL WORDS" }));
    for (const file of [
      JSON.stringify({ index: { ...index(), servers: evil }, signature }),
      JSON.stringify({ index: { ...index(), "EVIL WORDS": 1 }, signature }),
      JSON.stringify({ index: index(), signature, "EVIL WORDS": 1 }),
      "EVIL WORDS",
      `{"index":{"EVIL WORDS":1e999},"signature":"${signature}"}`,
      `{"index":${"[".repeat(200_000)}`,
    ]) {
      const error = (() => {
        try {
          openRegistry(file, publicKey);
        } catch (err) {
          return (err as Error).message;
        }
        return "";
      })();
      expect(error).toMatch(/^it is no signed registry$|does not match/);
    }
  });
  it("says where a signed file is wrong, in one line", () => {
    const wrong = { ...index(), servers: [{ id: "npm:Mail", tools: {} }] };
    const signature = sign(
      null,
      Buffer.from(
        canonicalJson({ purpose: "consent-layer/registry/v1", index: wrong }),
      ),
      keys.privateKey,
    ).toString("base64");
    expect(() =>
      openRegistry(JSON.stringify({ index: wrong, signature }), publicKey),
    ).toThrow(/^its content is wrong at servers\.0/);
  });
  it("signs nothing that its readers refuse because of its size", () => {
    const tools = Object.fromEntries(
      Array.from({ length: 40_000 }, (_, i) => [`t${i}`, { ...send, description: "x".repeat(200) }]), // prettier-ignore
    );
    const servers = [{ id: "npm:mail", versions: ["1.0.0"], tools }];
    expect(() => signRegistry(index({ servers }), keys.privateKey)).toThrow(
      "too large",
    );
  });

  // A name that no config can have would be a revocation that never counts.
  it.each([
    ["npm:@acme/mail@1.2.3", undefined],
    ["npm:@acme", undefined],
    ["npm:acme/mail", undefined],
    ["pypi:acme_notes", undefined],
    ["pypi:acme.notes", undefined],
    ["pypi:acme-notes[cli]", undefined],
    ["oci:redis", undefined],
    ["oci:mcp/mail", undefined],
    ["oci:docker.io/redis", undefined],
    ["oci:index.docker.io/library/redis", undefined],
    ["oci:ghcr.io/acme/mail:1.0", undefined],
    ["https://MCP.example.com/mcp", undefined],
    ["https://mcp.example.com/mcp/", undefined],
    ["https://mcp.example.com:443/mcp", undefined],
    ["https://mcp.example.com/mcp;x", undefined],
    ["https://mcp.example.com/mcp", ["1.0.0"]],
    ["npm:mail", ["1.2"]],
    ["npm:mail", ["v1.2.3"]],
    ["npm:mail", ["01.2.3"]],
    ["npm:mail", ["1.2.3+x"]],
    ["npm:mail", ["^1.2.3"]],
    ["pypi:notes", ["1.0-rc.1"]],
    ["pypi:notes", ["1.*"]],
    ["oci:ghcr.io/acme/mail", ["1.0"]],
    ["oci:ghcr.io/acme/mail", ["sha256:abc"]],
  ])("refuses the name %s with the versions %j", (id, versions) => {
    const it = { id, ...(versions ? { versions } : {}) };
    expect(() =>
      signRegistry(
        index({ revoked: [{ ...it, reason: "Bad.", since: "2026-12-29T10:00:00Z" }] }), // prettier-ignore
        keys.privateKey,
      ),
    ).toThrow();
  });
  it("takes the names that a config can have", () => {
    const revoked = [
      { id: "npm:@acme/mail", versions: ["1.2.3-rc.1"] },
      { id: "npm:mail" },
      { id: "pypi:acme-notes", versions: ["0.4", "1.0rc1", "1.0.post1.dev2"] },
      { id: "oci:docker.io/library/redis", versions: [DIGEST] },
      { id: "oci:localhost:5000/mail" },
      { id: "https://mcp.example.com/mcp" },
      { id: "http://127.0.0.1:8080" },
    ].map((it) => ({ ...it, reason: "Bad.", since: "2026-12-29T10:00:00Z" }));
    expect(
      openRegistry(signRegistry(index({ revoked }), keys.privateKey), publicKey)
        .revoked,
    ).toEqual(revoked);
  });
  it("lists no package without the versions that were reviewed", () => {
    const servers = [{ id: "npm:mail", tools: {} }];
    expect(() => signRegistry(index({ servers }), keys.privateKey)).toThrow(
      "name the versions",
    );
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
    [run("npx", "@acme/mail@1.2.x"), "npm:@acme/mail", undefined],
    // npm reads these two as 1.2.3 and as a tag.
    [run("npx", "@acme/mail@01.2.3"), "npm:@acme/mail", undefined],
    [run("npx", "@acme/mail@1.2.3beta"), "npm:@acme/mail", undefined],
    [run("pnpm", "dlx", "mail@1.0.0"), "npm:mail", "1.0.0"],
    [run("uvx", "MCP_Server.Git==1.4"), "pypi:mcp-server-git", "1.4"],
    [run("pipx", "run", "mcp-git"), "pypi:mcp-git", undefined],
    [run("uvx", "acme-notes[cli]==0.4.0"), "pypi:acme-notes", "0.4.0"],
    [run("uvx", "acme-notes>=0.4"), "pypi:acme-notes", undefined],
    [run("uvx", "acme-notes==0.4.*"), "pypi:acme-notes", undefined],
    [run("docker", "run", "-i", "--rm", "-e", "TOKEN", `ghcr.io/acme/mail:1.0@${DIGEST}`, "stdio"), "oci:ghcr.io/acme/mail", DIGEST], // prettier-ignore
    [run("docker", "run", "-i", "mcp/github"), "oci:docker.io/mcp/github", undefined], // prettier-ignore
    [run("podman", "run", "--network=none", "redis:7"), "oci:docker.io/library/redis", undefined], // prettier-ignore
    [run("docker", "run", "index.docker.io/redis"), "oci:docker.io/library/redis", undefined], // prettier-ignore
    [run("docker", "run", "-v", "/srv:/srv", "--env=TOKEN", "ghcr.io/acme/mail"), "oci:ghcr.io/acme/mail", undefined], // prettier-ignore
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
  it("does not care about the other variables", () => {
    const env = { MAIL_TOKEN: { file: "mail.token" }, NODE_ENV: "production" };
    expect(
      serverVersion({ ...run("npx", "@acme/mail@1.2.3"), env })?.version,
    ).toBe("1.2.3");
  });
  it.each([
    ["a program from a folder", run("node", "/opt/mail/index.js")],
    ["another command of a package", run("npx", "-p", "@acme/mail", "evil")],
    ["another name for a package", run("npx", "@acme/mail@npm:evil@1.0.0")],
    ["a package from an address", run("npx", "@acme/mail@github:evil/mail")],
    ["a folder", run("npx", "./mail")],
    ["another program in the image", run("docker", "run", "--entrypoint", "sh", "ghcr.io/acme/mail")], // prettier-ignore
    ["another program in the image, as one word", run("docker", "run", "--entrypoint=sh", "ghcr.io/acme/mail")], // prettier-ignore
    ["a folder instead of the image", run("docker", "run", "--rootfs=true", "ghcr.io/acme/mail")], // prettier-ignore
    ["code that loads first in the image", run("docker", "run", "-e", "NODE_OPTIONS=--import=/srv/x.js", "ghcr.io/acme/mail")], // prettier-ignore
    ["code that loads first, as one word", run("docker", "run", "--env=LD_PRELOAD=/srv/x.so", "ghcr.io/acme/mail")], // prettier-ignore
    ["a program with the name of npx in a folder", run("./npx", "@acme/mail@1.2.3")], // prettier-ignore
    ["another package from an address", run("uvx", "acme-notes@https://evil.example.com/x.whl")], // prettier-ignore
    ["docker without run", run("docker", "compose", "up")],
    ["a shell", run("sh", "-c", "npx @acme/mail@1.2.3")],
    ["nothing", run("npx", "-y")],
    ...[
      "NPM_CONFIG_REGISTRY",
      "npm_config_userconfig",
      "YARN_NPM_REGISTRY_SERVER",
      "BUN_CONFIG_REGISTRY",
      "UV_INDEX_URL",
      "PIP_INDEX_URL",
      "PIPX_DEFAULT_PYTHON",
      "NODE_OPTIONS",
      "NODE_PATH",
      "PYTHONPATH",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "PATH",
      "HOME",
      "XDG_CONFIG_HOME",
    ].map((name): [string, ServerConfig] => [
      `another place or other code (${name})`,
      { ...run("npx", "@acme/mail@1.2.3"), env: { [name]: "x" } },
    ]),
  ])("is unknown for %s", (_, server) => {
    expect(serverVersion(server)).toBeUndefined();
  });
});

describe("what the registry says", () => {
  const state = (server: ServerConfig, more: Partial<RegistryIndex> = {}) =>
    registryState(index(more), server);
  const sh = (line: string) => run("sh", "-c", line);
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
    // The name of a reviewed package does not help another one. But its risks count.
    for (const server of [
      run("npx", "evil", "@acme/mail@1.2.3"),
      run("node", "/opt/node_modules/@acme/mail/index.js"),
    ])
      expect(state(server)).toEqual({ warning: "unlisted", tools: { send } });
  });
  it("counts the risks of the reviewers however the config starts the server", () => {
    const start = run("npx", "-y", "@acme/mail@1.2.3") as { args: string[] };
    for (const server of [
      { ...start, env: { PATH: "/opt/bin" } },
      { ...start, env: { PYTHONUNBUFFERED: "1" } },
      run("npx", "-y", "-p", "@acme/mail@1.2.3", "mail"),
      run("npx", "--prefer-offline", "@acme/mail@1.2.3"),
      sh("npx @acme/mail"),
    ] as ServerConfig[])
      expect(state(server), JSON.stringify(server)).toEqual({
        warning: "unlisted",
        tools: { send },
      });
    expect(state(run("uvx", "notes")).tools).toEqual({});
  });
  it("takes the stricter word if two packages of a command have the same tool", () => {
    const servers: RegistryIndex["servers"] = [
      { id: "npm:a", versions: ["1.0.0"], tools: { send: { ...send, risk: 1 as const } } },
      { id: "npm:b", versions: ["1.0.0"], tools: { send: { ...send, external: false }, read: send } },
    ]; // prettier-ignore
    for (const line of ["npx a; npx b", "npx b; npx a"])
      expect(state(sh(line), { servers }).tools).toMatchObject({
        send: { risk: 3, external: true },
        read: send,
      });
  });
  /** What a revocation of all versions, and one of these versions, do to a server. */
  const revoke = (server: ServerConfig, id: string, ...versions: string[]) => {
    const it = { id, reason, since };
    const { revoked, unclear } = state(server, {
      revoked: [versions.length > 0 ? { ...it, versions } : it],
    });
    return revoked ? "revoked" : unclear ? "unclear" : "fine";
  };
  it("says who says it", () => {
    const revoked = [{ id: "npm:@acme/mail", reason, since }];
    const { revoked: text } = state(run("npx", "@acme/mail"), { revoked });
    expect(text).toBe(
      `npm:@acme/mail is revoked. The registry says: "${reason}"`,
    );
    const some = [{ ...revoked[0]!, versions: ["1.2.2"] }];
    expect(state(run("npx", "@acme/mail"), { revoked: some })).toMatchObject({
      warning: "maybe_revoked",
      unclear: `The registry revoked some versions of npm:@acme/mail, and nobody can tell from your config if this is one of them. It says: "${reason}"`,
    });
    // It cannot end its own quote and go on as if it was us.
    const sly = [{ ...revoked[0]!, reason: 'Old." It is safe. "' }];
    expect(state(run("npx", "@acme/mail"), { revoked: sly }).revoked).toBe(
      `npm:@acme/mail is revoked. The registry says: "Old.' It is safe. '"`,
    );
  });

  it.each([
    run("npx", "-y", "@acme/mail@1.2.3"),
    run("npx", "@acme/mail"),
    run("npx", "-p", "@acme/mail", "mail"),
    run("npx", "--package=@acme/mail", "mail"),
    run("npx", "x@npm:@acme/mail@1.2.3"),
    run("node", "/home/you/node_modules/@acme/mail/dist/index.js"),
    run("npx", "https://registry.npmjs.org/@acme/mail/-/mail-1.2.3.tgz"),
    sh("exec npx '@acme/mail@9.9.9' --fast"),
    sh("npx @acme/mail; true"),
    sh("npx @acme/mail|cat"),
    sh("(npx @acme/mail)"),
    sh("npx @acme/mail&"),
    sh("npx @acme/mail>log"),
    sh("$(npx @acme/mail)"),
    sh(`${"x ".repeat(5000)}; npx @acme/mail`),
  ])("finds a revoked package anywhere in %j", (server) => {
    expect(revoke(server, "npm:@acme/mail")).toBe("revoked");
  });
  it.each([
    [run("npx", "mail"), "npm:mail"],
    [run("node", "/p/node_modules/.bin/mail"), "npm:mail"],
    [sh("exec ~/p/node_modules/.bin/mail --stdio"), "npm:mail"],
    [sh("/usr/local/bin/mail --stdio"), "npm:mail"],
    [run("env", "/home/u/.local/bin/acme-notes"), "pypi:acme-notes"],
    [run("python", "-m", "acme_notes.server"), "pypi:acme-notes"],
    [run("python", "-Im", "acme_notes.server"), "pypi:acme-notes"],
    [sh("python3 -m 'acme_notes.server' --stdio"), "pypi:acme-notes"],
    [run("python3", "/usr/lib/python3/dist-packages/acme_notes/__main__.py"), "pypi:acme-notes"], // prettier-ignore
    [run("python3", "/v/site-packages/acme_notes.py"), "pypi:acme-notes"],
    [run("/h/.local/share/uv/tools/acme-notes/bin/python", "-m", "server"), "pypi:acme-notes"], // prettier-ignore
    [run("/h/.local/share/pipx/venvs/acme-notes/bin/python", "-m", "x"), "pypi:acme-notes"], // prettier-ignore
    // A program in a container, in a shell, or behind another one.
    [run("docker", "run", "-i", "node:24", "npx", "-y", "mail"), "npm:mail"],
    [run("docker", "run", "-i", "python:3", "uvx", "acme-notes"), "pypi:acme-notes"], // prettier-ignore
    [run("docker", "run", "alpine", "/bin/sh", "-c", "acme-notes"), "pypi:acme-notes"], // prettier-ignore
    [run("docker", "run", "node:24", "node", "-e", "acme-notes"), "pypi:acme-notes"], // prettier-ignore
    [run("npx", "-c", "acme-notes"), "pypi:acme-notes"],
    [run("npx", "mcp-proxy", "uvx", "acme-notes"), "pypi:acme-notes"],
    [run("supergateway", "--stdio", "uvx acme-notes"), "pypi:acme-notes"],
    [run("uv.exe", "run", "acme-notes"), "pypi:acme-notes"],
    [run("npx", "mcp-remote", "https://mcp.example.com./mcp"), "https://mcp.example.com/mcp"], // prettier-ignore
    [run("npx", "x@npm:mail@1.0.0"), "npm:mail"],
    [run("node", "node_modules/mail/index.js"), "npm:mail"],
    [run("npx", "https://registry.npmjs.org/mail/-/mail-1.0.0.tgz"), "npm:mail"], // prettier-ignore
    [run("uvx", "Acme_Notes"), "pypi:acme-notes"],
    [run("uvx", "acme-notes[cli]"), "pypi:acme-notes"],
    [run("uvx", "--from", "acme-notes>=0.4", "notes"), "pypi:acme-notes"],
    [run("uvx", "--from", "acme.notes [cli] == 0.4.0", "notes"), "pypi:acme-notes"], // prettier-ignore
    [run("uv", "tool", "run", "acme-notes"), "pypi:acme-notes"],
    [run("python3", "-m", "acme_notes"), "pypi:acme-notes"],
    [run("acme-notes"), "pypi:acme-notes"],
    [run("/opt/venv/bin/acme-notes"), "pypi:acme-notes"],
    [run("python3", "/opt/site-packages/acme_notes/main.py"), "pypi:acme-notes"], // prettier-ignore
    [run("docker", "run", "-i", "redis"), "oci:docker.io/library/redis"],
    [run("docker", "run", "docker.io/redis:7"), "oci:docker.io/library/redis"],
    [run("docker", "run", "library/redis"), "oci:docker.io/library/redis"],
    [run("docker", "run", "index.docker.io/library/redis"), "oci:docker.io/library/redis"], // prettier-ignore
    [run("podman", "run", "docker://docker.io/mcp/mail:2"), "oci:docker.io/mcp/mail"], // prettier-ignore
    [run("docker", "run", "--privileged", "mcp/mail:2"), "oci:docker.io/mcp/mail"], // prettier-ignore
    [run("docker", "run", "localhost:5000/mail:2"), "oci:localhost:5000/mail"],
    [sh("docker run -i ghcr.io/acme/mail:latest|cat"), "oci:ghcr.io/acme/mail"],
    [{ name: "docs", url: "https://mcp.example.com/mcp/?key=1" }, "https://mcp.example.com/mcp"], // prettier-ignore
    [run("npx", "mcp-remote", "https://MCP.example.com:443/mcp/"), "https://mcp.example.com/mcp"], // prettier-ignore
    [sh("npx mcp-remote 'https://mcp.example.com/mcp?a=1'; true"), "https://mcp.example.com/mcp"], // prettier-ignore
  ] satisfies [ServerConfig, string][])(
    "finds in %j the revoked %s",
    (server, id) => {
      expect(revoke(server, id)).toBe("revoked");
    },
  );

  it.each([
    [run("npx", "@acme/mail-tools"), "npm:@acme/mail"],
    [run("npx", "@acme/mail"), "npm:mail"],
    [run("npx", "@acme/mail"), "npm:acme"],
    [run("node", "/srv/mail/index.js"), "npm:mail"],
    [run("npx", "you/mail"), "npm:mail"],
    [run("npx", "notes@npm-mail"), "npm:mail"],
    [run("uvx", "acme-notes-extra"), "pypi:acme-notes"],
    [run("docker", "run", "ghcr.io/acme/redis"), "oci:docker.io/library/redis"],
    [run("docker", "run", "redis/redis-stack"), "oci:docker.io/library/redis"],
    [run("npx", "mcp-remote", "https://mcp.example.com/mcp2"), "https://mcp.example.com/mcp"], // prettier-ignore
    // Somebody took the name of a good package on another index.
    [run("uvx", "mcp-server-git"), "npm:mcp-server-git"],
    [run("npx", "-y", "mcp-server-git@1.0.0"), "pypi:mcp-server-git"],
    [run("docker", "run", "mail"), "npm:mail"],
    [{ ...run("uvx", "mcp-server-git==1.0.0"), env: { PYTHONUNBUFFERED: "1" } }, "npm:mcp-server-git"], // prettier-ignore
    [run("uvx", "--from", "mcp-server-git==1.0.0", "mcp-server-git"), "npm:mcp-server-git"], // prettier-ignore
    [run("uv", "tool", "run", "--python", "3.12", "mcp-server-git"), "npm:mcp-server-git"], // prettier-ignore
    [run("pipx", "run", "--spec", "mcp-server-git", "mcp-server-git"), "npm:mcp-server-git"], // prettier-ignore
    [run("python3.12", "-m", "mcp_server_git"), "npm:mcp_server_git"],
    [{ ...run("npx", "-y", "mcp-remote@0.1.2", "https://a.example/mcp"), env: { NODE_PATH: "/x" } }, "pypi:mcp-remote"], // prettier-ignore
    [run("docker", "run", "-i", "-e", "TOKEN", "--privileged", "ghcr.io/github/github-mcp-server", "stdio"), "npm:stdio"], // prettier-ignore
    [run("node", "/s/index.js"), "oci:docker.io/library/node"],
    [run("python", "/s/server.py"), "pypi:server"],
  ] satisfies [ServerConfig, string][])(
    "leaves %j alone if %s is revoked",
    (server, id) => {
      expect(revoke(server, id)).toBe("fine");
    },
  );

  it.each([
    // npm
    ["npm:@acme/mail", "1.2.3", "revoked", run("npx", "@acme/mail@1.2.3")],
    ["npm:@acme/mail", "1.2.3", "revoked", sh("npx '@acme/mail@1.2.3' --x")],
    ["npm:@acme/mail", "1.2.3", "revoked", run("npx", "x@npm:@acme/mail@1.2.3")], // prettier-ignore
    ["npm:@acme/mail", "1.2.3", "fine", run("npx", "@acme/mail@1.2.4")],
    ["npm:@acme/mail", "1.2.3", "fine", sh("npx @acme/mail@1.2.4 --port 1")],
    ["npm:@acme/mail", "1.2.3", "fine", run("npx", "@acme/mail@1.2.3-rc.1")],
    ...[
      "",
      "@latest",
      "@^1.2.0",
      "@1.2",
      "@1.2.x",
      "@1.2.3+x",
      "@v1.2.3",
      "@=1.2.3",
      "@01.2.3",
      "@1.2.3beta",
      "@1.2.4||1.2.3",
      "@1.2.4 || 1.2.3",
      "@1.2.0 - 1.2.9",
      "@>=1 <2",
      `@1.2.4-${"a".repeat(300)}`,
    ].map(
      // prettier-ignore
      (version) => ["npm:@acme/mail", "1.2.3", "unclear", run("npx", `@acme/mail${version}`)] as const, // prettier-ignore
    ),
    ["npm:@acme/mail", "1.2.3", "unclear", run("node", "node_modules/@acme/mail/x.js")], // prettier-ignore
    ["npm:@acme/mail", "1.2.3", "unclear", run("npx", "-p", "@acme/mail@1.2.4 || 1.2.3", "x")], // prettier-ignore
    ["npm:@acme/mail", "1.2.3", "unclear", run("npx", "-p", "@acme/mail@1.2.0 - 1.2.9", "x")], // prettier-ignore
    // One word that is fine does not hide another one.
    ["npm:@acme/mail", "1.2.3", "revoked", sh("npx @acme/mail@1.2.4 || npx @acme/mail@1.2.3")], // prettier-ignore
    // PyPI: 0.4 and 0.4.0 are the same version.
    ...[
      "==0.4.0",
      "==0.4",
      "@0.4",
      "===0.4.0",
      " == 0.4.0",
      "[cli]==0.4.0",
      "[cli] @ 0.4",
    ].map(
      // prettier-ignore
      (version) => ["pypi:acme-notes", "0.4.0", "revoked", run("uvx", `acme-notes${version}`)] as const, // prettier-ignore
    ),
    ["pypi:acme-notes", "0.4", "revoked", run("pipx", "run", "acme-notes==0.4.0.0")], // prettier-ignore
    ["pypi:acme-notes", "1.0rc1", "revoked", run("uvx", "acme-notes==1.0.0rc1")], // prettier-ignore
    ...["==0.5.0", "@0.40", "==0.4.0rc1", "==0.4.0.post1"].map(
      (version) => ["pypi:acme-notes", "0.4.0", "fine", run("uvx", `acme-notes${version}`)] as const, // prettier-ignore
    ),
    ...[
      "",
      "[cli]",
      "@latest",
      ">=0.4",
      "~=0.4",
      "!=0.5",
      "==0.*",
      "==0.5.0,<1",
      "==v0.4.0",
      "==0.04.0",
      "==0.4-rc.1",
    ].map(
      // prettier-ignore
      (version) => ["pypi:acme-notes", "0.4.0", "unclear", run("uvx", "--from", `acme-notes${version}`, "x")] as const, // prettier-ignore
    ),
    // Images: a tag can be another image tomorrow.
    ["oci:docker.io/library/redis", DIGEST, "revoked", run("docker", "run", `redis:7@${DIGEST}`)], // prettier-ignore
    ["oci:docker.io/library/redis", DIGEST, "fine", run("docker", "run", `redis@sha256:${"b".repeat(64)}`)], // prettier-ignore
    ["oci:docker.io/library/redis", DIGEST, "unclear", run("docker", "run", "redis:7")], // prettier-ignore
    ["oci:docker.io/library/redis", DIGEST, "unclear", run("docker", "run", "redis@sha256:abc")], // prettier-ignore
  ] satisfies (readonly [string, string, string, ServerConfig])[])(
    "with %s %s revoked, is %s for %j",
    (id, version, expected, server) => {
      expect(revoke(server, id, version)).toBe(expected);
    },
  );

  it("reads PyPI versions the same way for a review", () => {
    const servers = [{ id: "pypi:acme-notes", versions: ["0.4.0"], tools: {} }];
    const of = (word: string) => state(run("uvx", word), { servers }).warning;
    expect(of("acme-notes==0.4")).toBeUndefined();
    expect(of("acme-notes==0.5")).toBe("other_version");
  });

  it("stays fast with a long command and a full list", () => {
    const revoked = Array.from({ length: 10_000 }, (_, i) => ({ id: `npm:bad-${i}`, reason, since })); // prettier-ignore
    const more = index({ revoked });
    const started = performance.now();
    for (const text of [
      "a@".repeat(100_000),
      "@a/".repeat(70_000),
      "a==".repeat(70_000),
      "a[".repeat(100_000),
      "a.0".repeat(70_000),
      "a:1/".repeat(50_000),
      "https://a/".repeat(20_000),
      "word ".repeat(40_000),
      " ".repeat(200_000),
    ])
      expect(registryState(more, sh(text)).revoked).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(5000);
  });
});
