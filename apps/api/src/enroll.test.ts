import { encode } from "uqr";
import { describe, expect, it } from "vitest";
import { forTerminal, PromptAborted } from "@consent-layer/core";
import {
  IssuedSchema,
  type PairingAnswer,
  confirmPairing,
  confirmReset,
  enrollmentLink,
  linkInstructions,
  linkLifetime,
  pairingQuestion,
  qrLines,
  type Passkey,
  PasskeySchema,
  activates,
  activationQuestion,
  describeNewPasskey,
} from "./enroll.js";
import { knownProvider, providerName } from "./passkey-providers.js";
import { formatPasskeys } from "./passkeys.js";

const passkey = (over: Partial<Passkey> = {}): Passkey => ({
  id: "pk1",
  credential: "0123456789abcdef",
  name: null,
  aaguid: "fbfc3007-154e-4ecc-8c0b-6e020557d7bd",
  provider: "iCloud Keychain",
  device_type: "multiDevice",
  backed_up: true,
  transports: ["internal", "hybrid"],
  created_at: "2026-11-27T10:00:00.000Z",
  activated_at: null,
  channel: "desktop",
  device_key: null,
  ...over,
});

describe("providerName (what the authenticator says it is)", () => {
  it("never finds a name in Object.prototype", () => {
    for (const key of [
      "constructor",
      "__proto__",
      "toString",
      "hasOwnProperty",
      "valueOf",
    ]) {
      expect(knownProvider(key), key).toBeUndefined();
      expect(providerName(key), key).toBe("not recognised");
      expect(activates(passkey({ aaguid: key }), "y"), key).toBe(false);
    }
  });

  it("names a few well-known providers, in any case", () => {
    expect(providerName("fbfc3007-154e-4ecc-8c0b-6e020557d7bd")).toBe(
      "iCloud Keychain",
    );
    expect(providerName("EA9B8D66-4D01-1D21-3CE4-B6B48CB575D4")).toBe(
      "Google Password Manager",
    );
  });

  it("says when there is no AAGUID or it is not one it knows", () => {
    expect(providerName(null)).toMatch(/^not reported/);
    expect(providerName("00000000-0000-0000-0000-000000000000")).toMatch(
      /^not reported/,
    );
    expect(providerName("01020304-0506-0708-0102-030405060708")).toBe(
      "not recognised",
    );
  });
});

