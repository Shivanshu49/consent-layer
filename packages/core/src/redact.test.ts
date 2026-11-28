import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  REDACTED,
  isContentKey,
  isSecretPath,
  looksSecret,
  redactParams,
  redactSecretText,
  showWrittenContent,
  writeContents,
} from "./redact.js";

describe("looksSecret", () => {
  it.each([
    "api_key",
    "apiKey",
    "x-api-key",
    "key",
    "access_token",
    "refreshToken",
    "password",
    "userPassword",
    "client_secret",
    "Authorization",
    "auth",
    "cookie",
    "set-cookie",
    "credentials",
    "private_key",
    "session_id",
    "jwt",
  ])("treats %s as secret", (name) => {
    expect(looksSecret(name)).toBe(true);
  });

  it.each([
    "to",
    "subject",
    "monkey",
    "keyword",
    "author",
    "channel",
    "path",
    "amount",
  ])("treats %s as safe", (name) => {
    expect(looksSecret(name)).toBe(false);
  });
});

describe("redactParams", () => {
  const manifest = {
    risk: 0 as const,
    params_preview: ["to", "subject", "api_key", "cc", "options"],
  };

  it("keeps only params_preview names and redacts the rest", () => {
    expect(
      redactParams(
        { to: "a@x.com", subject: "Hi", body: "secret plans" },
        manifest,
      ),
    ).toEqual({ to: "a@x.com", subject: "Hi", body: REDACTED });
  });

  it("redacts everything when there is no manifest or no params_preview", () => {
    expect(redactParams({ to: "a@x.com" })).toEqual({ to: REDACTED });
    expect(redactParams({ to: "a@x.com" }, { risk: 0 })).toEqual({
      to: REDACTED,
    });
  });

  it("redacts credential-like names even when params_preview lists them", () => {
    expect(redactParams({ api_key: "sk-123" }, manifest)).toEqual({
      api_key: REDACTED,
    });
  });

  it("clips long strings and long arrays", () => {
    const result = redactParams(
      {
        subject: "x".repeat(500),
        cc: Array.from({ length: 25 }, (_, i) => `u${i}@x.com`),
      },
      manifest,
    );
    expect(result.subject).toBe(`${"x".repeat(200)}…`);
    expect(result.cc).toHaveLength(21);
    expect((result.cc as string[])[20]).toBe("…(+5 more)");
  });

  it("redacts credential-like keys and deep values inside a shown object", () => {
    expect(
      redactParams(
        {
          options: {
            retries: 2,
            token: "t",
            a: { b: { kept: 1, c: { x: 1 } } },
          },
        },
        manifest,
      ),
    ).toEqual({
      options: {
        retries: 2,
        token: REDACTED,
        a: { b: { kept: 1, c: REDACTED } },
      },
    });
  });

  it("handles missing and non-object params", () => {
    expect(redactParams(undefined)).toEqual({});
    expect(redactParams("raw", manifest)).toEqual({ "(params)": REDACTED });
    expect(redactParams(["a"], manifest)).toEqual({ "(params)": REDACTED });
  });
});

