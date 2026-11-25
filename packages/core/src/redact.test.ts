import { describe, expect, it } from "vitest";
import { REDACTED, looksSecret, redactParams } from "./redact.js";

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
    expect(redactParams({ to: "a@x.com" }, {})).toEqual({ to: REDACTED });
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