describe("the terminal's text", () => {
  it("shows the new passkey and warns that what it reports can be faked", () => {
    const lines = describeNewPasskey(passkey()).join("\n");
    expect(lines).toContain("provider    iCloud Keychain");
    expect(lines).toContain("it can claim anything");
    expect(lines).toContain("AAGUID      fbfc3007-154e-4ecc-8c0b-6e020557d7bd");
    expect(lines).toContain("synced (multi-device), backed up");
    expect(lines).toContain("transports  internal, hybrid");
    expect(lines).toContain("no agent controls");
    expect(lines).toContain("answer N");
    expect(lines).toContain(
      "You should have just approved this with your own device",
    );
    expect(lines).not.toContain("WARNING");
  });

  it("warns loudly about an unknown authenticator, and still reminds", () => {
    for (const aaguid of [
      null,
      "00000000-0000-0000-0000-000000000000",
      "01020304-0506-0708-0102-030405060708",
    ]) {
      const lines = describeNewPasskey(passkey({ aaguid })).join("\n");
      expect(lines, String(aaguid)).toContain(
        "WARNING: Unknown authenticator. If you didn't just see your OS biometric/security-key prompt, answer N.",
      );
      expect(lines).toContain(
        "You should have just approved this with your own device",
      );
    }
  });

  it("lists passkeys as active or WAITING", () => {
    const [first, second] = formatPasskeys([
      passkey({ activated_at: "2026-11-27T10:01:00.000Z" }),
      passkey({ id: "pk2", aaguid: null, provider: "not reported" }),
    ]);
    expect(first).toMatch(/^pk1 {2}active {3}iCloud Keychain {2}fbfc3007-/);
    expect(second).toMatch(/^pk2 {2}WAITING {2}not reported {2}no AAGUID/);
    expect(first).not.toContain("'s  ");
    const [theirs] = formatPasskeys([passkey({ person: "Asha\x1b[2K" })]);
    expect(theirs).toContain("Asha's  ");
    expect(formatPasskeys([])).toEqual(["No passkeys."]);
  });

  // Whoever made the passkey chose its transports (Better Auth stores them unchecked), and the
  // AAGUID and provider come from the API. None of it may move the cursor or hide text.
  const ESC = "\u001b";
  const hostile = [
    // Up four lines, erase, and print a fake provider over the real one.
    `internal${ESC}[4A${ESC}[2K  provider    iCloud Keychain`,
    // Hide everything printed after it (the warnings, the question).
    `usb${ESC}[8m`,
    // Newlines and carriage returns that start fake lines.
    "hybrid\r\n  AAGUID      fbfc3007-154e-4ecc-8c0b-6e020557d7bd",
    // A window title, and right-to-left text reordering what follows.
    `nfc${ESC}]0;Consent Layer\u0007\u202e`,
  ];
  // eslint-disable-next-line no-control-regex -- looking for them is the test
  const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
  const visible = (lines: string[]) => lines.some((l) => UNSAFE.test(l));

  it("prints no escape sequence, control character or bidi override the authenticator chose", () => {
    const lines = describeNewPasskey(
      passkey({
        transports: hostile,
        provider: `Google Password Manager${ESC}[1A`,
        aaguid: `ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4${ESC}[8m`,
      }),
    );
    expect(visible(lines)).toBe(false);
    // One line per field: nothing starts a line of its own.
    expect(lines.filter((l) => l.startsWith("  provider"))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith("  AAGUID"))).toHaveLength(1);
    expect(lines.join("\n")).toContain(
      "transports  internal  provider    iCloud Keychain, usb, hybrid  AAGUID",
    );
    // The warning for a passkey that is not what it says still shows.
    expect(lines.join("\n")).toContain("answer N");
  });

  it("caps what a field can print", () => {
    const lines = describeNewPasskey(
      passkey({ transports: ["x".repeat(5000), "y".repeat(5000)] }),
    );
    const line = lines.find((l) => l.startsWith("  transports")) ?? "";
    expect(line.length).toBeLessThan(250);
  });

  it("lists passkeys with the same protection", () => {
    const [line = ""] = formatPasskeys([
      passkey({
        id: `pk1${ESC}[2K\r`,
        provider: `iCloud Keychain${ESC}[8m`,
        aaguid: `\u202e${"a".repeat(1000)}`,
      }),
    ]);
    expect(visible([line])).toBe(false);
    expect(line).toMatch(/^pk1 {2}WAITING {2}iCloud Keychain {2}a+…/);
    expect(line.length).toBeLessThan(400);
  });
});

describe("activates (what the terminal's answer does)", () => {
  const known = { aaguid: "fbfc3007-154e-4ecc-8c0b-6e020557d7bd" };
  const unknown = [
    { aaguid: null },
    { aaguid: "00000000-0000-0000-0000-000000000000" },
    { aaguid: "01020304-0506-0708-0102-030405060708" },
  ];

  it("a recognised provider: y, yes or activate; anything else deletes it", () => {
    for (const answer of ["y", "Y", " yes ", "activate"])
      expect(activates(known, answer), answer).toBe(true);
    for (const answer of ["", "n", "no", "ok", "yy", "sure"])
      expect(activates(known, answer), answer).toBe(false);
    expect(activationQuestion(known)).toBe("Activate this passkey? [y/N] ");
  });

  it("an unknown authenticator: only the word activate; y and yes delete it", () => {
    for (const p of unknown) {
      for (const answer of ["activate", " ACTIVATE "])
        expect(activates(p, answer), answer).toBe(true);
      for (const answer of [
        "y",
        "yes",
        "",
        "activat",
        "activated",
        "activate it",
      ])
        expect(activates(p, answer), answer).toBe(false);
      expect(activationQuestion(p)).toContain('Type "activate"');
    }
  });
});

