import { createHmac, randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  API_VERSION,
  SERVICE_TOKEN_TTL_MS,
  approverPublicKey,
  approverPublicKeyFile,
  approverSecretFile,
  auditAnchorFile,
  auditKeyFile,
  CREDENTIAL_FILES,
  CredentialFileName,
  type CredentialKind,
  credentialFile,
  forwarderSecretFile,
  isOldApproverToken,
  isOtherVersionToken,
  vapidKeyFile,
  RESERVED_FILE_NAMES,
  keyDirectory,
  loadServiceSecret,
  parseKey,
  readKeyFile,
  readSecretFile,
  serviceSecretFile,
  sessionSecretFile,
  signServiceToken,
  requestBinding,
  verifyServiceToken,
  looksLikeCredential,
  secretsInConfig,
} from "./secrets.js";

const good = randomBytes(32).toString("base64");

describe("parseKey", () => {
  it("accepts 32 random bytes in base64", () => {
    expect(parseKey("K", good)).toHaveLength(32);
    expect(parseKey("K", ` ${good}\n`)).toHaveLength(32);
  });

  it.each([
    ["missing", undefined, "K is not set"],
    ["empty", "", "K is not set"],
    ["too short", randomBytes(16).toString("base64"), "32 bytes"],
    ["too long", randomBytes(48).toString("base64"), "32 bytes"],
    ["hex, not base64", randomBytes(32).toString("hex"), "32 bytes"],
    ["all zeros", Buffer.alloc(32).toString("base64"), "weak"],
    [
      "a short pattern",
      Buffer.from("ab".repeat(16)).toString("base64"),
      "weak",
    ],
  ])("refuses a %s key without echoing it", (_, value, message) => {
    expect(() => parseKey("K", value)).toThrow(message);
    try {
      parseKey("K", value);
    } catch (err) {
      if (value) expect((err as Error).message).not.toContain(value);
    }
  });
});

describe("service token", () => {
  const secret = randomBytes(32);
  const now = 1_800_000_000_000;

  it("verifies a fresh token and rejects it once expired", () => {
    const token = signServiceToken(secret, "gateway", now);
    expect(verifyServiceToken(secret, token, "gateway", now)).toBe(true);
    expect(
      verifyServiceToken(
        secret,
        token,
        "gateway",
        now + SERVICE_TOKEN_TTL_MS - 1,
      ),
    ).toBe(true);
    expect(
      verifyServiceToken(secret, token, "gateway", now + SERVICE_TOKEN_TTL_MS),
    ).toBe(false);
  });

  it("keeps forwarder tokens apart from gateway and approver tokens, even with one secret", () => {
    const forwarder = signServiceToken(secret, "forwarder", now);
    expect(verifyServiceToken(secret, forwarder, "forwarder", now)).toBe(true);
    for (const scope of ["gateway", "approver"] as const) {
      expect(verifyServiceToken(secret, forwarder, scope, now)).toBe(false);
      const other = signServiceToken(secret, scope, now);
      expect(verifyServiceToken(secret, other, "forwarder", now)).toBe(false);
    }
  });

  it("rejects another secret, tampering and junk", () => {
    const token = signServiceToken(secret, "gateway", now);
    expect(verifyServiceToken(randomBytes(32), token, "gateway", now)).toBe(
      false,
    );
    const [payload, sig] = token.split(".") as [string, string];
    const longer = Buffer.from(
      JSON.stringify({ sub: "gateway", iat: now, exp: now + 3_600_000 }),
    ).toString("base64url");
    expect(verifyServiceToken(secret, `${longer}.${sig}`, "gateway", now)).toBe(
      false,
    );
    expect(
      verifyServiceToken(secret, `${payload}.${sig}x`, "gateway", now),
    ).toBe(false);
    for (const junk of [undefined, 42, "", ".", "a.b.c", "x".repeat(600)]) {
      expect(verifyServiceToken(secret, junk, "gateway", now)).toBe(false);
    }
  });

  it("rejects a correctly signed token that claims too long a life or a future start", () => {
    const forge = (claims: object) => {
      const payload = Buffer.from(
        JSON.stringify({ v: API_VERSION, ...claims }),
      ).toString("base64url");
      const sig = createHmac("sha256", secret)
        .update(`consent-layer/token/v1/gateway\n${payload}`)
        .digest("base64url");
      return `${payload}.${sig}`;
    };
    expect(
      verifyServiceToken(
        secret,
        forge({ sub: "gateway", iat: now, exp: now + 1000 }),
        "gateway",
        now,
      ),
    ).toBe(true);
    expect(
      verifyServiceToken(
        secret,
        forge({ sub: "gateway", iat: now, exp: now + 3_600_000 }),
        "gateway",
        now,
      ),
    ).toBe(false);
    expect(
      verifyServiceToken(
        secret,
        forge({ sub: "gateway", iat: now + 120_000, exp: now + 150_000 }),
        "gateway",
        now,
      ),
    ).toBe(false);
    expect(
      verifyServiceToken(
        secret,
        forge({ sub: "user", iat: now, exp: now + 1000 }),
        "gateway",
        now,
      ),
    ).toBe(false);
  });
});

