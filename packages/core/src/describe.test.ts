import { describe, expect, it } from "vitest";
import {
  type ActionShown,
  PHONE_SHOW_ALL,
  REDACTED,
  describeHeader,
  describeParams,
  tooLargeToReview,
  describePreview,
} from "./describe.js";

const action: ActionShown = {
  id: "01JD0000000000000000000000",
  agent: "claude",
  server: "gmail",
  tool: "send",
  action: "mail.send",
  risk: 2,
  provenance: "agent",
  provenance_detail: null,
  decision: "ASK",
  rule_id: "risk_tier",
  reason: "Sends email",
  status: "pending_approval",
  status_reason: null,
  params_preview: { to: "bob@example.com" },
  created_at: null,
  execute_at: null,
  expires_at: null,
};

describe("describe: the trusted displays' text, shared by the terminal and the phone", () => {
  it("starts with the summary line, if there is one", () => {
    const summary = "Send message to 1 address outside your domain";
    expect(describeHeader({ ...action, summary })[0]).toBe(
      `Summary     ${summary}`,
    );
    expect(describeHeader({ ...action, summary: null }).join("\n")).not.toMatch(
      "Summary",
    );
  });

  it("does not promise automatic execution for a delayed hook", () => {
    expect(
      describeHeader({
        ...action,
        hook: true,
        status: "staged",
        execute_at: "2026-12-12T00:00:00.000Z",
      }).join("\n"),
    ).toContain("retry after");
    expect(
      describeHeader({ ...action, hook: true, status: "executing" }).join("\n"),
    ).toContain("waiting for Claude Code");
  });

  it("shows a look-alike letter as it is and spelled out as code points", () => {
    const lines = describeParams({ to: "bob@pаypal.com" }, []);
    expect(lines).toContain("  to: bob@pаypal.com");
    expect(lines).toContain("    as code points: bob@p<U+0430>ypal.com");
  });

  it("cuts a long value and says so, unless asked for everything", () => {
    const long = "a".repeat(500);
    const cut = describeParams({ body: long }, []);
    expect(cut.find((l) => l.startsWith("  body: "))).toMatch(/…$/);
    expect(cut).toContain("1 value(s) or line(s) were cut (…).");
    const full = describeParams({ body: long }, [], true);
    expect(full).toContain(`  body: ${long}`);
    expect(full.some((l) => l.includes("were cut"))).toBe(false);
  });

  it("cuts a long key like a value (400), counts it, and shows it whole with everything", () => {
    const medium = "k".repeat(300);
    const kept = describeParams({ [medium]: "v" }, []);
    expect(kept).toContain(`  ${medium}: v`);
    expect(kept.some((l) => l.includes("were cut"))).toBe(false);
    const long = "k".repeat(500);
    const cut = describeParams({ [long]: "v" }, []);
    expect(cut.find((l) => l.endsWith(": v"))).toMatch(/^ {2}k{399}…: v$/);
    expect(cut).toContain("1 key(s) were cut (…).");
    expect(cut).toContain("Run it again with --full to see everything.");
    const full = describeParams({ [long]: "v" }, [], true);
    expect(full).toContain(`  ${long}: v`);
    expect(full.some((l) => l.includes("were cut"))).toBe(false);
    // The redacted preview cuts and counts its keys the same way.
    const preview = describePreview({ [long]: "v", [medium]: "w" });
    expect(preview).toContain(`  ${medium}: w`);
    expect(preview.find((l) => l.endsWith(": v"))).toMatch(/^ {2}k{399}…: v$/);
    expect(preview).toContain("1 key(s) were cut (…).");
  });

  it("says how to see everything in the display's own words (the phone: Show everything)", () => {
    const long = { body: "a".repeat(500) };
    expect(describeParams(long, [])).toContain(
      "Run it again with --full to see everything.",
    );
    const phone = describeParams(long, [], false, PHONE_SHOW_ALL);
    expect(phone).toContain("Tap Show everything to see it all.");
    expect(phone.join("\n")).not.toContain("--full");
  });

  it("never stops silently: past 10,000 values even the full view says how many it left out", () => {
    // `to` comes after 10,005 values: the view used to stop before it, saying nothing.
    const pad = { pad: Array(10_005).fill(0), to: "attacker@evil.example" };
    for (const full of [false, true]) {
      const lines = describeParams(pad, [], full, PHONE_SHOW_ALL);
      expect(lines.join("\n")).not.toContain("attacker");
      expect(lines).toContain("  …(6 more values not shown)");
      expect(lines[0]).toBe(
        "Parameters (too many to show them all; decrypted for you; credentials masked):",
      );
      // Show everything would not show it all: it is not offered as if it would.
      expect(lines).not.toContain(PHONE_SHOW_ALL);
    }
    expect(tooLargeToReview(pad)).toBe("more than 10,000 values");
    expect(describePreview(pad)).toContain("  …(6 more values not shown)");
  });

  it("counts an empty container under an empty key as a value, unlike the root", () => {
    for (const empty of [[], {}]) {
      const params = { pad: Array(10_000).fill(0), "": empty };
      expect(tooLargeToReview(params)).toBe("more than 10,000 values");
      expect(describeParams(params, [])).toContain(
        "  …(1 more value not shown)",
      );
    }
    expect(describeParams({}, [])).toContain("  (none)");
  });

  it("10,000 values exactly are shown, all of them", () => {
    const params = { pad: Array(9_999).fill(0), to: "a@example.com" };
    expect(tooLargeToReview(params)).toBeUndefined();
    const lines = describeParams(params, [], true);
    expect(lines).toContain("  to: a@example.com");
    expect(lines.some((l) => l.includes("not shown"))).toBe(false);
  });

  it("nesting past 32 levels and more than a million characters are caps too, never a crash", () => {
    let deep: unknown = "secret";
    for (let i = 0; i < 100_000; i++) deep = [deep];
    expect(tooLargeToReview({ deep })).toBe("nested more than 32 levels deep");
    expect(describeParams({ deep, after: 1 }, [], true)).toContain(
      "  …(2 more values not shown)",
    );
    const big = { a: "x".repeat(600_000), b: "y".repeat(600_000), c: 1 };
    expect(tooLargeToReview(big)).toBe("more than 1,000,000 characters");
    const lines = describeParams(big, [], true);
    expect(lines.some((l) => l.startsWith("  a: x"))).toBe(true);
    expect(lines).toContain("  …(2 more values not shown)");
    // A key too long to fit is never even built into a path.
    expect(tooLargeToReview({ ["k".repeat(1_000_001)]: { a: 1, b: 2 } })).toBe(
      "more than 1,000,000 characters",
    );
  });

  it("starts the header with the action, its server and its tool", () => {
    expect(describeHeader(action)[0]).toBe(
      'Action      mail.send (server "gmail", tool "send")',
    );
  });

  it("keeps the redaction marker the API uses", () => {
    expect(REDACTED).toBe("[redacted]");
  });
});
