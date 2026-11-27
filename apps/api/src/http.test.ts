import { describe, expect, it } from "vitest";
import { csrfOk } from "./http.js";

const ORIGINS = ["http://localhost:3000"];
const good: Record<string, string | string[]> = {
  origin: "http://localhost:3000",
  "x-consent-csrf": "1",
  "sec-fetch-site": "same-origin",
};
const without = (name: string) =>
  Object.fromEntries(Object.entries(good).filter(([k]) => k !== name));

describe("csrfOk (requests authenticated by the session cookie)", () => {
  it("lets reads through: they change nothing", () => {
    expect(csrfOk("GET", {}, ORIGINS)).toBe(true);
    expect(csrfOk("HEAD", {}, ORIGINS)).toBe(true);
  });

  it("needs the app's own origin and the custom header on anything else", () => {
    expect(csrfOk("POST", good, ORIGINS)).toBe(true);
    // Older browsers send no Sec-Fetch-Site: Origin and the header still decide.
    expect(csrfOk("POST", without("sec-fetch-site"), ORIGINS)).toBe(true);
  });

  it("refuses a missing or foreign origin, Origin: null, cross-site fetches and no header", () => {
    for (const headers of [
      without("origin"),
      without("x-consent-csrf"),
      { ...good, origin: "null" },
      { ...good, origin: "http://evil.com" },
      { ...good, origin: "http://localhost:3001" },
      { ...good, "sec-fetch-site": "cross-site" },
      { ...good, "sec-fetch-site": "same-site" },
      { ...good, "x-consent-csrf": "0" },
      { ...good, origin: ["http://localhost:3000", "http://evil.com"] },
    ])
      expect(csrfOk("POST", headers, ORIGINS)).toBe(false);
  });
});
