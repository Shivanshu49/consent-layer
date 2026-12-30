import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSso } from "./sso-config.js";

const SSO = {
  issuer: "https://login.example.com",
  client_id: "consent",
  client_secret: "s3cr3t-value",
  name: "Example Login",
};

function load(content: unknown, mode = 0o600) {
  const home = mkdtempSync(join(tmpdir(), "consent-sso-"));
  const env = { XDG_CONFIG_HOME: home };
  if (content === undefined) return loadSso(env, home);
  mkdirSync(join(home, "consent-layer"));
  const file = join(home, "consent-layer", "sso.json");
  writeFileSync(
    file,
    typeof content === "string" ? content : JSON.stringify(content),
  );
  chmodSync(file, mode);
  return loadSso(env, home);
}

describe("sso.json", () => {
  it("is optional", () => {
    expect(load(undefined)).toBeUndefined();
    expect(load(SSO)).toEqual(SSO);
  });

  it("must be private", () => {
    expect(() => load(SSO, 0o644)).toThrow("chmod 600");
  });

  it.each([
    ["{ s3cr3t", "is not JSON"],
    [{ ...SSO, issuer: "http://login.example.com/s3cr3t" }, "issuer"],
    [{ ...SSO, issuer: "https://me:s3cr3t@login.example.com" }, "issuer"],
    [{ ...SSO, issuer: "https://login.example.com/?x=s3cr3t" }, "issuer"],
    [{ ...SSO, client_secret: "" }, "client_secret"],
    [{ ...SSO, name: "s3cr3t\u202e" }, "name"],
    [{ ...SSO, s3cr3t: 1 }, "the file has a field"],
  ])("names what is wrong and never its value: %j", (content, says) => {
    let message = "";
    try {
      load(content);
    } catch (err) {
      ({ message } = err as Error);
    }
    expect(message).toContain(says);
    expect(message).toContain("docs/teams.md");
    expect(message).not.toContain("s3cr3t");
  });
});
