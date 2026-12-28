import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cliEnv } from "./cli-env.js";

/** A folder, with this `.env` in it if given. */
function folder(dotenv?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "consent-cli-env-"));
  if (dotenv !== undefined) writeFileSync(join(dir, ".env"), dotenv);
  return dir;
}

const DOTENV = "CONSENT_WEB_ORIGINS=https://me.tail1.ts.net\nAPI_PORT=4001\n";

describe("cliEnv (what the consent:* commands read)", () => {
  it("reads CONSENT_WEB_ORIGINS from .env, but never the API's address: a file in the project must not pick where approver tokens go", () => {
    expect(cliEnv({}, folder(DOTENV))).toEqual({
      webOrigins: "https://me.tail1.ts.net",
      originsFrom: ".env",
      apiUrl: "http://127.0.0.1:3001",
    });
    expect(
      cliEnv({}, folder("CONSENT_API_URL=http://127.0.0.1:9999\n")).apiUrl,
    ).toBe("http://127.0.0.1:3001");
    // A port .env gets wrong is not an error either: it is not read.
    expect(cliEnv({}, folder("API_PORT=abc\n")).apiUrl).toBe(
      "http://127.0.0.1:3001",
    );
  });

  it("lets the environment win, and counts an empty value as unset", () => {
    expect(
      cliEnv(
        { CONSENT_WEB_ORIGINS: "http://localhost:3000", API_PORT: "5001" },
        folder(DOTENV),
      ),
    ).toEqual({
      webOrigins: "http://localhost:3000",
      originsFrom: "environment",
      apiUrl: "http://127.0.0.1:5001",
    });
    expect(
      cliEnv({ CONSENT_WEB_ORIGINS: "", API_PORT: "" }, folder(DOTENV)),
    ).toMatchObject({ originsFrom: ".env", apiUrl: "http://127.0.0.1:3001" });
  });

  it("takes CONSENT_API_URL over API_PORT", () => {
    expect(
      cliEnv(
        { CONSENT_API_URL: "http://127.0.0.1:7001", API_PORT: "5001" },
        folder(DOTENV),
      ).apiUrl,
    ).toBe("http://127.0.0.1:7001");
  });

  it("falls back to the defaults without .env", () => {
    expect(cliEnv({}, folder())).toEqual({
      webOrigins: undefined,
      originsFrom: "default",
      apiUrl: "http://127.0.0.1:3001",
    });
  });

  it("reads no .env without a project (the npm package)", () => {
    const cwd = process.cwd();
    process.chdir(folder(DOTENV));
    try {
      expect(cliEnv({}, undefined).originsFrom).toBe("default");
    } finally {
      process.chdir(cwd);
    }
  });

  it("refuses an API_PORT in the environment that is not a port", () => {
    expect(() => cliEnv({ API_PORT: "70000" }, folder())).toThrow(
      "API_PORT in the environment must be a port number (1-65535)",
    );
  });

  it("refuses an API address with a password, and does not say it", () => {
    for (const url of [
      "http://me:pa55@127.0.0.1:3001",
      "http://127.0.0.1:3001/?key=pa55",
      "pa55",
    ])
      expect(() => cliEnv({ CONSENT_API_URL: url }, undefined)).toThrow(
        /^CONSENT_API_URL in the environment must be an address such as (?!.*pa55)/,
      );
  });
});