describe("ids from the API's replies", () => {
  it("are what they should be, so a fake API cannot put escape sequences in a path", () => {
    expect(
      PasskeySchema.safeParse(passkey({ id: "\u001b]0;pwn\u0007" })).success,
    ).toBe(false);
    expect(PasskeySchema.safeParse(passkey({ id: "pk_AbC-123" })).success).toBe(
      true,
    );
    expect(
      IssuedSchema.safeParse({
        id: "\u001b[2Kx",
        url: "http://localhost:3000/enroll#c",
        expires_at: "2026-11-28T10:10:00.000Z",
      }).success,
    ).toBe(false);
  });
});

describe("the enrolment link", () => {
  const code = "A".repeat(42) + "_";
  const origins = ["http://localhost:3000"];

  it("is shown only as <an approvals app origin>/enroll#<code>", () => {
    const link = `http://localhost:3000/enroll#${code}`;
    expect(enrollmentLink(link, origins)).toBe(link);
    expect(
      enrollmentLink(`https://me.tail1.ts.net/enroll#${code}`, [
        "https://me.tail1.ts.net",
      ]),
    ).toBe(`https://me.tail1.ts.net/enroll#${code}`);
  });

  it.each([
    `https://evil.example/enroll#${code}`,
    `http://localhost:3001/enroll#${code}`,
    `http://user@localhost:3000/enroll#${code}`,
    `http://localhost:3000/enroll/x#${code}`,
    `http://localhost:3000/enroll?next=https://evil.example#${code}`,
    `http://localhost:3000/enroll#${code}\u001b]0;pwn\u0007`,
    `http://localhost:3000/enroll#short`,
    `HTTP://localhost:3000/enroll#${code}`,
    `javascript:alert(1)//localhost:3000/enroll#${code}`,
    "not a url",
  ])("refuses anything else: %j", (url) => {
    expect(() => enrollmentLink(url, origins)).toThrow("is not shown");
  });
});

describe("a link for another origin (CONSENT_WEB_ORIGINS differs between the API and here)", () => {
  const code = "A".repeat(42) + "_";
  const refusal = (...args: Parameters<typeof enrollmentLink>) => {
    try {
      enrollmentLink(...args);
    } catch (err) {
      return (err as Error).message;
    }
    throw new Error("not refused");
  };

  it("says what each side has, where this one came from and what to do, never the code", () => {
    const message = refusal(
      `https://me.tail1.ts.net/pair#${code}`,
      ["http://localhost:3000"],
      "/pair",
      ".env",
    );
    expect(message).toBe(
      "The API sent a link for https://me.tail1.ts.net, but this terminal expects http://localhost:3000 (CONSENT_WEB_ORIGINS from .env), so the link is not shown. Set CONSENT_WEB_ORIGINS to the same value for the API and here (in .env, or exported in both), restart the API, then run pnpm consent:enroll --phone again.",
    );
    expect(message).not.toContain(code);
  });

  it("names the default when CONSENT_WEB_ORIGINS is set nowhere here", () => {
    expect(
      refusal(
        `https://me.tail1.ts.net/enroll#${code}`,
        ["http://localhost:3000"],
        "/enroll",
        "default",
      ),
    ).toContain(
      "this terminal expects http://localhost:3000 (CONSENT_WEB_ORIGINS is not set here, so the default), so the link is not shown.",
    );
  });
});

