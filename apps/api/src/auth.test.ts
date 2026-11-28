import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import {
  AUTH_BODY_LIMIT,
  authLogLine,
  authMiddleware,
  authPathAllowed,
  hostAllowed,
  transportsValid,
} from "./auth.js";

const ORIGINS = ["http://localhost:3000"];

describe("hostAllowed (DNS rebinding)", () => {
  it("accepts loopback names on any port and the web origins' hostname", () => {
    for (const host of [
      "127.0.0.1:3001",
      "localhost:3001",
      "[::1]:3001",
      "localhost",
      "LOCALHOST:3000",
    ])
      expect(hostAllowed(host, ORIGINS)).toBe(true);
    expect(hostAllowed("box.tail1.ts.net", ["https://box.tail1.ts.net"])).toBe(
      true,
    );
  });

  it("refuses any other host, a look-alike and a missing header", () => {
    for (const host of [
      "evil.com",
      "evil.com:3001",
      "localhost.evil.com",
      "127.0.0.1.nip.io:3001",
      "box.tail1.ts.net",
      "",
      "local host",
    ])
      expect(hostAllowed(host, ORIGINS)).toBe(false);
    expect(hostAllowed(undefined, ORIGINS)).toBe(false);
  });
});

describe("authPathAllowed (Better Auth endpoints we use)", () => {
  it("allows exactly the passkey ceremonies, get-session and sign-out", () => {
    for (const [method, path] of [
      ["GET", "/auth/passkey/generate-register-options"],
      ["POST", "/auth/passkey/verify-registration"],
      ["GET", "/auth/passkey/generate-authenticate-options"],
      ["POST", "/auth/passkey/verify-authentication"],
      ["GET", "/auth/get-session"],
      ["POST", "/auth/sign-out"],
      ["GET", "/auth/passkey/generate-register-options?context=x"],
    ] as const)
      expect(authPathAllowed(method, path)).toBe(true);
  });

  it("refuses every other endpoint, method and path trick", () => {
    for (const [method, path] of [
      ["POST", "/auth/passkey/delete-passkey"],
      ["POST", "/auth/passkey/update-passkey"],
      ["GET", "/auth/passkey/list-user-passkeys"],
      ["POST", "/auth/sign-up/email"],
      ["POST", "/auth/sign-in/email"],
      ["POST", "/auth/update-user"],
      ["POST", "/auth/get-session"],
      ["GET", "/auth/sign-out"],
      ["GET", "/auth/passkey/../update-user"],
      ["GET", "/auth/passkey/generate-register-options/"],
      ["GET", "/auth/passkey/%67enerate-register-options"],
      ["GET", "/auth//get-session"],
    ] as const)
      expect(authPathAllowed(method, path)).toBe(false);
  });
});

describe("authMiddleware (in front of every route)", () => {
  function run(
    url: string,
    handler: () => Promise<void>,
    host = "127.0.0.1:3001",
    extra: Record<string, string> = {},
  ) {
    const headers: Record<string, string> = {};
    const res = {
      statusCode: 200,
      headersSent: false,
      body: "",
      setHeader: (k: string, v: string) => {
        headers[k] = v;
      },
      end(body?: string) {
        this.body = body ?? "";
      },
    };
    let nexted = false;
    const middleware = authMiddleware(handler, ORIGINS);
    middleware(
      {
        url,
        method: "POST",
        headers: { host, ...extra },
      } as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      () => {
        nexted = true;
      },
    );
    return { res, headers, nexted: () => nexted };
  }
  const neverCalled = () => Promise.reject(new Error("must not be called"));

  it("passes other routes on, asking for no caching", () => {
    const r = run("/actions", neverCalled);
    expect(r.nexted()).toBe(true);
    expect(r.headers["cache-control"]).toBe("no-store");
  });

  it("refuses an unknown host and an unused auth endpoint", () => {
    expect(run("/health", neverCalled, "evil.com").res.statusCode).toBe(421);
    expect(run("/auth/sign-up/email", neverCalled).res.statusCode).toBe(404);
  });

  it("refuses auth request bodies over 100 KB, and bodies without a length", () => {
    let called = false;
    const handler = () => {
      called = true;
      return Promise.resolve();
    };
    const big = run("/auth/sign-out", handler, undefined, {
      "content-length": String(AUTH_BODY_LIMIT + 1),
    });
    expect(big.res.statusCode).toBe(413);
    const chunked = run("/auth/sign-out", handler, undefined, {
      "transfer-encoding": "chunked",
    });
    expect(chunked.res.statusCode).toBe(411);
    expect(
      run("/auth/sign-out", handler, undefined, { "content-length": "junk" })
        .res.statusCode,
    ).toBe(413);
    expect(called).toBe(false);
    run("/auth/sign-out", handler, undefined, {
      "content-length": String(AUTH_BODY_LIMIT),
    });
    expect(called).toBe(true);
    expect(AUTH_BODY_LIMIT).toBe(100 * 1024);
  });

  it("answers 503 instead of crashing when Better Auth throws", async () => {
    const r = run("/auth/sign-out", () => Promise.reject(new Error("db down")));
    await new Promise((resolve) => setImmediate(resolve));
    expect(r.res.statusCode).toBe(503);
    expect(r.res.body).toContain("could not process");
  });
});

describe("authLogLine (Better Auth's logs)", () => {
  const code = "Zm9vYmFyYmF6cXV4cXV1eGZvb2JhcmJhenF1eHF1dXg";
  it("redacts codes, handles and tokens and keeps errors to their first line", () => {
    const line = authLogLine(`Failed to verify registration ${code}`, [
      new Error(`insert failed\nparams: ${code},owner`),
      { context: code },
    ]);
    expect(line).not.toContain(code);
    expect(line).not.toContain("params");
    expect(line).toBe(
      "Failed to verify registration [redacted] Error: insert failed [object]",
    );
  });
});

describe("transportsValid (what a registration may say it is reachable over)", () => {
  const body = (transports: unknown) => ({
    response: { response: { transports } },
  });

  it("accepts WebAuthn's transports, none, or no list at all", () => {
    expect(transportsValid(body(undefined))).toBe(true);
    expect(transportsValid({ response: { response: {} } })).toBe(true);
    expect(transportsValid(body([]))).toBe(true);
    expect(transportsValid(body(["internal", "hybrid"]))).toBe(true);
    expect(
      transportsValid(
        body([
          "ble",
          "cable",
          "hybrid",
          "internal",
          "nfc",
          "smart-card",
          "usb",
        ]),
      ),
    ).toBe(true);
  });

  it("refuses escape sequences, look-alikes, other types and long lists", () => {
    const ESC = "\u001b";
    for (const transports of [
      [`internal${ESC}[4A${ESC}[2K  provider    iCloud Keychain`],
      [`usb${ESC}[8m`],
      ["nfc\r\n  AAGUID      fbfc3007-154e-4ecc-8c0b-6e020557d7bd"],
      ["USB"],
      ["usb "],
      ["bluetooth"],
      [""],
      [1],
      [null],
      ["usb", ["nfc"]],
      "usb",
      null,
      { 0: "usb" },
      Array<string>(8).fill("usb"),
    ])
      expect(
        transportsValid(body(transports)),
        JSON.stringify(transports),
      ).toBe(false);
  });
});
