import { UnprovenReplyError, fetchProven } from "@consent-layer/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApi, startTestApi } from "../test/harness.js";

let t: TestApi;
beforeAll(async () => {
  t = await startTestApi();
});
afterAll(() => t?.close());

describe("the API proves its answers", () => {
  const ask = (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    secret = t.env.serviceSecret,
  ) =>
    fetchProven(secret, `${t.base}${path}`, {
      method,
      body,
      headers: { authorization: `Bearer ${t.tokens.gateway()}` },
    });

  it.each([
    ["GET", "/health", undefined, 200],
    ["GET", "/policies/effective", undefined, 200],
    ["GET", "/nothing?a=1", undefined, 404],
    ["GET", "/audit", undefined, 403],
    ["POST", "/actions", { text: "ü ".repeat(1000) }, 400],
    ["POST", "/actions/cancel-held", undefined, 200],
    // Too large: it did not read this one, and says so.
    ["POST", "/actions", { text: "x".repeat(6_000_000) }, 413],
  ] as const)("%s %s", async (method, path, body, status) => {
    expect(await ask(method, path, body)).toMatchObject({ status });
  });

  it("only with the key of the one who asks", async () => {
    await expect(
      ask("GET", "/health", undefined, Buffer.alloc(32, 1)),
    ).rejects.toThrow(UnprovenReplyError);
  });

  it("and says nothing about it to whoever does not ask", async () => {
    const res = await fetch(`${t.base}/health`);
    expect(res.headers.get("x-consent-reply")).toBeNull();
  });
});