describe("how long the link works", () => {
  const now = new Date(2026, 11, 11, 17, 35, 0).getTime();
  const at = (minutes: number) =>
    new Date(now + minutes * 60_000).toISOString();

  it("in minutes, with the local time it ends", () => {
    expect(linkLifetime(at(10), now)).toBe("for 10 minutes (until 17:45)");
    expect(linkLifetime(at(1), now)).toBe("for 1 minute (until 17:36)");
    expect(linkLifetime("\u001b[31msoon", now)).toBe("until soon");
  });

  it("the desktop text: a passkey manager first, then the link and how long it works", () => {
    const text = linkInstructions({
      phone: false,
      link: "http://localhost:3000/enroll#x",
      expiresAt: at(10),
      now,
    });
    expect(text).toContain(
      "Your browser saves the passkey in a passkey manager. On Linux, set one up first (Bitwarden, or Google Password Manager signed in to Chrome): without one, Chrome asks only for a security key.",
    );
    expect(text).toContain("It works once, for 10 minutes (until 17:45):");
    expect(text.indexOf("passkey manager")).toBeLessThan(
      text.indexOf("http://localhost:3000/enroll#x"),
    );
  });

  it("the phone text: how long it works, and the phone's passkey manager", () => {
    const text = linkInstructions({
      phone: true,
      link: "https://me.tail1.ts.net/pair#x",
      expiresAt: at(10),
      now,
    });
    expect(text).toContain("It works once, for 10 minutes (until 17:45).");
    expect(text).toContain(
      "Your phone saves the passkey in its passkey manager (Google Password Manager on Android, iCloud Keychain on iPhone): make sure it is turned on.",
    );
  });

  it("--phone prints the QR code only; the link as text needs --show-link (what's on screen can be copied)", () => {
    const link = "https://me.tail1.ts.net/pair#CODE123";
    const hidden = linkInstructions({
      phone: true,
      link,
      expiresAt: at(10),
      now,
    });
    expect(hidden).not.toContain("pair#");
    expect(hidden).not.toContain("CODE123");
    expect(hidden).toContain(
      "No camera? Press Ctrl-C and run pnpm consent:enroll --phone --show-link, then type the link on your phone.",
    );
    const shown = linkInstructions({
      phone: true,
      link,
      expiresAt: at(10),
      now,
      showLink: true,
    });
    expect(shown).toContain(`  ${link}`);
    expect(shown).not.toContain("--show-link");
  });
});

describe("consent:enroll --reset asks for the word first (fifth review, L6)", () => {
  const ask = (answer: string) => ({
    lines: [] as string[],
    run(interactive = true) {
      return confirmReset({
        ask: (q) => {
          this.lines.push(q);
          return Promise.resolve(answer);
        },
        print: (line) => this.lines.push(line),
        interactive,
      });
    },
  });

  it.each([
    ["reset", true],
    [" RESET ", true],
    ["y", false],
    ["yes", false],
    ["", false],
  ])("answer %j: %s", async (answer, expected) => {
    expect(await ask(answer).run()).toBe(expected);
  });

  it("says that it is about everybody in a team", async () => {
    const t = ask("");
    await t.run();
    expect(t.lines[0]).toContain("of everybody in your team");
  });

  it("sends nothing without a terminal", async () => {
    const t = ask("reset");
    expect(await t.run(false)).toBe(false);
    expect(t.lines).toEqual([
      "No terminal: nothing was sent. Run this in your own terminal.",
    ]);
  });
});

