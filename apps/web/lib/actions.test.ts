import { describe, expect, it } from "vitest";
import {
  ActionSchema,
  AgentsSchema,
  VerifyReportSchema,
  approveCommand,
  countdown,
  crossing,
  denyFirst,
  mergeFirstPage,
  plain,
  previewRows,
} from "./actions";

// Written as code points, never typed raw: a raw bidi control or look-alike in source is a hazard.
const RLO = String.fromCharCode(0x202e);
const CYRILLIC_A = String.fromCharCode(0x430);
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);

const row = (label: string, value: string, unusual = false) => ({
  label,
  value,
  unusual,
});

describe("previewRows", () => {
  it("labels the well-known params and keeps the rest as their path", () => {
    expect(
      previewRows({ to: "bob@example.com", subject: "Hi", meta: { a: 1 } }),
    ).toEqual({
      rows: [
        row("Recipient", "bob@example.com"),
        row("Subject", "Hi"),
        row("meta.a", "1"),
      ],
      hidden: 0,
      cut: 0,
      more: 0,
      noManifest: false,
    });
  });

  it("numbers list items and counts attachments, the API's cut marker included", () => {
    expect(previewRows({ to: ["a@x", "b@x"] }).rows).toEqual([
      row("Recipient 1", "a@x"),
      row("Recipient 2", "b@x"),
    ]);
    expect(previewRows({ attachments: [{}, {}, "…(+3 more)"] }).rows).toEqual([
      {
        ...row("Attachments", "5"),
        note: "File names: check in the terminal.",
      },
    ]);
  });

  it("counts hidden and cut values, and shows no hidden one", () => {
    const p = previewRows({
      password: "[redacted]",
      to: "x",
      body: "long…",
      cc: ["a", "…(+2 more)"],
    });
    expect(p.hidden).toBe(1);
    expect(p.cut).toBe(2);
    expect(p.rows.map((r) => r.value)).not.toContain("[redacted]");
  });

  it("says when there is nothing it can show", () => {
    for (const preview of [{ "(params)": "[redacted]" }, {}, null, undefined])
      expect(previewRows(preview).noManifest, JSON.stringify(preview)).toBe(
        true,
      );
    expect(previewRows({ secret: "[redacted]" })).toMatchObject({
      noManifest: false,
      hidden: 1,
      rows: [],
    });
  });

  it("gives no label to keys an object would inherit", () => {
    expect(previewRows({ constructor: "x" }).rows).toEqual([
      row("constructor", "x"),
    ]);
  });

  it("shows at most 50 rows and counts the rest", () => {
    const many = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`k${i}`, i]),
    );
    const p = previewRows(many);
    expect(p.rows).toHaveLength(50);
    expect(p.more).toBe(10);
  });

  it("marks values with characters outside printable ASCII, a stripped bidi control included", () => {
    const p = previewRows({
      to: `bob@p${CYRILLIC_A}ypal.com`,
      file: `${RLO}evil`,
      subject: "bob@paypal.com",
      body: "a\nb",
      tab: "a\tb",
    });
    expect(p.rows.map((r) => [r.label, r.unusual])).toEqual([
      ["Recipient", true],
      ["file", true],
      ["Subject", false],
      ["body", true],
      ["tab", true],
    ]);
    expect(p.rows[1]?.value).toBe("evil");
  });

  it("marks a value whose escape sequence hid text, as the CLI does (P2.1c review, M2)", () => {
    const p = previewRows({
      to: `${ESC}]attacker@evil.example, ${BEL}boss@company.example`,
      cc: "boss@company.example",
    });
    // The page cannot show what the escape hid; the marker sends you to the terminal.
    expect(p.rows).toEqual([
      row("Recipient", "boss@company.example", true),
      row("Cc", "boss@company.example"),
    ]);
  });

  it("does not mark the API's own cut markers, only what is left of the value", () => {
    const p = previewRows({
      a: "x".repeat(200) + "…",
      b: ["y", "…(+3 more)"],
      c: `p${CYRILLIC_A}ypal.com…`,
      d: "one … two",
    });
    expect(p.rows.map((r) => [r.label, r.unusual])).toEqual([
      ["a", false],
      ["b[0]", false],
      ["b[1]", false],
      ["c", true],
      ["d", true],
    ]);
  });

  it("marks a row whose key hid text, as the CLI spells it out (P2.1c re-check)", () => {
    // Keys inside a param are the agent's: an escape there hides text from the label.
    const p = previewRows({
      to: { [`boss@corp.com${ESC}]attacker@evil.com${BEL}`]: "x" },
      files: { [`notes.txt${ESC}]/../../.ssh/authorized_keys${BEL}`]: "k" },
      [`p${CYRILLIC_A}th`]: "/tmp/a",
      cc: { "boss@corp.com": "x" },
    });
    expect(p.rows).toEqual([
      row("to.boss@corp.com", "x", true),
      row("files.notes.txt", "k", true),
      row(`p${CYRILLIC_A}th`, "/tmp/a", true),
      row("cc.boss@corp.com", "x"),
    ]);
    expect(p.rows.map((r) => r.label).join(" ")).not.toContain("attacker");
    expect(p.rows.map((r) => r.label).join(" ")).not.toContain(
      "authorized_keys",
    );
  });

  it("counts a value this page cut as cut short, once (P2.1c re-check)", () => {
    const p = previewRows({
      a: "x".repeat(1_000),
      b: `${"y".repeat(500)}…`,
      c: "z".repeat(400),
    });
    expect(p.cut).toBe(2);
    expect(Array.from(p.rows[0]?.value ?? "")).toHaveLength(400);
    expect(p.rows[0]?.value.endsWith("…")).toBe(true);
    expect(p.rows[2]?.value).toBe("z".repeat(400));
  });

  it("makes every label and value plain text", () => {
    const p = previewRows({ [`${ESC}[31mkey`]: `${ESC}[2Jhi\nthere` });
    expect(p.rows).toEqual([row("key", "hi ⏎ there", true)]);
  });
});

