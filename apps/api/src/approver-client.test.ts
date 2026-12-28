import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import {
  approverPublicKey,
  requestBinding,
  verifyServiceToken,
} from "@consent-layer/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { proves } from "../../../packages/gateway/test/proves.js";
import { ApiError, approverClient } from "./approver-client.js";

// An error the API sends back can quote stored data (an id, a name): the terminal prints it.
let base = "";
const service = randomBytes(32);
const server = createServer((req, res) => {
  if (req.url !== "/stranger") proves(service, req, res);
  res.setHeader("content-type", "application/json");
  if (req.url?.startsWith("/token")) {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () =>
      res.end(
        JSON.stringify({
          token: (req.headers.authorization ?? "").replace(/^Bearer /, ""),
          url: req.url,
          body: body ? (JSON.parse(body) as unknown) : undefined,
        }),
      ),
    );
    return;
  }
  if (req.url === "/echo") {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () =>
      res.end(
        JSON.stringify({
          method: req.method,
          type: req.headers["content-type"] ?? null,
          body,
        }),
      ),
    );
    return;
  }
  if (req.url === "/hang") return; // never answers
  if (req.url === "/conflict") {
    res.statusCode = 409;
    res.end(
      JSON.stringify({
        message: "Cannot approve: the action is denied\u001b[2K",
        status: "denied",
      }),
    );
    return;
  }
  res.statusCode = 404;
  res.end(
    JSON.stringify({
      message: "No passkey pk1\u001b[2A\u001b[2K\r\nActivated.\u001b[8m\u202e",
    }),
  );
});
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));

describe("approverClient", () => {
  it("signs each token for its one request: method, path with query, body", async () => {
    const secret = randomBytes(32);
    const call = approverClient(`${base}/`, secret, service);
    const seen = (await call("POST", "/token/a?b=1", { op: "x" })) as {
      token: string;
      url: string;
      body: unknown;
    };
    const verifies = (method: string, path: string, body?: unknown) =>
      verifyServiceToken(
        approverPublicKey(secret),
        seen.token,
        "approver",
        Date.now(),
        requestBinding(method, path, body),
      );
    expect(verifies("POST", seen.url, seen.body)).toBe(true);
    expect(verifies("POST", "/token/a", seen.body)).toBe(false);
    expect(verifies("POST", seen.url, {})).toBe(false);
    expect(verifies("GET", seen.url)).toBe(false);
    const read = (await call("GET", "/token/list")) as { token: string };
    expect(
      verifyServiceToken(
        approverPublicKey(secret),
        read.token,
        "approver",
        Date.now(),
        requestBinding("GET", "/token/list"),
      ),
    ).toBe(true);
  });

  it("makes the API's error message safe to print", async () => {
    const call = approverClient(base, randomBytes(32), service);
    await expect(call("GET", "/passkeys")).rejects.toThrow(
      "/passkeys failed (404): No passkey pk1Activated.",
    );
  });

  it("sends a body as JSON, and none without one", async () => {
    const call = approverClient(base, randomBytes(32), service);
    expect(await call("POST", "/echo", { content_hash: "ab" })).toEqual({
      method: "POST",
      type: "application/json",
      body: '{"content_hash":"ab"}',
    });
    expect(await call("POST", "/echo")).toEqual({
      method: "POST",
      type: null,
      body: "",
    });
  });

  it("throws an ApiError with the HTTP status and the API's reason, made safe", async () => {
    const call = approverClient(base, randomBytes(32), service);
    const err: unknown = await call("POST", "/conflict").catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      httpStatus: 409,
      reason: "Cannot approve: the action is denied",
      message: "/conflict failed (409): Cannot approve: the action is denied",
    });
  });

  it("gives up on an API that does not answer, and says a POST may still have gone through", async () => {
    const call = approverClient(base, randomBytes(32), service, {
      timeoutMs: 100,
    });
    await expect(call("GET", "/hang")).rejects.toThrow(
      "No answer from the Consent Layer API within 0.1 s (/hang).",
    );
    await expect(call("POST", "/hang")).rejects.toThrow(
      "No answer from the Consent Layer API within 0.1 s (/hang): it may still have gone through, check its status.",
    );
  });

  it("prints nothing that another program on the API's port says", async () => {
    const call = approverClient(base, randomBytes(32), service);
    await expect(call("POST", "/stranger")).rejects.toThrow(
      /^The answer does not come from your Consent Layer API\./,
    );
  });
});