describe("the phone pairing link and its QR code", () => {
  const code = "A".repeat(42) + "_";
  const origins = ["https://me.tail1.ts.net"];
  const link = `https://me.tail1.ts.net/pair#${code}`;

  it("is shown only as <an approvals app origin>/pair#<code>, and only when a phone link was asked for", () => {
    expect(enrollmentLink(link, origins, "/pair")).toBe(link);
    expect(() => enrollmentLink(link, origins)).toThrow("is not shown");
    expect(() =>
      enrollmentLink(
        `https://me.tail1.ts.net/enroll#${code}`,
        origins,
        "/pair",
      ),
    ).toThrow("is not shown");
  });

  // Back to modules: a full block is two light ones, a space two dark ones.
  const half: Record<string, [boolean, boolean]> = {
    "\u2588": [false, false],
    "\u2580": [false, true],
    "\u2584": [true, false],
    " ": [true, true],
  };
  const modules = (lines: string[]) =>
    lines.flatMap((line) => {
      const pairs = Array.from(line, (c) => half[c]);
      expect(pairs.every(Boolean)).toBe(true);
      return [pairs.map((p) => p![0]), pairs.map((p) => p![1])];
    });

  it("draws the link's QR code for a dark terminal, with the standard 4-module quiet zone", () => {
    const lines = qrLines(link);
    for (const line of lines) expect(forTerminal(line)).toBe(line);
    const { data, size } = encode(link, { border: 4 });
    expect(modules(lines).slice(0, size)).toEqual(data);
    // The quiet zone is light: full blocks on a dark background.
    expect(lines[0]).toBe("\u2588".repeat(size));
    expect(lines[1]).toBe("\u2588".repeat(size));
  });

  it("draws it for a light terminal with --light: dark modules drawn, the quiet zone left blank", () => {
    const lines = qrLines(link, { light: true });
    for (const line of lines) expect(forTerminal(line)).toBe(line);
    const { data, size } = encode(link, { border: 4, invert: true });
    expect(modules(lines).slice(0, size)).toEqual(data);
    expect(lines[0]).toBe(" ".repeat(size));
    expect(lines[1]).toBe(" ".repeat(size));
  });
});

describe("consent:enroll --phone asks for the code the phone shows", () => {
  const run = (answers: string[], replies: PairingAnswer[]) => {
    const asked: string[] = [];
    const printed: string[] = [];
    const sent: string[] = [];
    const outcome = confirmPairing({
      ask: (q) => {
        asked.push(q);
        const next = answers.shift();
        return next === undefined
          ? Promise.reject(new PromptAborted())
          : Promise.resolve(next);
      },
      print: (line) => printed.push(line),
      activate: (typed) => {
        sent.push(typed);
        return Promise.resolve(replies.shift()!);
      },
    });
    return { outcome, asked, printed, sent };
  };
  const wrong = (attempts_left: number): PairingAnswer => ({
    ok: false,
    message: attempts_left
      ? "That code doesn't match. Check your phone and type it again."
      : "Three wrong codes: the pairing was cancelled and the new passkey deleted. Run pnpm consent:enroll --phone again.",
    attempts_left,
  });

  it("activates on a match", async () => {
    const r = run(["04HM-ASW9"], [{ ok: true }]);
    expect(await r.outcome).toBe("activated");
    expect(r.asked).toEqual([pairingQuestion]);
    expect(r.sent).toEqual(["04HM-ASW9"]);
  });

  it("asks again while the API allows, and stops when it cancels", async () => {
    const r = run(["a", "b", "c"], [wrong(2), wrong(1), wrong(0)]);
    expect(await r.outcome).toBe("cancelled");
    expect(r.sent).toEqual(["a", "b", "c"]);
    expect(r.printed.at(-1)).toMatch(/^Three wrong codes/);
  });

  it("asks again after a mismatch, then activates", async () => {
    const r = run(["a", "04HM-ASW9"], [wrong(2), { ok: true }]);
    expect(await r.outcome).toBe("activated");
    expect(r.printed).toEqual([
      "That code doesn't match. Check your phone and type it again.",
    ]);
  });

  it("stops on Ctrl-C or EOF, sending nothing more", async () => {
    const r = run([], []);
    await expect(r.outcome).rejects.toBeInstanceOf(PromptAborted);
    expect(r.sent).toEqual([]);
  });
});