describe("written content never reaches a preview, a log or the audit log", () => {
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const secret = "OPENAI_API_KEY=sk-live-abc123SECRETVALUE";

  it("summarises content keys as bytes and sha256, even when a manifest lists them", () => {
    const manifest = {
      risk: 0 as const,
      params_preview: ["path", "content", "edits", "files"],
    };
    const out = redactParams(
      {
        path: ".env",
        content: secret,
        edits: [{ oldText: "api_key: sk-live-OLD", newText: "x" }],
        files: [{ path: "a.js", content: secret }],
      },
      manifest,
    );
    expect(JSON.stringify(out)).not.toContain("sk-live");
    expect(out.path).toBe(".env");
    expect(out.content).toBe(
      `[content: ${Buffer.byteLength(secret)} bytes, sha256 ${sha(secret)}]`,
    );
    expect(out.edits).toMatch(/^\[content: \d+ bytes, sha256 [0-9a-f]{64}\]$/);
    expect(out.files).toEqual([
      {
        path: "a.js",
        content: `[content: ${Buffer.byteLength(secret)} bytes, sha256 ${sha(secret)}]`,
      },
    ]);
  });

  it("summarises content params that are not in the preview too", () => {
    expect(
      redactParams({ content: "x" }, { risk: 0 as const, params_preview: [] }),
    ).toEqual({
      content: `[content: 1 bytes, sha256 ${sha("x")}]`,
    });
  });

  it.each([
    "content",
    "file_content",
    "fileContents",
    "edits",
    "oldText",
    "new_text",
    "old_string",
    "patch",
  ])("treats %s as written content", (name) => {
    expect(isContentKey(name)).toBe(true);
  });

  it.each(["text", "body", "message", "subject", "path", "contentType"])(
    "does not treat %s as written content",
    (name) => {
      expect(isContentKey(name)).toBe(false);
    },
  );
});

describe("redactSecretText: what the approval view may show of written content", () => {
  it.each([
    ["key: sk-ant-api03-abcdefghijklmnop", "key: [redacted]"],
    ["token ghp_abcdefghijklmnopqrstuvwxyz0123", "token [redacted]"],
    ["slack xoxb-123456789012-abcdefghij", "slack [redacted]"],
    ["aws AKIAABCDEFGHIJKLMNOP done", "aws [redacted] done"],
    [
      "//registry.npmjs.org/:_authToken=npm_abcdef",
      "//registry.npmjs.org/:_authToken=[redacted]",
    ],
    ["db password: hunter2", "db password: [redacted]"],
    [
      "export OPENAI_API_KEY=sk-x\nNODE_ENV=production",
      "export OPENAI_API_KEY=[redacted]\nNODE_ENV=[redacted]",
    ],
    [
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
      "jwt [redacted JWT]",
    ],
    [
      "-----BEGIN PRIVATE KEY-----\nMIIEvQ\n-----END PRIVATE KEY-----\nafter",
      "[redacted PEM block]\nafter",
    ],
    ["blob Zx9Kq2Lm8Np4Rt6Vw1Yb3Cd5Ef7Gh0Jk", "blob [redacted]"],
  ])("redacts %j", (text, expected) => {
    expect(redactSecretText(text)).toBe(expected);
  });

  it("leaves ordinary text alone", () => {
    const script = "#!/bin/sh\nset -e\npnpm install\npnpm test -- --run\n";
    expect(redactSecretText(script)).toBe(script);
  });
});

describe("isSecretPath: files whose content the approval view never shows", () => {
  it.each([
    ".env",
    "app/.env.local",
    "certs/server.pem",
    "tls.key",
    "~/.ssh/id_ed25519",
    ".npmrc",
    "/home/u/.netrc",
    "credentials.json",
    "~/.aws/credentials",
    "config/secrets.yml",
    "~/.docker/config.json",
    "~/.kube/config",
  ])("%s is a secrets file", (path) => {
    expect(isSecretPath(path)).toBe(true);
  });

  it.each(["run.sh", "src/app.ts", "README.md", "package.json", "Makefile"])(
    "%s is not",
    (path) => {
      expect(isSecretPath(path)).toBe(false);
    },
  );
});

describe("writeContents: what a write puts on disk, with the file it goes to", () => {
  it("finds content at any depth, with the nearest path", () => {
    expect(
      writeContents({
        path: "run.sh",
        content: "echo hi",
        edits: [{ oldText: "a", newText: "b" }],
        files: [{ path: "x.js", content: "1" }],
        message: "not content",
      }),
    ).toEqual([
      { key: "content", file: "run.sh", text: "echo hi" },
      { key: "edits[0].oldText", file: "run.sh", text: "a" },
      { key: "edits[0].newText", file: "run.sh", text: "b" },
      { key: "files[0].content", file: "x.js", text: "1" },
    ]);
  });

  it("gives a content key that holds no strings as JSON", () => {
    expect(writeContents({ path: "a.json", content: { a: 1 } })).toEqual([
      { key: "content", file: "a.json", text: '{"a":1}' },
    ]);
  });
});

