import { describe, expect, it } from "vitest";
import {
  type ActionShown,
  PHONE_SHOW_ALL,
  REDACTED,
  describeHeader,
  describeParams,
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

  it("starts the header with the action, its server and its tool", () => {
    expect(describeHeader(action)[0]).toBe(
      'Action      mail.send (server "gmail", tool "send")',
    );
  });

  it("keeps the redaction marker the API uses", () => {
    expect(REDACTED).toBe("[redacted]");
  });
});
