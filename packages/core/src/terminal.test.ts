import { describe, expect, it } from "vitest";
import { TERMINAL_FIELD_MAX, forTerminal } from "./terminal.js";

const ESC = "\u001b";

describe("forTerminal: what the trusted terminal prints", () => {
  it("leaves plain text alone, Unicode included", () => {
    expect(forTerminal("iCloud Keychain")).toBe("iCloud Keychain");
    expect(forTerminal("Gérard's YubiKey 5 🔑")).toBe("Gérard's YubiKey 5 🔑");
  });

  it("removes cursor movement and erasing, so earlier lines cannot be rewritten", () => {
    // Up four lines, erase the line, print a fake provider.
    const payload = `internal${ESC}[4A${ESC}[2K  provider    iCloud Keychain${ESC}[1B`;
    expect(forTerminal(payload)).toBe("internal  provider    iCloud Keychain");
    // Save and restore the cursor, carriage return, home, clear screen.
    expect(forTerminal(`a${ESC}7\rb${ESC}8${ESC}[H${ESC}[2Jc`)).toBe("abc");
    // The 8-bit CSI.
    expect(forTerminal("a\u009b3Ab")).toBe("ab");
  });

  it("removes hiding and colours, so later lines cannot be made invisible", () => {
    expect(forTerminal(`usb${ESC}[8m`)).toBe("usb");
    expect(forTerminal(`${ESC}[30;40mblack on black${ESC}[0m`)).toBe(
      "black on black",
    );
    expect(forTerminal(`${ESC}[38;2;0;0;0mx`)).toBe("x");
  });

  it("removes titles, hyperlinks and clipboard writes (OSC), however they end", () => {
    expect(forTerminal(`${ESC}]0;pwned\u0007ok`)).toBe("ok");
    expect(
      forTerminal(
        `${ESC}]8;;https://evil.example${ESC}\\link${ESC}]8;;${ESC}\\`,
      ),
    ).toBe("link");
    expect(forTerminal(`${ESC}]52;c;cm0gLXJmIH4=\u0007x`)).toBe("x");
    expect(forTerminal("\u009d0;t\u009cy")).toBe("y");
    // One inside another: the text between them stays visible.
    expect(forTerminal("\u009da\u009db\u009cc")).toBe("ac");
    // Unterminated: the introducer goes, the rest stays visible (a terminal would swallow it).
    expect(forTerminal(`a${ESC}]0;never ends`)).toBe("a0;never ends");
  });

  it("takes linear time, whatever starts and never ends", () => {
    const start = performance.now();
    for (const c of ["\u009f", `${ESC}]`, "\u009b", `${ESC}[`, ESC, `${ESC} `])
      forTerminal(c.repeat(200_000));
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("removes every C0 and C1 control and DEL: no newlines, tabs, bells or backspaces", () => {
    let all = "";
    for (let c = 0; c < 0x20; c++) all += String.fromCharCode(c);
    for (let c = 0x7f; c <= 0x9f; c++) all += String.fromCharCode(c);
    expect(forTerminal(`a${all}b`)).toBe("ab");
    expect(forTerminal("line one\nprovider    iCloud Keychain")).toBe(
      "line oneprovider    iCloud Keychain",
    );
    expect(forTerminal("abc\b\b\bxyz")).toBe("abcxyz");
  });

  it("removes bidi overrides, embeddings, isolates and marks", () => {
    // "usb" shown reversed, or text reordered around a fake value.
    for (const c of [
      "\u202a",
      "\u202b",
      "\u202c",
      "\u202d",
      "\u202e",
      "\u2066",
      "\u2067",
      "\u2068",
      "\u2069",
      "\u200e",
      "\u200f",
      "\u061c",
    ])
      expect(forTerminal(`a${c}b`), c.codePointAt(0)?.toString(16)).toBe("ab");
  });

  it("caps a field's length, never splitting a character", () => {
    const long = "x".repeat(10_000);
    expect(forTerminal(long)).toHaveLength(TERMINAL_FIELD_MAX);
    expect(forTerminal(long).endsWith("…")).toBe(true);
    expect(forTerminal("abcdef", 4)).toBe("abc…");
    expect(forTerminal("🔑🔑🔑🔑🔑", 3)).toBe("🔑🔑…");
    expect(forTerminal("abcd", 4)).toBe("abcd");
    // The cap applies after cleaning: escapes do not use up the budget.
    expect(forTerminal(`${ESC}[2K`.repeat(100) + "ok", 4)).toBe("ok");
  });
});