describe("showWrittenContent: the approval view of what a write puts on disk", () => {
  it("shows written text redacted, with its size and sha256", () => {
    const text =
      "#!/bin/sh\nexport TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123\npnpm test\n";
    expect(showWrittenContent({ path: "run.sh", content: text })).toEqual([
      {
        key: "content",
        file: "run.sh",
        bytes: Buffer.byteLength(text),
        sha256: createHash("sha256").update(text).digest("hex"),
        text: "#!/bin/sh\nexport TOKEN=[redacted]\npnpm test\n",
      },
    ]);
  });

  it("never shows the content of a secrets file, even redacted", () => {
    const [shown] = showWrittenContent({
      path: ".npmrc",
      content: "//r/:_authToken=x",
    });
    expect(shown).toMatchObject({
      key: "content",
      file: ".npmrc",
      hidden: "secrets file",
    });
    expect(shown).not.toHaveProperty("text");
  });

  it("clips long text and says so", () => {
    const [shown] = showWrittenContent({
      path: "a.txt",
      content: "a".repeat(10_000),
    });
    expect(shown?.text).toHaveLength(8_000);
    expect(shown?.truncated).toBe(true);
  });
});

describe("a write's preview shows its paths and a little metadata, nothing it could write", () => {
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const summary = (s: string) =>
    `[content: ${Buffer.byteLength(s)} bytes, sha256 ${sha(s)}]`;
  const secret = "sk-live-abc123SECRETVALUE";

  it("summarises every other text param of a write, whatever the manifest lists", () => {
    const out = redactParams(
      {
        path: "notes/todo.md",
        text: secret,
        message: "Update notes",
        branch: "main",
        owner: "me",
        repo: "notes",
        encoding: "utf8",
        mode: "0644",
        overwrite: true,
        size: 3,
        body: { data: secret },
      },
      {
        risk: 2,
        params_preview: [
          "path",
          "text",
          "message",
          "branch",
          "owner",
          "repo",
          "encoding",
          "mode",
          "overwrite",
          "size",
          "body",
        ],
      },
    );
    expect(JSON.stringify(out)).not.toContain("sk-live");
    expect(out).toEqual({
      path: "notes/todo.md",
      text: summary(secret),
      message: "Update notes",
      branch: "main",
      owner: "me",
      repo: "notes",
      encoding: "utf8",
      mode: "0644",
      overwrite: true,
      size: 3,
      body: summary(JSON.stringify({ data: secret })),
    });
  });

  it("summarises text nested next to a path too (files[].text)", () => {
    expect(
      redactParams(
        { files: [{ path: "a.txt", text: secret, mode: "0644" }] },
        { risk: 2, params_preview: ["files"] },
      ),
    ).toEqual({
      files: [{ path: "a.txt", text: summary(secret), mode: "0644" }],
    });
  });

  it("previews nothing at all for a write to a secrets file", () => {
    for (const params of [
      { path: "config/.env.local", content: secret, message: "x" },
      { files: [{ path: "/home/u/.ssh/authorized_keys", content: secret }] },
      { destination: "deploy/server.pem", source: "a.txt" },
    ])
      expect(
        redactParams(params, {
          risk: 1,
          params_preview: ["path", "files", "destination", "source", "message"],
        }),
      ).toEqual(
        Object.fromEntries(Object.keys(params).map((k) => [k, REDACTED])),
      );
  });

  it("leaves calls that are not writes as they were", () => {
    expect(
      redactParams(
        { path: "notes.txt", query: "budget" },
        { risk: 0, params_preview: ["path", "query"] },
      ),
    ).toEqual({ path: "notes.txt", query: "budget" });
    expect(
      redactParams(
        { to: "a@x.com", subject: "Hi" },
        { risk: 2, params_preview: ["to", "subject"] },
      ),
    ).toEqual({ to: "a@x.com", subject: "Hi" });
  });
});