describe("plain", () => {
  it("shows line breaks as ⏎ and removes controls, escapes and bidi", () => {
    expect(plain("a\nb", 10)).toBe("a ⏎ b");
    expect(plain(`${RLO}evil`, 10)).toBe("evil");
    expect(plain(`${ESC}]0;t${BEL}hi`, 10)).toBe("hi");
  });

  it("cuts to the cap with an ellipsis", () => {
    const out = plain("x".repeat(500), 400);
    expect(Array.from(out)).toHaveLength(400);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("countdown", () => {
  it("reads m:ss, or h:mm:ss from an hour, rounding up", () => {
    expect(countdown(65_000)).toBe("1:05");
    expect(countdown(3_725_000)).toBe("1:02:05");
    expect(countdown(999)).toBe("0:01");
    expect(countdown(0)).toBe("0:00");
    expect(countdown(-5)).toBe("0:00");
  });
});

describe("crossing", () => {
  it("names the last of 5 minutes, 1 minute and zero passed between two ticks", () => {
    expect(crossing(300_001, 300_000)).toBe("5 minutes");
    expect(crossing(299_000, 298_000)).toBeUndefined();
    expect(crossing(61_000, 59_000)).toBe("1 minute");
    expect(crossing(400_000, 30_000)).toBe("1 minute");
    expect(crossing(1_000, 0)).toBe("end");
    expect(crossing(1_000, -500)).toBe("end");
    expect(crossing(-1, -1_001)).toBeUndefined();
  });
});

describe("ActionSchema", () => {
  const action = {
    id: "01JZ0000000000000000000000",
    agent: "a",
    server: "mail",
    tool: "send",
    action: "mail.send",
    risk: 2,
    provenance: "agent",
    provenance_detail: null,
    decision: "ASK",
    rule_id: "risk_tier",
    reason: "r",
    status: "pending_approval",
    status_reason: null,
    params_preview: {},
    created_at: null,
    execute_at: null,
    expires_at: null,
  };

  it("reads an action, and refuses an id that is not a ULID", () => {
    expect(ActionSchema.safeParse(action).success).toBe(true);
    for (const id of ["x; rm -rf ~", "01jz0000000000000000000000", ""])
      expect(ActionSchema.safeParse({ ...action, id }).success, id).toBe(false);
  });

  it("puts only a ULID in the approve command", () => {
    expect(approveCommand(action.id)).toBe(
      "pnpm consent:approve 01JZ0000000000000000000000",
    );
    expect(() => approveCommand("x; rm -rf ~")).toThrow();
  });
});

describe("denyFirst", () => {
  const first = (provenance: string, rule_id: string, more = {}) =>
    denyFirst({ provenance, rule_id, provenance_detail: null, ...more });

  it("is true for content the agent read and for values that need review", () => {
    expect(first("untrusted_content", "x")).toBe(true);
    for (const rule_id of ["needs_review", "gateway_review", "tool_review"])
      expect(first("agent", rule_id)).toBe(true);
    expect(first("agent", "risk_tier")).toBe(false);
  });

  it("is true for a revert with something that you did not choose", () => {
    const reverts = "01JZ0000000000000000000000";
    const provenance_detail = "The tool server's answer gave id.";
    expect(first("user", "risk_tier", { reverts, provenance_detail })).toBe(
      true,
    );
    expect(first("user", "risk_tier", { reverts })).toBe(false);
    expect(first("agent", "risk_tier", { provenance_detail })).toBe(false);
  });
});

describe("mergeFirstPage", () => {
  const a = (id: string, status = "staged") => ({ id, status });

  const ids = (r: { rows: { id: string }[]; reloaded: boolean }) => ({
    ids: r.rows.map((row) => row.id),
    reloaded: r.reloaded,
  });

  it("puts the newest page first and keeps the older pages already loaded below it", () => {
    // Loaded: D C | B A (two pages of two). F and E arrived since: the new first page is F E D C.
    const loaded = [a("D"), a("C"), a("B"), a("A")];
    expect(
      ids(mergeFirstPage([a("F"), a("E"), a("D"), a("C")], loaded, 4)),
    ).toEqual({ ids: ["F", "E", "D", "C", "B", "A"], reloaded: false });
    // A full page that just reaches the newest loaded row skips nothing.
    expect(ids(mergeFirstPage([a("F"), a("E"), a("D")], loaded, 3))).toEqual({
      ids: ["F", "E", "D", "C", "B", "A"],
      reloaded: false,
    });
  });

  it("keeps only the new page when a full one does not reach the loaded rows (P2.1c review, M1)", () => {
    // Loaded: B A. Then E (a staged send), and F G H I arrived: the new full page is I H G F.
    // Merging would show I H G F B A, with E missing and nothing to say so.
    const merged = mergeFirstPage(
      [a("I"), a("H"), a("G"), a("F")],
      [a("B"), a("A")],
      4,
    );
    expect(ids(merged)).toEqual({ ids: ["I", "H", "G", "F"], reloaded: true });
  });

  it("merges a page that is not full: it holds everything newer", () => {
    expect(ids(mergeFirstPage([a("D"), a("C")], [], 4))).toEqual({
      ids: ["D", "C"],
      reloaded: false,
    });
  });

  it("takes each row's new state from the first page", () => {
    expect(
      mergeFirstPage([a("B", "cancelled"), a("A")], [a("B"), a("A")], 50).rows,
    ).toEqual([a("B", "cancelled"), a("A")]);
  });

  it("goes by the API's order, not by the time in an id", () => {
    // Z ran offline, long ago: it is new here, and its id sorts first.
    expect(
      ids(mergeFirstPage([a("0"), a("D")], [a("D"), a("C"), a("B")], 2)),
    ).toEqual({ ids: ["0", "D", "C", "B"], reloaded: false });
  });

  it("is empty when the first page is", () => {
    expect(mergeFirstPage([], [a("A")], 50)).toEqual({
      rows: [],
      reloaded: false,
    });
  });
});

describe("AgentsSchema and VerifyReportSchema", () => {
  it("read GET /agents", () => {
    expect(AgentsSchema.parse({ agents: ["a", "b"], truncated: true })).toEqual(
      { agents: ["a", "b"], truncated: true },
    );
    expect(() => AgentsSchema.parse({ agents: ["a"] })).toThrow();
  });

  it("read GET /audit/verify, broken or not", () => {
    const report = {
      valid: false,
      events: 12,
      head: { seq: 12, hash: "h" },
      checkpoints: 1,
      first_broken: { seq: 4, id: null, problem: "hash does not match" },
      problems: ["p"],
      warnings: [],
    };
    expect(VerifyReportSchema.parse(report)).toMatchObject(report);
    expect(
      VerifyReportSchema.parse({ ...report, valid: true, first_broken: null }),
    ).toMatchObject({ first_broken: null });
    expect(() =>
      VerifyReportSchema.parse({ ...report, problems: [1] }),
    ).toThrow();
  });
});