describe("token scopes", () => {
  const secret = randomBytes(32);
  const pub = approverPublicKey(secret);

  it("never accepts a gateway token as an approver token, or the reverse, even with one key", () => {
    const gateway = signServiceToken(secret, "gateway");
    const binding = requestBinding("GET", "/actions");
    const approver = signServiceToken(secret, "approver", Date.now(), binding);
    expect(verifyServiceToken(secret, gateway, "gateway")).toBe(true);
    expect(
      verifyServiceToken(pub, approver, "approver", Date.now(), binding),
    ).toBe(true);
    expect(
      verifyServiceToken(pub, gateway, "approver", Date.now(), binding),
    ).toBe(false);
    expect(verifyServiceToken(secret, approver, "gateway")).toBe(false);
  });

  it("rejects a gateway token whose claims were edited to say approver", () => {
    const [, sig] = signServiceToken(secret, "gateway").split(".") as [
      string,
      string,
    ];
    const now = Date.now();
    const edited = Buffer.from(
      JSON.stringify({ sub: "approver", iat: now, exp: now + 1000 }),
    ).toString("base64url");
    expect(verifyServiceToken(pub, `${edited}.${sig}`, "approver")).toBe(false);
  });
});

describe("approver key pair", () => {
  const secret = randomBytes(32);
  const pub = approverPublicKey(secret);
  const now = 1_800_000_000_000;
  const binding = requestBinding("GET", "/actions");
  const token = signServiceToken(secret, "approver", now, binding);
  const verifies = (key: Buffer, candidate: unknown) =>
    verifyServiceToken(key, candidate, "approver", now, binding);

  it("takes the 32 bytes already in approver.key as an Ed25519 seed (RFC 8032, 7.1, test 1)", () => {
    expect(
      approverPublicKey(
        Buffer.from(
          "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
          "hex",
        ),
      ).toString("hex"),
    ).toBe("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
  });

  it("verifies with the public half only, which cannot sign", () => {
    expect(verifies(pub, token)).toBe(true);
    // The secret in the public key's place (approver.key copied over approver.pub) opens nothing.
    expect(verifies(secret, token)).toBe(false);
    expect(verifies(approverPublicKey(randomBytes(32)), token)).toBe(false);
    expect(verifies(pub, signServiceToken(pub, "approver", now, binding))).toBe(
      false,
    );
  });

  it("never takes an HMAC made with the public key, which is no secret, for a signature", () => {
    const [payload] = token.split(".") as [string, string];
    const mac = createHmac("sha256", pub)
      .update(`consent-layer/token/v1/approver\n${payload}`)
      .digest("base64url");
    expect(verifies(pub, `${payload}.${mac}`)).toBe(false);
  });

  it("knows a token from before v0.2.0 by its shape, to say so, and still refuses it", () => {
    const [payload] = token.split(".") as [string, string];
    const hmac = (key: Buffer, claims = payload) =>
      `${claims}.${createHmac("sha256", key).update(`consent-layer/token/v1/approver\n${claims}`).digest("base64url")}`;
    // The right key, the way v0.1.0 signed: no fallback.
    expect(verifies(pub, hmac(secret))).toBe(false);
    expect(verifies(secret, hmac(secret))).toBe(false);
    expect(isOldApproverToken(hmac(secret))).toBe(true);
    for (const other of [
      token,
      signServiceToken(secret, "gateway", now),
      hmac(secret, Buffer.from("{}").toString("base64url")),
      `${payload}.`,
      payload,
      `${hmac(secret)}.x`,
      "a".repeat(600),
      undefined,
    ])
      expect(isOldApproverToken(other), String(other)).toBe(false);
  });

  it("takes an older gateway, no other older program and nothing newer, and can tell", () => {
    const says = (sub: "gateway" | "forwarder", v?: number) => {
      const payload = Buffer.from(
        JSON.stringify({ sub, v, iat: now, exp: now + SERVICE_TOKEN_TTL_MS }),
      ).toString("base64url");
      const mac = createHmac("sha256", secret)
        .update(`consent-layer/token/v1/${sub}\n${payload}`)
        .digest("base64url");
      return `${payload}.${mac}`;
    };
    for (const [sub, v, taken] of [
      // A token of v0.1.0 names no version.
      ["gateway", undefined, true],
      ["gateway", 1, true],
      ["gateway", 0, false],
      ["gateway", API_VERSION, true],
      ["gateway", API_VERSION + 1, false],
      // The app comes with the API.
      ["forwarder", undefined, false],
      ["forwarder", 1, false],
      ["forwarder", API_VERSION, true],
    ] as const) {
      const token = says(sub, v);
      expect(verifyServiceToken(secret, token, sub, now), `${sub} ${v}`).toBe(
        taken,
      );
      expect(isOtherVersionToken(token)).toBe(!taken);
    }
    expect(isOtherVersionToken("x.y")).toBe(false);
  });

  it("rejects a changed claim or signature, and any other spelling of the same signature", () => {
    const [payload, sig] = token.split(".") as [string, string];
    const other = signServiceToken(secret, "approver", now, binding);
    expect(verifies(pub, `${other.split(".")[0]!}.${sig}`)).toBe(false);
    for (const spelling of [
      `${sig}=`,
      `${sig}A`,
      ` ${sig}`,
      `${sig}!`,
      "",
      "A",
    ])
      expect(verifies(pub, `${payload}.${spelling}`), spelling).toBe(false);
  });

  it("keeps the public key beside approver.key unless its variable moves it", () => {
    expect(approverPublicKeyFile({}, "/home/u")).toBe(
      "/home/u/.config/consent-layer/approver.pub",
    );
    expect(
      approverPublicKeyFile(
        { CONSENT_APPROVER_PUBLIC_KEY_FILE: "/usr/p" },
        "/home/u",
      ),
    ).toBe("/usr/p");
  });
});

describe("request binding", () => {
  const secret = randomBytes(32);
  const pub = approverPublicKey(secret);
  const ID = "01KC0000000000000000000000";
  const bound = (method: string, path: string, body?: unknown) =>
    signServiceToken(
      secret,
      "approver",
      Date.now(),
      requestBinding(method, path, body),
    );
  const verifiesFor = (
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ) =>
    verifyServiceToken(
      pub,
      token,
      "approver",
      Date.now(),
      requestBinding(method, path, body),
    );

  it("gives identical approver requests signed in the same millisecond distinct token ids", () => {
    const now = Date.now();
    const binding = requestBinding("POST", "/kill-switch", { on: false });
    const issue = () => signServiceToken(secret, "approver", now, binding);
    const first = issue();
    const second = issue();
    expect(first === second).toBe(false);
    for (const token of [first, second])
      expect(verifyServiceToken(pub, token, "approver", now, binding)).toBe(
        true,
      );
  });

  it("a bound token verifies only for its own method, path with query and body", () => {
    const approve = bound("POST", `/actions/${ID}/approve`);
    expect(verifiesFor(approve, "POST", `/actions/${ID}/approve`)).toBe(true);
    // A POST without a body is {} on both sides; keys in any order are one body.
    expect(verifiesFor(approve, "POST", `/actions/${ID}/approve`, {})).toBe(
      true,
    );
    expect(verifiesFor(approve, "POST", `/actions/${ID}/deny`)).toBe(false);
    expect(verifiesFor(approve, "GET", `/actions/${ID}/approve`)).toBe(false);
    expect(
      verifiesFor(approve, "POST", `/actions/${ID}/approve`, { x: 1 }),
    ).toBe(false);
    const confirm = bound("POST", "/policies/revisions/r/confirm", {
      content_hash: "a",
      note: "b",
    });
    expect(
      verifiesFor(confirm, "POST", "/policies/revisions/r/confirm", {
        note: "b",
        content_hash: "a",
      }),
    ).toBe(true);
    const page = bound("GET", "/actions?after=a");
    expect(verifiesFor(page, "GET", "/actions?after=a")).toBe(true);
    expect(verifiesFor(page, "GET", "/actions?after=b")).toBe(false);
    expect(verifiesFor(page, "GET", "/actions")).toBe(false);
  });

  it("a GET has no body, whatever is passed", () => {
    expect(requestBinding("GET", "/audit", { a: 1 })).toBe(
      requestBinding("GET", "/audit"),
    );
  });

  it("requires a binding from both the approver token and its verifier", () => {
    const plain = signServiceToken(secret, "approver");
    expect(verifiesFor(plain, "GET", "/actions")).toBe(false);
    expect(verifyServiceToken(pub, plain, "approver")).toBe(false);
    const page = bound("GET", "/actions");
    expect(verifyServiceToken(pub, page, "approver")).toBe(false);
    // A binding no request can have (the API's answer to a body it can't bind) matches nothing.
    expect(verifyServiceToken(pub, page, "approver", Date.now(), "")).toBe(
      false,
    );
  });
});

describe("approver secret file", () => {
  const dir = mkdtempSync(join(tmpdir(), "consent-key-"));
  const file = join(dir, "approver.key");

  it("defaults outside the workspace, under the user's config directory", () => {
    expect(approverSecretFile({}, "/home/u")).toBe(
      "/home/u/.config/consent-layer/approver.key",
    );
    expect(approverSecretFile({ XDG_CONFIG_HOME: "/cfg" }, "/home/u")).toBe(
      "/cfg/consent-layer/approver.key",
    );
    // The XDG spec: an empty or relative XDG_CONFIG_HOME is ignored (it would follow the cwd).
    for (const XDG_CONFIG_HOME of ["", ".config", "cfg/x"])
      expect(keyDirectory({ XDG_CONFIG_HOME }, "/home/u")).toBe(
        "/home/u/.config/consent-layer",
      );
    expect(
      approverSecretFile({ CONSENT_APPROVER_SECRET_FILE: "/usr/k" }, "/home/u"),
    ).toBe("/usr/k");
    expect(auditKeyFile({}, "/home/u")).toBe(
      "/home/u/.config/consent-layer/audit.key",
    );
    expect(auditKeyFile({ CONSENT_AUDIT_KEY_FILE: "/usr/a" }, "/home/u")).toBe(
      "/usr/a",
    );
    expect(auditAnchorFile({}, "/home/u")).toBe(
      "/home/u/.config/consent-layer/audit-checkpoints.log",
    );
    expect(sessionSecretFile({}, "/home/u")).toBe(
      "/home/u/.config/consent-layer/session.key",
    );
    expect(
      sessionSecretFile({ CONSENT_SESSION_SECRET_FILE: "/usr/s" }, "/home/u"),
    ).toBe("/usr/s");
    expect(forwarderSecretFile({}, "/home/u")).toBe(
      "/home/u/.config/consent-layer/forwarder.key",
    );
    expect(
      forwarderSecretFile(
        { CONSENT_FORWARDER_SECRET_FILE: "/usr/f" },
        "/home/u",
      ),
    ).toBe("/usr/f");
    expect(vapidKeyFile({}, "/home/u")).toBe(
      "/home/u/.config/consent-layer/vapid.key",
    );
    expect(vapidKeyFile({ CONSENT_VAPID_KEY_FILE: "/usr/v" }, "/home/u")).toBe(
      "/usr/v",
    );
  });

  it("reads a 0600 key file and refuses one others can read", () => {
    writeFileSync(file, `${randomBytes(32).toString("base64")}\n`);
    chmodSync(file, 0o600);
    expect(readKeyFile("K", file)).toHaveLength(32);
    chmodSync(file, 0o644);
    expect(() => readKeyFile("K", file)).toThrow("chmod 600");
    expect(() => readKeyFile("K", join(dir, "missing"))).toThrow("cannot read");
    expect(() => readKeyFile("K", dir)).toThrow("not a regular file");
  });

  it.runIf(process.platform === "linux")(
    "refuses one that says it is empty and never ends",
    () => {
      // Yours and chmod 400, so only the read can tell.
      const file = join(mkdtempSync(join(tmpdir(), "secret-")), "x.key");
      symlinkSync("/proc/self/pagemap", file);
      expect(() => readSecretFile("K", file)).toThrow(`K: cannot read ${file}`);
    },
  );

  it("refuses a secret file someone else owns", () => {
    const uid = statSync(file).uid;
    chmodSync(file, 0o600);
    expect(readSecretFile("K", file, uid)).not.toBe("");
    expect(() => readSecretFile("K", file, uid + 1)).toThrow(
      `K: ${file} is owned by uid ${uid}, not you (uid ${uid + 1}); chown it`,
    );
  });
});

describe("a CONSENT_*_FILE variable", () => {
  type Locate = (env: NodeJS.ProcessEnv, home?: string) => string;
  const files: [string, Locate][] = [
    ["CONSENT_APPROVER_SECRET_FILE", approverSecretFile],
    ["CONSENT_APPROVER_PUBLIC_KEY_FILE", approverPublicKeyFile],
    ["CONSENT_SERVICE_SECRET_FILE", serviceSecretFile],
    ["CONSENT_AUDIT_KEY_FILE", auditKeyFile],
    ["CONSENT_AUDIT_ANCHOR_FILE", auditAnchorFile],
    ["CONSENT_SESSION_SECRET_FILE", sessionSecretFile],
    ["CONSENT_FORWARDER_SECRET_FILE", forwarderSecretFile],
    ["CONSENT_VAPID_KEY_FILE", vapidKeyFile],
    ...Object.entries(CREDENTIAL_FILES).map(
      ([kind, [name]]): [string, Locate] => [
        name,
        (env) => credentialFile(kind as CredentialKind, env),
      ],
    ),
  ];
  const key = randomBytes(32).toString("base64");
  const pasted = [
    ["a key", key],
    ["a key that starts with /", `/${key.slice(1)}`],
    ["part of such a key", `/${key.slice(1, 30)}`],
    [
      "such a key with a folder's shape",
      `/${key.slice(1, 9)}/${key.slice(10)}`,
    ],
    ["a key with a line break", `${key}\n`],
    ["a password", randomBytes(32).toString("hex")],
    [
      "a URL",
      `postgres://consent:${randomBytes(8).toString("hex")}@127.0.0.1/c`,
    ],
    ["a long key", randomBytes(3000).toString("base64")],
    ["an empty value", ""],
    ["a relative path", "keys/service.key"],
    ["a path the shell did not expand", "~/service.key"],
    ["the root", "/"],
  ] as const;

  it.each(files)(
    "%s: a pasted key is refused by its name only",
    (name, locate) => {
      for (const [what, value] of pasted)
        expect(() => locate({ [name]: value }), what).toThrow(
          new Error(
            `${name} must be the full path of a file, in a folder that exists. Its value is not shown: it may be a key.`,
          ),
        );
    },
  );

  it.each(files)(
    "%s: a full path stays as it is, also before the file exists",
    (name, locate) => {
      for (const path of [
        join(tmpdir(), "x.key"),
        join(tmpdir(), "not yet", "there", "x.key"),
      ])
        expect(locate({ [name]: path })).toBe(path);
    },
  );
});

describe("CredentialFileName", () => {
  it("takes a plain file name of the server's own", () => {
    for (const name of ["github.token", "slack-bot_2.token", "A.b"])
      expect(CredentialFileName.safeParse(name).success).toBe(true);
  });

  it("refuses Consent Layer's own files, in any case or with a suffix, and anything not a plain name", () => {
    expect(RESERVED_FILE_NAMES).toEqual(
      expect.arrayContaining([
        ...["approver.key", "service.key", "audit.key", "session.key"],
        ...["approver.pub"],
        ...["data.key", "forwarder.key", "vapid.key", "audit-checkpoints.log"],
        ...["database.url", "migration-database.url", "redis.password"],
        ...["postgres.password", "postgres-app.password"],
        ...[
          "settings.json",
          "delete-data.json",
          "chat.json",
          "sso.json",
          "vault.json",
        ],
      ]),
    );
    for (const name of [
      ...RESERVED_FILE_NAMES,
      "Approver.KEY",
      "approver.key.",
      "approver.key.bak",
      "data.key.1234.tmp",
      // What a rotation that has begun leaves.
      ...["postgres.password.next", "postgres-app.password.next"],
      "redis.password.next",
      "",
      ".hidden",
      "../x.token",
      "a/b",
      "a\\b",
      "/etc/passwd",
      "x:stream",
      "x".repeat(129),
    ])
      expect(CredentialFileName.safeParse(name).success, name).toBe(false);
  });
});

describe("service secret", () => {
  const dir = mkdtempSync(join(tmpdir(), "consent-service-"));
  const file = join(dir, "service.key");
  writeFileSync(file, randomBytes(32).toString("base64"));
  chmodSync(file, 0o600);

  it("reads it from its chmod 600 file, by default under the config dir", () => {
    expect(
      loadServiceSecret({ CONSENT_SERVICE_SECRET_FILE: file }).secret,
    ).toHaveLength(32);
    expect(() => loadServiceSecret({}, join(dir, "nohome"))).toThrow(
      join(dir, "nohome", ".config", "consent-layer", "service.key"),
    );
  });

  it("refuses it in the environment unless the dev flag is set, and then warns", () => {
    const value = randomBytes(32).toString("base64");
    expect(() => loadServiceSecret({ CONSENT_SERVICE_SECRET: value })).toThrow(
      "CONSENT_DEV_SECRETS_IN_ENV=1",
    );
    const dev = loadServiceSecret({
      CONSENT_SERVICE_SECRET: value,
      CONSENT_DEV_SECRETS_IN_ENV: "1",
    });
    expect(dev.secret).toHaveLength(32);
    expect(dev.warning).toContain("development only");
    expect(() =>
      loadServiceSecret({
        CONSENT_SERVICE_SECRET: value,
        CONSENT_DEV_SECRETS_IN_ENV: "true",
      }),
    ).toThrow();
  });
});

describe("secretsInConfig: what consent.config.json must not hold", () => {
  const at = (server: Record<string, unknown>) =>
    secretsInConfig({ servers: [{ name: "s", command: "x", ...server }] });

  it.each([
    [
      { env: { GITHUB_PERSONAL_ACCESS_TOKEN: "abc123" } },
      "servers[0].env.GITHUB_PERSONAL_ACCESS_TOKEN",
    ],
    [
      { env: { SLACK_BOT: "xoxb-123456789012-abcdefghij" } },
      "servers[0].env.SLACK_BOT",
    ],
    [{ env: { DB: "postgres://u:hunter2@db/x" } }, "servers[0].env.DB"],
    [{ env: { password: "hunter2" } }, "servers[0].env.password"],
    [{ args: ["--token=abc123"] }, "servers[0].args[0]"],
    [{ args: ["--api-key", "abc123", "--verbose"] }, "servers[0].args[1]"],
    [
      { args: ["run", "ghp_abcdefghijklmnopqrstuvwxyz0123"] },
      "servers[0].args[1]",
    ],
    [
      { command: undefined, url: "https://u:pw@mcp.example.com/mcp" },
      "servers[0].url",
    ],
    [
      { command: undefined, url: "https://mcp.example.com/mcp?api_key=abc123" },
      "servers[0].url",
    ],
  ])("finds %j", (server, where) => {
    expect(at(server)).toEqual([where]);
  });

  it.each([
    [{ env: { GITHUB_TOKEN: { file: "github.token" } } }],
    [{ env: { OUTBOX: "/tmp/outbox.json", NODE_ENV: "production" } }],
    [
      {
        env: {
          API_KEY_FILE: "/run/secrets/key",
          AUTH_URL: "https://x",
          AUTH_ENABLED: "true",
        },
      },
    ],
    [{ env: { SSL_KEY: "~/certs/key.pem", TOKEN_TTL: "3600" } }],
    [
      {
        args: [
          "-y",
          "@modelcontextprotocol/server-filesystem",
          "/Users/me/Documents",
        ],
      },
    ],
    [{ args: ["--token-file", "/run/secrets/t", "--key", "./k.pem"] }],
    [{ command: undefined, url: "https://mcp.example.com/mcp?page=2" }],
  ])("leaves alone %j", (server) => {
    expect(at(server)).toEqual([]);
  });

  it("never returns a value, only where it is", () => {
    const found = at({ env: { TOKEN: "sk-ant-do-not-print-me" } });
    expect(found).toEqual(["servers[0].env.TOKEN"]);
    expect(JSON.stringify(found)).not.toContain("do-not-print");
  });

  it("knows a credential whatever it is called", () => {
    expect(looksLikeCredential("AKIAABCDEFGHIJKLMNOP")).toBe(true);
    expect(looksLikeCredential(`${"A".repeat(43)}=`)).toBe(true);
    expect(looksLikeCredential("redis://:pw@127.0.0.1:6379")).toBe(true);
    expect(looksLikeCredential("hello world")).toBe(false);
  });
});
