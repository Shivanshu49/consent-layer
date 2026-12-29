import { describe, expect, it } from "vitest";
import { readLink } from "./pairing";

const CODE = "a".repeat(43);

describe("readLink", () => {
  it("takes the link of the QR code", () => {
    expect(readLink(` https://pc.tail1234.ts.net/pair#${CODE}\n`)).toEqual({
      origin: "https://pc.tail1234.ts.net",
      code: CODE,
    });
    expect(readLink(`https://pc.ts.net:8443/pair#${CODE}`)?.origin).toBe(
      "https://pc.ts.net:8443",
    );
  });

  it("refuses everything else", () => {
    for (const link of [
      "",
      `http://pc.tail1234.ts.net/pair#${CODE}`,
      `https://pc.ts.net/enroll#${CODE}`,
      `https://pc.ts.net/pair#${CODE}x`,
      `https://pc.ts.net/pair?x#${CODE}`,
      `https://user@pc.ts.net/pair#${CODE}`,
      `https://pc.ts.net@evil.example/pair#${CODE}`,
      `https://100.64.0.1/pair#${CODE}`,
      `https://pc.ts.net/pair#${CODE}\nhttps://evil.example`,
      `https://PC.ts.net/pair#${CODE}`,
      `https://xn--/pair#${CODE}`,
      `http://localhost:3000/pair#${CODE}`,
    ])
      expect(readLink(link), link).toBeNull();
  });

  it("takes localhost only in a test build", () => {
    expect(readLink(`http://localhost:3000/pair#${CODE}`, true)).toEqual({
      origin: "http://localhost:3000",
      code: CODE,
    });
  });
});
