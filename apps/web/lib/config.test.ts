import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config";

const dir = mkdtempSync(join(tmpdir(), "consent-web-config-"));
const keyFile = join(dir, "forwarder.key");
writeFileSync(keyFile, `${randomBytes(32).toString("base64")}\n`);
chmodSync(keyFile, 0o600);
const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  NODE_ENV: "test",
  CONSENT_FORWARDER_SECRET_FILE: keyFile,
  ...extra,
});

describe("loadConfig", () => {
  it("defaults to the API on 127.0.0.1:3001 and the app on localhost:3000", () => {
    const config = loadConfig(env());
    expect(config.apiUrl.href).toBe("http://127.0.0.1:3001/");
    expect(config.webOrigins).toEqual(["http://localhost:3000"]);
    expect(config.forwarderKey).toHaveLength(32);
  });

  it("forwards only to an API on 127.0.0.1, over plain http, with no path or credentials", () => {
    expect(
      loadConfig(env({ CONSENT_API_URL: "http://127.0.0.1:4001" })).apiUrl
        .origin,
    ).toBe("http://127.0.0.1:4001");
    for (const url of [
      "http://localhost:3001",
      "http://[::1]:3001",
      "http://10.0.0.5:3001",
      "https://example.com",
      "https://127.0.0.1:3001",
      "http://127.0.0.1.nip.io:3001",
      "http://127.0.0.1:3001/v1",
      "http://user:pw@127.0.0.1:3001",
      "not a url",
    ])
      expect(() => loadConfig(env({ CONSENT_API_URL: url })), url).toThrow(
        "CONSENT_API_URL",
      );
  });

  it("in our container also forwards to the API's container, by exactly one address", () => {
    const api = "http://consent-layer-api:3001";
    const container = { CONSENT_CONTAINER: "1" };
    expect(loadConfig(env(container)).apiUrl.href).toBe(`${api}/`);
    expect(
      loadConfig(env({ ...container, CONSENT_API_URL: api })).apiUrl.origin,
    ).toBe(api);
    expect(
      loadConfig(
        env({ ...container, CONSENT_API_URL: "http://127.0.0.1:4001" }),
      ).apiUrl.origin,
    ).toBe("http://127.0.0.1:4001");
    expect(() => loadConfig(env({ CONSENT_API_URL: api }))).toThrow(
      "CONSENT_API_URL",
    );
    for (const url of [
      `${api}/`,
      `${api}/v1`,
      "http://consent-layer-api",
      "http://consent-layer-api:3000",
      "https://consent-layer-api:3001",
      "http://consent-layer-api.evil.com:3001",
      "http://user:pw@consent-layer-api:3001",
      "http://consent-layer-postgres:5432",
      "http://localhost:3001",
      "http://0.0.0.0:3001",
      "http://10.0.0.5:3001",
      "",
    ])
      expect(
        () => loadConfig(env({ ...container, CONSENT_API_URL: url })),
        url,
      ).toThrow("CONSENT_API_URL must be http://consent-layer-api:3001: unset");
    for (const value of ["", "0", "true"])
      expect(() => loadConfig(env({ CONSENT_CONTAINER: value }))).toThrow(
        "CONSENT_CONTAINER",
      );
  });

  it("validates CONSENT_WEB_ORIGINS as the API does", () => {
    expect(() =>
      loadConfig(env({ CONSENT_WEB_ORIGINS: "http://127.0.0.1:3000" })),
    ).toThrow("not an IP address");
  });

  it("reads the forwarder key only from its file", () => {
    expect(() => loadConfig(env({ CONSENT_FORWARDER_SECRET: "x" }))).toThrow(
      "must not be set in the environment",
    );
    expect(() =>
      loadConfig(env({ CONSENT_FORWARDER_SECRET_FILE: join(dir, "none") })),
    ).toThrowError(/^forwarder\.key is missing\. Run pnpm consent:setup\.$/);
    // A key pasted into the variable is never shown: these messages reach the app's log.
    const key = randomBytes(32).toString("base64");
    for (const value of [key, `/${key.slice(1)}`, `/${key.slice(1, 30)}`])
      expect(() =>
        loadConfig(env({ CONSENT_FORWARDER_SECRET_FILE: value })),
      ).toThrowError(
        /^CONSENT_FORWARDER_SECRET_FILE must be the full path of a file, in a folder that exists\. Its value is not shown: it may be a key\.$/,
      );
    chmodSync(keyFile, 0o644);
    expect(() => loadConfig(env())).toThrow("chmod 600");
    chmodSync(keyFile, 0o600);
  });
});
