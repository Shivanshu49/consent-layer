import { randomBytes } from "node:crypto";
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  ServerResponse,
} from "node:http";
import { signServiceToken } from "@consent-layer/core";
import { describe, expect, it } from "vitest";
import {
  AUTH_BODY_LIMIT,
  authLogLine,
  authMiddleware,
  checkForwarded,
  authPathAllowed,
  hostAllowed,
  transportsValid,
} from "./auth.js";

const ORIGINS = ["http://localhost:3000"];
const FORWARDER = randomBytes(32);
const NOW = 1_800_000_000_000;
const FORWARDED = ["x-forwarded-host", "x-forwarded-for", "x-forwarded-proto", "forwarded", "x-real-ip", "x-consent-forwarder"]; // prettier-ignore

describe("checkForwarded (headers only the approvals app may set)", () => {
  const check = (headers: IncomingHttpHeaders) => ({
    result: checkForwarded(headers, FORWARDER, ORIGINS, NOW),
    headers,
  });
  const spoofed = () => ({
    host: "127.0.0.1:3001",
    "x-forwarded-host": "evil.com",
    "x-forwarded-for": "10.0.0.1",
    "x-forwarded-proto": "https",
    forwarded: "for=10.0.0.1;host=evil.com",
    "x-real-ip": "10.0.0.1",
  });

  it("without a forwarder token, ignores every forwarded header: they are removed", () => {
    const { result, headers } = check(spoofed());
    expect(result).toBeUndefined();
    for (const name of FORWARDED) expect(headers).not.toHaveProperty(name);
    expect(headers.host).toBe("127.0.0.1:3001");
  });

  it("refuses a forwarder token that does not verify with 401", () => {
    const bad = [
      "junk",
      "",
      signServiceToken(randomBytes(32), "forwarder", NOW),
      signServiceToken(FORWARDER, "forwarder", NOW - 61_000),
      signServiceToken(FORWARDER, "gateway", NOW),
      signServiceToken(FORWARDER, "approver", NOW),
    ];
    for (const token of bad) {
      const { result, headers } = check({
        ...spoofed(),
        "x-forwarded-host": "localhost:3000",
        "x-consent-forwarder": token,
      });
      expect(result, token).toEqual({
        status: 401,
        message: "Invalid forwarder token",
      });
      for (const name of FORWARDED) expect(headers).not.toHaveProperty(name);
    }
    const twice = signServiceToken(FORWARDER, "forwarder", NOW);
    expect(
      check({ "x-consent-forwarder": `${twice}, ${twice}` }).result?.status,
    ).toBe(401);
  });

  it("with a valid token, checks the browser's host against the app's origins (421 otherwise)", () => {
    const token = signServiceToken(FORWARDER, "forwarder", NOW);
    for (const host of [
      undefined,
      "evil.com",
      "localhost:3001",
      "127.0.0.1:3000",
      ["localhost:3000", "evil.com"],
    ]) {
      const headers: IncomingHttpHeaders = { "x-consent-forwarder": token };
      if (host !== undefined) headers["x-forwarded-host"] = host;
      expect(check(headers).result, String(host)).toEqual({
        status: 421,
        message: "Unknown host",
      });
    }
    const { result, headers } = check({
      ...spoofed(),
      "x-forwarded-host": "localhost:3000",
      "x-consent-forwarder": token,
    });
    expect(result).toBeUndefined();
    for (const name of FORWARDED) expect(headers).not.toHaveProperty(name);
  });
});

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

  it("in our container also takes the app's container, by exactly one name and port", () => {
    expect(hostAllowed("consent-layer-api:3001", ORIGINS)).toBe(false);
    expect(hostAllowed("consent-layer-api:3001", ORIGINS, false)).toBe(false);
    expect(hostAllowed("consent-layer-api:3001", ORIGINS, true)).toBe(true);
    for (const container of [false, true]) {
      for (const host of [
        "consent-layer-api",
        "consent-layer-api:3000",
        "consent-layer-api:80",
        "consent-layer-api.evil.com:3001",
        "evil-consent-layer-api:3001",
        "consent-layer-api:3001.evil.com",
        "user@consent-layer-api:3001",
        " consent-layer-api:3001",
        "consent-layer-web:3000",
        "consent-layer-postgres:5432",
        "consent-layer-redis:6379",
        "0.0.0.0:3001",
        "evil.com",
        "",
        undefined,
      ])
        expect(hostAllowed(host, ORIGINS, container), host).toBe(false);
      expect(hostAllowed("127.0.0.1:3001", ORIGINS, container)).toBe(true);
      expect(hostAllowed("localhost:3000", ORIGINS, container)).toBe(true);
    }
  });
});

describe("authPathAllowed (Better Auth endpoints we use)", () => {
  it("allows exactly the passkey ceremonies, the password, get-session and sign-out", () => {
    for (const [method, path] of [
      ["GET", "/auth/passkey/generate-register-options"],
      ["POST", "/auth/passkey/verify-registration"],
      ["GET", "/auth/passkey/generate-authenticate-options"],
      ["POST", "/auth/passkey/verify-authentication"],
      ["POST", "/auth/password/sign-in"],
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
      ["GET", "/auth/password/sign-in"],
      ["POST", "/auth/password/set"],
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
    container = false,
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
    const middleware = authMiddleware(handler, ORIGINS, FORWARDER, container);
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

  it("answers the app's container only when it is in our container too", () => {
    const host = "consent-layer-api:3001";
    const outside = run("/actions", neverCalled, host);
    expect(outside.res.statusCode).toBe(421);
    expect(outside.nexted()).toBe(false);
    expect(run("/actions", neverCalled, host, {}, true).nexted()).toBe(true);
  });

  it("passes other routes on, asking for no caching", () => {
    const r = run("/actions", neverCalled);
    expect(r.nexted()).toBe(true);
    expect(r.headers["cache-control"]).toBe("no-store");
  });

  it("checks the forwarder token before anything else, then the Host header", () => {
    expect(
      run("/actions", neverCalled, undefined, { "x-consent-forwarder": "junk" })
        .res.statusCode,
    ).toBe(401);
    const forwarded = run("/actions", neverCalled, undefined, {
      "x-consent-forwarder": signServiceToken(FORWARDER, "forwarder"),
      "x-forwarded-host": "localhost:3000",
    });
    expect(forwarded.nexted()).toBe(true);
    // A forwarded Host does not stand in for the request's own.
    expect(
      run("/actions", neverCalled, "evil.com", {
        "x-consent-forwarder": signServiceToken(FORWARDER, "forwarder"),
        "x-forwarded-host": "localhost:3000",
      }).res.statusCode,
    ).toBe(421);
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
