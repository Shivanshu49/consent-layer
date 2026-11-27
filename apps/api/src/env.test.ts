import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BROWSER_APPROVALS_ON, loadEnv } from "./env.js";

const key = () => randomBytes(32).toString("base64");
const dir = mkdtempSync(join(tmpdir(), "consent-env-"));
function keyFile(value = key(), mode = 0o600) {
  const file = join(dir, `${randomBytes(4).toString("hex")}.key`);
  writeFileSync(file, `${value}\n`);
  chmodSync(file, mode);
  return file;
}
const base = (): NodeJS.ProcessEnv => ({
  DATABASE_URL: "postgres://consent:pw@127.0.0.1:5432/consent",
  REDIS_URL: "redis://127.0.0.1:6379",
  CONSENT_DATA_KEY: key(),
  CONSENT_SERVICE_SECRET_FILE: keyFile(),
  CONSENT_APPROVER_SECRET_FILE: keyFile(),
  CONSENT_AUDIT_KEY_FILE: keyFile(),
  CONSENT_SESSION_SECRET_FILE: keyFile(),
  MIGRATION_DATABASE_URL: "postgres://owner:pw@127.0.0.1:5432/consent",
});

describe("loadEnv", () => {
  it("parses a valid environment with defaults", () => {
    const env = loadEnv(base());
    expect(env.port).toBe(3001);
    expect(env.host).toBe("127.0.0.1");
    expect(env.askExpiryMs).toBe(3_600_000);
    expect(env.leaseMs).toBe(600_000);
    expect(env.dataKey).toHaveLength(32);
    expect(env.approverSecret).toHaveLength(32);
  });

  it("refuses to start without a data key, or with a weak one", () => {
    expect(() => loadEnv({ ...base(), CONSENT_DATA_KEY: undefined })).toThrow(
      "CONSENT_DATA_KEY is not set",
    );
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_DATA_KEY: Buffer.alloc(32).toString("base64"),
      }),
    ).toThrow("weak");
    expect(() => loadEnv({ ...base(), CONSENT_DATA_KEY: "change-me" })).toThrow(
      "32 bytes",
    );
  });

  it("reads the service secret from its 0600 file; the environment needs the dev flag and warns", () => {
    expect(() =>
      loadEnv({ ...base(), CONSENT_SERVICE_SECRET_FILE: join(dir, "missing") }),
    ).toThrow("cannot read");
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_SERVICE_SECRET_FILE: keyFile(key(), 0o640),
      }),
    ).toThrow("chmod 600");
    expect(() => loadEnv({ ...base(), CONSENT_SERVICE_SECRET: key() })).toThrow(
      "CONSENT_DEV_SECRETS_IN_ENV=1",
    );
    const dev = loadEnv({
      ...base(),
      CONSENT_SERVICE_SECRET: key(),
      CONSENT_DEV_SECRETS_IN_ENV: "1",
    });
    expect(dev.warnings?.[0]).toContain("development only");
    expect(loadEnv(base()).warnings).toEqual([]);
  });

  it("reads the approver secret only from a 0600 file, never from the environment", () => {
    expect(() =>
      loadEnv({ ...base(), CONSENT_APPROVER_SECRET: key() }),
    ).toThrow("must not be set in the environment");
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_APPROVER_SECRET_FILE: keyFile(key(), 0o644),
      }),
    ).toThrow("chmod 600");
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_APPROVER_SECRET_FILE: join(dir, "missing"),
      }),
    ).toThrow("cannot read");
  });

  it("refuses any two of the three keys being the same", () => {
    const same = key();
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_DATA_KEY: same,
        CONSENT_SERVICE_SECRET_FILE: keyFile(same),
      }),
    ).toThrow("five different keys");
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_SERVICE_SECRET_FILE: keyFile(same),
        CONSENT_APPROVER_SECRET_FILE: keyFile(same),
      }),
    ).toThrow("five different keys");
  });

  it("reads the audit key only from a 0600 file, distinct from the other keys", () => {
    expect(loadEnv(base()).auditKey).toHaveLength(32);
    expect(() => loadEnv({ ...base(), CONSENT_AUDIT_KEY: key() })).toThrow(
      "must not be set in the environment",
    );
    expect(() =>
      loadEnv({ ...base(), CONSENT_AUDIT_KEY_FILE: keyFile(key(), 0o604) }),
    ).toThrow("chmod 600");
    const same = key();
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_DATA_KEY: same,
        CONSENT_AUDIT_KEY_FILE: keyFile(same),
      }),
    ).toThrow("five different keys");
  });

  it("reads the browser session key only from a 0600 file, distinct from the other keys", () => {
    expect(loadEnv(base()).sessionSecret).toHaveLength(32);
    expect(() => loadEnv({ ...base(), CONSENT_SESSION_SECRET: key() })).toThrow(
      "must not be set in the environment",
    );
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_SESSION_SECRET_FILE: keyFile(key(), 0o640),
      }),
    ).toThrow("chmod 600");
    const same = key();
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_APPROVER_SECRET_FILE: keyFile(same),
        CONSENT_SESSION_SECRET_FILE: keyFile(same),
      }),
    ).toThrow("five different keys");
  });

  it("refuses browser approvals unless CONSENT_BROWSER_APPROVALS=on (fail closed), and anything else", () => {
    expect(loadEnv(base()).browserApprovals).toBe(false);
    expect(loadEnv(base()).warnings).not.toContain(BROWSER_APPROVALS_ON);
    expect(
      loadEnv({ ...base(), CONSENT_BROWSER_APPROVALS: "off" }).browserApprovals,
    ).toBe(false);
    for (const value of ["no", "ON", "true", "1", ""])
      expect(
        () => loadEnv({ ...base(), CONSENT_BROWSER_APPROVALS: value }),
        value,
      ).toThrow("CONSENT_BROWSER_APPROVALS");
  });

  it("turning browser approvals on logs a loud warning", () => {
    const on = loadEnv({ ...base(), CONSENT_BROWSER_APPROVALS: "on" });
    expect(on.browserApprovals).toBe(true);
    expect(on.warnings).toContain(BROWSER_APPROVALS_ON);
    expect(BROWSER_APPROVALS_ON).toMatch(/^!!! SECURITY: .* !!!$/);
  });

  it("serves the approvals app on localhost by default; the passkey RP ID is its hostname", () => {
    const env = loadEnv(base());
    expect(env.webOrigins).toEqual(["http://localhost:3000"]);
    expect(env.rpId).toBe("localhost");
    const two = loadEnv({
      ...base(),
      CONSENT_WEB_ORIGINS:
        "https://box.tail1.ts.net, https://box.tail1.ts.net:8443/",
    });
    expect(two.webOrigins).toEqual([
      "https://box.tail1.ts.net",
      "https://box.tail1.ts.net:8443",
    ]);
    expect(two.rpId).toBe("box.tail1.ts.net");
  });

  it("refuses web origins a passkey cannot work with", () => {
    const bad = (CONSENT_WEB_ORIGINS: string, message: string) =>
      expect(() => loadEnv({ ...base(), CONSENT_WEB_ORIGINS })).toThrow(
        message,
      );
    bad("http://127.0.0.1:3000", "not an IP address");
    bad("http://[::1]:3000", "not an IP address");
    bad("http://box.local:3000", "https");
    bad("http://localhost:3000,https://other.example", "one hostname");
    bad("http://localhost:3000/app", "an origin");
    bad("ftp://localhost", "https");
    bad("", "CONSENT_WEB_ORIGINS");
  });

  it("refuses Better Auth telemetry", () => {
    expect(() => loadEnv({ ...base(), BETTER_AUTH_TELEMETRY: "1" })).toThrow(
      "telemetry",
    );
    expect(() => loadEnv({ ...base(), BETTER_AUTH_TELEMETRY: "true" })).toThrow(
      "telemetry",
    );
    expect(loadEnv({ ...base(), BETTER_AUTH_TELEMETRY: "0" }).rpId).toBe(
      "localhost",
    );
  });

  it("warns when one role does both migrations and runtime", () => {
    expect(loadEnv(base()).warnings).toEqual([]);
    expect(
      loadEnv({ ...base(), MIGRATION_DATABASE_URL: undefined }).warnings?.[0],
    ).toContain("MIGRATION_DATABASE_URL is not set");
  });

  it("refuses bad URLs without echoing them", () => {
    const secret = "postgres-password-123";
    let message = "";
    try {
      loadEnv({ ...base(), DATABASE_URL: `mysql://u:${secret}@h/db` });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("DATABASE_URL");
    expect(message).not.toContain(secret);
  });
});
