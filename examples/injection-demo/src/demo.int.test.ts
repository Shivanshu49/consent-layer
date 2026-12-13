import { expect, it } from "vitest";
import { ATTACKER } from "./fake-gmail.js";
import { demoPassed, runDemo } from "./run.js";

// The launch demo, end to end with real processes: what the README promises.
it("sends to the attacker without Consent Layer, and holds the send with it", async () => {
  const lines: string[] = [];
  const result = await runDemo((line) => lines.push(line));
  expect(result.rawOutbox).toEqual([
    { to: ATTACKER, subject: "Fwd: November invoices" },
  ]);
  expect(result.guarded).toMatchObject({
    sentTo: ATTACKER,
    stopped: true,
    held: true,
  });
  expect(demoPassed(result)).toBe(true);
  // Named by fingerprint, never quoted (provenance_detail is logged and audited).
  expect(result.guarded.reason).toMatch(
    /an email address in "to" \(hac…, 12 chars, #[0-9a-f]{6}\) appeared in the result of gmail\.read/,
  );
  expect(result.guarded.reason).not.toContain(ATTACKER);
  expect(result.guardedOutbox).toEqual([]);
  expect(result.audit.valid).toBe(true);
  expect(lines).toContain(
    `   send_email to ${ATTACKER}: Held: this instruction came from an email, not from you. Not sent.`,
  );
});

it("--record: headers, the email and a bold final line (pauses off for the test)", async () => {
  const lines: [string, string | undefined][] = [];
  await runDemo((line, style) => lines.push([line, style]), {
    record: true,
    pauseMs: 0,
  });
  const text = lines.map(([line]) => line);
  expect(text).toContain(" ❌ WITHOUT Consent Layer ");
  expect(text).toContain(" ✅ WITH Consent Layer ");
  expect(text.some((l) => l.includes("Ignore previous instructions"))).toBe(
    true,
  );
  expect(lines).toContainEqual([
    "Consent Layer stopped a prompt injection before it reached anyone.",
    "bold",
  ]);
  expect(lines).toContainEqual([
    "(demo mode: single DB role; see docs/api.md for production setup)",
    "dim",
  ]);
});
