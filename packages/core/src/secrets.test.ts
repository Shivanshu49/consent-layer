import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SERVICE_TOKEN_TTL_MS,
  approverSecretFile,
  auditAnchorFile,
  auditKeyFile,
  loadServiceSecret,
  parseKey,
  readKeyFile,
  sessionSecretFile,
  signServiceToken,
  verifyServiceToken,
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
      const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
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

  it("never accepts a gateway token as an approver token, or the reverse, even with one key", () => {
    const gateway = signServiceToken(secret, "gateway");
    const approver = signServiceToken(secret, "approver");
    expect(verifyServiceToken(secret, gateway, "gateway")).toBe(true);
    expect(verifyServiceToken(secret, approver, "approver")).toBe(true);
    expect(verifyServiceToken(secret, gateway, "approver")).toBe(false);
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
    expect(verifyServiceToken(secret, `${edited}.${sig}`, "approver")).toBe(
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
    expect(
      approverSecretFile({ CONSENT_APPROVER_SECRET_FILE: "/k" }, "/home/u"),
    ).toBe("/k");
    expect(auditKeyFile({}, "/home/u")).toBe(
      "/home/u/.config/consent-layer/audit.key",
    );
    expect(auditKeyFile({ CONSENT_AUDIT_KEY_FILE: "/a" }, "/home/u")).toBe(
      "/a",
    );
    expect(auditAnchorFile({}, "/home/u")).toBe(
      "/home/u/.config/consent-layer/audit-checkpoints.log",
    );
    expect(sessionSecretFile({}, "/home/u")).toBe(
      "/home/u/.config/consent-layer/session.key",
    );
    expect(
      sessionSecretFile({ CONSENT_SESSION_SECRET_FILE: "/s" }, "/home/u"),
    ).toBe("/s");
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
