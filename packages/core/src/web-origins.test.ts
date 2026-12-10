import { describe, expect, it } from "vitest";
import { matchWebOrigin, parseWebOrigins } from "./web-origins.js";

describe("matchWebOrigin", () => {
  const local = ["http://localhost:3000"];

  it("matches a Host header naming a configured origin, in any case", () => {
    expect(matchWebOrigin("localhost:3000", local)).toBe(
      "http://localhost:3000",
    );
    expect(matchWebOrigin("LOCALHOST:3000", local)).toBe(
      "http://localhost:3000",
    );
  });

  it("matches nothing else: other ports, IPs, trailing dots, junk", () => {
    for (const host of [
      "localhost",
      "localhost:3001",
      "localhost:3000.",
      "localhost.:3000",
      "127.0.0.1:3000",
      "[::1]:3000",
      "evil.com",
      "evil.com:3000",
      "localhost:3000@evil.com",
      "localhost:3000/x",
      " localhost:3000",
      "",
      null,
      undefined,
    ])
      expect(matchWebOrigin(host, local), String(host)).toBeUndefined();
  });

  it("treats a scheme's default port as no port", () => {
    const tunnel = ["https://box.tail1.ts.net"];
    expect(matchWebOrigin("box.tail1.ts.net", tunnel)).toBe(
      "https://box.tail1.ts.net",
    );
    expect(matchWebOrigin("box.tail1.ts.net:443", tunnel)).toBe(
      "https://box.tail1.ts.net",
    );
    expect(matchWebOrigin("box.tail1.ts.net:80", tunnel)).toBeUndefined();
  });

  it("matches the origins parseWebOrigins returns", () => {
    const { webOrigins } = parseWebOrigins(
      "https://box.tail1.ts.net, https://box.tail1.ts.net:8443/",
    );
    expect(matchWebOrigin("box.tail1.ts.net:8443", webOrigins)).toBe(
      "https://box.tail1.ts.net:8443",
    );
  });
});
