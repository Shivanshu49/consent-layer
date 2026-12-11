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

describe("cliEnv (what the consent:* commands read: the environment, then .env)", () => {
  it("reads CONSENT_WEB_ORIGINS and API_PORT from .env", () => {
    expect(cliEnv({}, folder(DOTENV))).toEqual({
      webOrigins: "https://me.tail1.ts.net",
      originsFrom: ".env",
      apiUrl: "http://127.0.0.1:4001",
    });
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
      cliEnv({ CONSENT_WEB_ORIGINS: "" }, folder(DOTENV)).originsFrom,
    ).toBe(".env");
  });

  it("takes CONSENT_API_URL over API_PORT", () => {
    expect(
      cliEnv({ CONSENT_API_URL: "http://127.0.0.1:7001" }, folder(DOTENV))
        .apiUrl,
    ).toBe("http://127.0.0.1:7001");
  });

  it("falls back to the defaults without .env", () => {
    expect(cliEnv({}, folder())).toEqual({
      webOrigins: undefined,
      originsFrom: "default",
      apiUrl: "http://127.0.0.1:3001",
    });
  });

  it("refuses an API_PORT that is not a port, naming where it came from", () => {
    expect(() => cliEnv({}, folder("API_PORT=abc\n"))).toThrow(
      "API_PORT in .env must be a port number (1-65535)",
    );
    expect(() => cliEnv({ API_PORT: "70000" }, folder())).toThrow(
      "API_PORT in the environment must be a port number (1-65535)",
    );
  });
});
