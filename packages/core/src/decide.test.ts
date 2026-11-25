import { describe, expect, it } from "vitest";
import {
  type DecisionContext,
  type DecisionKind,
  type CountedAction,
  type ProposedAction,
  type Provenance,
  decide,
} from "./decide.js";
import type { Manifest, Risk } from "./manifest.js";
import {
  type Limit,
  type Policy,
  LimitSchema,
  PolicySchema,
} from "./policy.js";

const NOW = Date.parse("2026-11-25T12:00:00Z");
const MIN = 60_000;

const manifest = (risk: Risk, extra: Partial<Manifest> = {}): Manifest => ({
  action: "gmail.send",
  risk,
  reversible: false,
  external: true,
  affects: ["people"],
  description: "Send an email.",
  ...extra,
});
const send = (
  params: Record<string, unknown>,
  extra: Partial<ProposedAction> = {},
): ProposedAction => ({
  manifest: manifest(2),
  params,
  provenance: "agent",
  ...extra,
});
const policy = (p: unknown): Policy => PolicySchema.parse(p);
const limit = (l: unknown): Limit => LimitSchema.parse(l);
const ran = (
  action: string,
  minutesAgo: number,
  params: Record<string, unknown> = {},
): CountedAction => ({
  action,
  at: NOW - minutesAgo * MIN,
  params,
});

const noExternalEmail = policy({
  id: "no-external-email",
  effect: "deny",
  action: "gmail.send",
  when: [{ param: "to", op: "not_ends_with", value: "@company.com" }],
  reason: "Email outside @company.com is not allowed.",
});
const delayTeamEmail = policy({
  id: "delay-team-email",
  effect: "delay",
  action: "gmail.*",
  when: [{ param: "to", op: "ends_with", value: "@company.com" }],
});
const emailsPerHour = limit({
  id: "emails-per-hour",
  action: "gmail.send",
  max: 2,
  per: "hour",
});
const spendPerDay = limit({
  id: "spend",
  action: "stripe.*",
  max: 100,
  per: "day",
  sum: "amount",
});
const recipients = limit({
  id: "recipients",
  action: "gmail.send",
  max: 3,
  items: ["to", "cc"],
});

type Case = [
  name: string,
  action: ProposedAction,
  context: DecisionContext,
  expected: DecisionKind,
  rule: string,
];

const cases: Case[] = [
  // Rule 5: risk tiers, for every trusted provenance.
  ...(["user", "agent", "unknown"] as Provenance[]).flatMap(
    (provenance): Case[] => [
      [
        `risk 0 (${provenance})`,
        send({}, { manifest: manifest(0), provenance }),
        {},
        "ALLOW",
        "risk_tier",
      ],
      [
        `risk 1 (${provenance})`,
        send({}, { manifest: manifest(1), provenance }),
        {},
        "ALLOW",
        "risk_tier",
      ],
      [
        `risk 2 (${provenance})`,
        send({}, { manifest: manifest(2), provenance }),
        {},
        "ASK",
        "risk_tier",
      ],
      [
        `risk 3 (${provenance})`,
        send({}, { manifest: manifest(3), provenance }),
        {},
        "ASK",
        "risk_tier",
      ],
    ],
  ),

  // Rule 4: provenance.
  [
    "untrusted risk 0",
    send({}, { manifest: manifest(0), provenance: "untrusted_content" }),
    {},
    "ALLOW",
    "risk_tier",
  ],
  [
    "untrusted risk 1",
    send({}, { manifest: manifest(1), provenance: "untrusted_content" }),
    {},
    "ALLOW",
    "risk_tier",
  ],
  [
    "untrusted risk 2",
    send({}, { provenance: "untrusted_content" }),
    {},
    "ASK",
    "provenance",
  ],
  [
    "untrusted risk 3",
    send({}, { manifest: manifest(3), provenance: "untrusted_content" }),
    {},
    "DENY",
    "provenance",
  ],

  // Rule 1: kill switch beats everything.
  [
    "kill switch, risk 0",
    send({}, { manifest: manifest(0) }),
    { kill_switch: true },
    "DENY",
    "kill_switch",
  ],
  [
    "kill switch over a delay policy",
    send({ to: "a@company.com" }),
    { kill_switch: true, policies: [delayTeamEmail] },
    "DENY",
    "kill_switch",
  ],
  [
    "kill switch off",
    send({}, { manifest: manifest(0) }),
    { kill_switch: false },
    "ALLOW",
    "risk_tier",
  ],

  // Rule 2: deny policies, including how list values are read.
  [
    "deny: external recipient",
    send({ to: "x@evil.com" }),
    { policies: [noExternalEmail] },
    "DENY",
    "policy:no-external-email",
  ],
  [
    "deny: internal recipient falls through",
    send({ to: "me@company.com" }),
    { policies: [noExternalEmail] },
    "ASK",
    "risk_tier",
  ],
  [
    "deny: case-insensitive",
    send({ to: "Me@Company.COM" }),
    { policies: [noExternalEmail] },
    "ASK",
    "risk_tier",
  ],
  [
    "deny: one external in an array",
    send({ to: ["me@company.com", "x@evil.com"] }),
    { policies: [noExternalEmail] },
    "DENY",
    "policy:no-external-email",
  ],
  [
    "deny: one external in a comma list",
    send({ to: "x@evil.com, me@company.com" }),
    { policies: [noExternalEmail] },
    "DENY",
    "policy:no-external-email",
  ],
  [
    "deny: one external in a semicolon list",
    send({ to: "me@company.com;x@evil.com" }),
    { policies: [noExternalEmail] },
    "DENY",
    "policy:no-external-email",
  ],
  [
    "deny: missing param does not match",
    send({}),
    { policies: [noExternalEmail] },
    "ASK",
    "risk_tier",
  ],
  [
    "deny: other action not matched",
    send(
      { to: "x@evil.com" },
      { manifest: manifest(2, { action: "slack.post" }) },
    ),
    { policies: [noExternalEmail] },
    "ASK",
    "risk_tier",
  ],
  [
    "deny: no conditions blocks every call",
    send({}, { manifest: manifest(0, { action: "fs.read" }) }),
    { policies: [policy({ id: "no-fs", effect: "deny", action: "fs.*" })] },
    "DENY",
    "policy:no-fs",
  ],
  [
    "deny: * glob",
    send({}, { manifest: manifest(0, { action: "anything.at_all" }) }),
    { policies: [policy({ id: "all", effect: "deny", action: "*" })] },
    "DENY",
    "policy:all",
  ],
  [
    "deny: suffix glob",
    send({}, { manifest: manifest(0, { action: "fs.delete" }) }),
    {
      policies: [
        policy({ id: "no-delete", effect: "deny", action: "*.delete" }),
      ],
    },
    "DENY",
    "policy:no-delete",
  ],
  [
    "deny: glob dot is literal",
    send({}, { manifest: manifest(0, { action: "gmailxsend" }) }),
    { policies: [policy({ id: "p", effect: "deny", action: "gmail.send" })] },
    "ALLOW",
    "risk_tier",
  ],
  [
    "deny: all conditions must hold",
    send({ to: "x@evil.com", subject: "hello" }),
    {
      policies: [
        policy({
          id: "both",
          effect: "deny",
          action: "gmail.send",
          when: [
            { param: "to", op: "not_ends_with", value: "@company.com" },
            { param: "subject", op: "contains", value: "invoice" },
          ],
        }),
      ],
    },
    "ASK",
    "risk_tier",
  ],
  [
    "deny: first matching policy wins",
    send({ to: "x@evil.com" }),
    {
      policies: [
        policy({ id: "first", effect: "deny", action: "gmail.*" }),
        noExternalEmail,
      ],
    },
    "DENY",
    "policy:first",
  ],
  [
    "deny beats a limit",
    send({ to: "x@evil.com" }),
    {
      policies: [noExternalEmail],
      limits: [emailsPerHour],
      history: [ran("gmail.send", 1), ran("gmail.send", 2)],
      now: NOW,
    },
    "DENY",
    "policy:no-external-email",
  ],

  // Rule 3: blast-radius limits.
  [
    "count limit reached",
    send({}),
    {
      limits: [emailsPerHour],
      history: [ran("gmail.send", 5), ran("gmail.send", 10)],
      now: NOW,
    },
    "DENY",
    "limit:emails-per-hour",
  ],
  [
    "count limit not reached",
    send({}),
    { limits: [emailsPerHour], history: [ran("gmail.send", 5)], now: NOW },
    "ASK",
    "risk_tier",
  ],
  [
    "count limit ignores older actions",
    send({}),
    {
      limits: [emailsPerHour],
      history: [ran("gmail.send", 61), ran("gmail.send", 90)],
      now: NOW,
    },
    "ASK",
    "risk_tier",
  ],
  [
    "count limit ignores other actions",
    send({}),
    {
      limits: [emailsPerHour],
      history: [ran("slack.post", 1), ran("slack.post", 2)],
      now: NOW,
    },
    "ASK",
    "risk_tier",
  ],
  [
    "sum limit exceeded",
    send({ amount: 30 }, { manifest: manifest(3, { action: "stripe.pay" }) }),
    {
      limits: [spendPerDay],
      history: [ran("stripe.pay", 60, { amount: 80 })],
      now: NOW,
    },
    "DENY",
    "limit:spend",
  ],
  [
    "sum limit within",
    send({ amount: "20" }, { manifest: manifest(3, { action: "stripe.pay" }) }),
    {
      limits: [spendPerDay],
      history: [ran("stripe.pay", 60, { amount: 80 })],
      now: NOW,
    },
    "ASK",
    "risk_tier",
  ],
  [
    "sum limit with missing amount fails closed",
    send({}, { manifest: manifest(3, { action: "stripe.pay" }) }),
    { limits: [spendPerDay], now: NOW },
    "ASK",
    "fail_closed",
  ],
  [
    "sum limit with negative amount fails closed",
    send({ amount: -5 }, { manifest: manifest(3, { action: "stripe.pay" }) }),
    { limits: [spendPerDay], now: NOW },
    "ASK",
    "fail_closed",
  ],
  [
    "sum limit with text amount fails closed",
    send(
      { amount: "lots" },
      { manifest: manifest(3, { action: "stripe.pay" }) },
    ),
    { limits: [spendPerDay], now: NOW },
    "ASK",
    "fail_closed",
  ],
  [
    "items limit exceeded across params",
    send({ to: ["a@x.com", "b@x.com"], cc: "c@x.com, d@x.com" }),
    { limits: [recipients] },
    "DENY",
    "limit:recipients",
  ],
  [
    "items limit within",
    send({ to: ["a@x.com"], cc: "c@x.com, d@x.com" }),
    { limits: [recipients] },
    "ASK",
    "risk_tier",
  ],
  [
    "limit beats provenance",
    send({}, { provenance: "untrusted_content" }),
    {
      limits: [emailsPerHour],
      history: [ran("gmail.send", 1), ran("gmail.send", 2)],
      now: NOW,
    },
    "DENY",
    "limit:emails-per-hour",
  ],

  // Delay policies (agreed rule 4b).
  [
    "delay: all recipients internal",
    send({ to: "a@company.com" }),
    { policies: [delayTeamEmail] },
    "DELAY",
    "policy:delay-team-email",
  ],
  [
    "delay: one external recipient asks",
    send({ to: ["a@company.com", "x@evil.com"] }),
    { policies: [delayTeamEmail] },
    "ASK",
    "risk_tier",
  ],
  [
    "delay: hidden external in a comma list asks",
    send({ to: "x@evil.com, a@company.com" }),
    { policies: [delayTeamEmail] },
    "ASK",
    "risk_tier",
  ],
  [
    "delay: missing param asks",
    send({}),
    { policies: [delayTeamEmail] },
    "ASK",
    "risk_tier",
  ],
  [
    "delay: never for risk 3",
    send({ to: "a@company.com" }, { manifest: manifest(3) }),
    { policies: [delayTeamEmail] },
    "ASK",
    "risk_tier",
  ],
  [
    "delay: makes a risk 0 action wait",
    send({ to: "a@company.com" }, { manifest: manifest(0) }),
    { policies: [delayTeamEmail] },
    "DELAY",
    "policy:delay-team-email",
  ],
  [
    "delay: provenance wins at risk 2",
    send({ to: "a@company.com" }, { provenance: "untrusted_content" }),
    { policies: [delayTeamEmail] },
    "ASK",
    "provenance",
  ],
  [
    "delay: still applies to untrusted risk 1",
    send(
      { to: "a@company.com" },
      { manifest: manifest(1), provenance: "untrusted_content" },
    ),
    { policies: [delayTeamEmail] },
    "DELAY",
    "policy:delay-team-email",
  ],
  [
    "delay: deny policy wins",
    send({ to: "a@company.com" }),
    {
      policies: [
        delayTeamEmail,
        policy({ id: "stop", effect: "deny", action: "gmail.send" }),
      ],
    },
    "DENY",
    "policy:stop",
  ],
];

describe("decide", () => {
  it.each(cases)("%s", (_name, action, context, expected, rule) => {
    const result = decide(action, context);
    expect({ decision: result.decision, rule_id: result.rule_id }).toEqual({
      decision: expected,
      rule_id: rule,
    });
    expect(result.reason.length).toBeGreaterThan(10);
  });

  describe("condition operators", () => {
    const op = (
      param: string,
      o: string,
      value: string | number,
      params: Record<string, unknown>,
    ) =>
      decide(send(params, { manifest: manifest(0) }), {
        policies: [
          policy({
            id: "p",
            effect: "deny",
            action: "*",
            when: [{ param, op: o, value }],
          }),
        ],
      }).decision;

    it.each([
      ["equals", "Hello", { s: "hello" }, "DENY"],
      ["equals", "Hello", { s: "hello there" }, "ALLOW"],
      ["not_equals", "Hello", { s: "bye" }, "DENY"],
      ["contains", "voice", { s: "Invoice #4" }, "DENY"],
      ["not_contains", "voice", { s: "receipt" }, "DENY"],
      ["starts_with", "re:", { s: "RE: hi" }, "DENY"],
      ["not_starts_with", "re:", { s: "RE: hi" }, "ALLOW"],
      ["ends_with", ".pdf", { s: "a.PDF" }, "DENY"],
      ["contains", "1", { s: 123 }, "DENY"],
      ["contains", "x", { s: { nested: "x" } }, "ALLOW"],
    ] as const)("%s %j on %j -> %s", (o, value, params, expected) => {
      expect(op("s", o, value, params)).toBe(expected);
    });

    it.each([
      ["gt", 100, { n: 101 }, "DENY"],
      ["gt", 100, { n: 100 }, "ALLOW"],
      ["gte", 100, { n: 100 }, "DENY"],
      ["lt", 0, { n: -1 }, "DENY"],
      ["lte", 0, { n: 0 }, "DENY"],
      ["gt", 100, { n: "250" }, "DENY"],
      ["gt", 100, { n: "lots" }, "DENY"], // unreadable counts as a match for deny
      ["gt", 100, {}, "ALLOW"],
    ] as const)("%s %d on %j -> %s", (o, value, params, expected) => {
      expect(op("n", o, value, params)).toBe(expected);
    });

    it("does not read inherited properties as params", () => {
      expect(op("constructor", "contains", "Object", {})).toBe("ALLOW");
    });
  });

  it("explains inferred and server-provided risk", () => {
    expect(decide(send({}, { manifest_source: "inferred" })).reason).toContain(
      "inferred from its name",
    );
    expect(decide(send({}, { manifest_source: "embedded" })).reason).toContain(
      "unverified manifest",
    );
  });

  it("uses the manifest undo window in the delay reason", () => {
    const action = send(
      { to: "a@company.com" },
      { manifest: manifest(2, { undo_window_sec: 300 }) },
    );
    expect(decide(action, { policies: [delayTeamEmail] }).reason).toContain(
      "300-second undo window",
    );
  });

  it("uses a policy's own reason", () => {
    expect(
      decide(send({ to: "x@evil.com" }), { policies: [noExternalEmail] })
        .reason,
    ).toBe("Email outside @company.com is not allowed.");
  });

  it("fails closed to ASK, never ALLOW, when evaluation throws", () => {
    const exploding: Record<string, unknown> = new Proxy(
      {},
      {
        getOwnPropertyDescriptor: () => {
          throw new Error("boom");
        },
      },
    );
    const result = decide(send(exploding, { manifest: manifest(0) }), {
      policies: [
        policy({
          id: "p",
          effect: "deny",
          action: "*",
          when: [{ param: "to", op: "equals", value: "x" }],
        }),
      ],
    });
    expect(result).toMatchObject({ decision: "ASK", rule_id: "fail_closed" });
    expect(result.reason).toContain("boom");
  });

  it("still denies on the kill switch when evaluation would throw", () => {
    expect(
      decide(null as unknown as ProposedAction, { kill_switch: true }).decision,
    ).toBe("DENY");
    expect(decide(null as unknown as ProposedAction).decision).toBe("ASK");
  });

  it("never lets untrusted content reach ALLOW or DELAY at risk >= 2, or risk 3 skip a prompt", () => {
    const policies = [
      delayTeamEmail,
      policy({ id: "d2", effect: "delay", action: "*" }),
    ];
    for (const risk of [0, 1, 2, 3] as const) {
      for (const provenance of [
        "user",
        "agent",
        "unknown",
        "untrusted_content",
      ] as const) {
        for (const context of [{}, { policies }]) {
          const { decision } = decide(
            send(
              { to: "a@company.com" },
              { manifest: manifest(risk), provenance },
            ),
            context,
          );
          if (
            risk === 3 ||
            (risk === 2 && provenance === "untrusted_content")
          ) {
            expect(["ASK", "DENY"]).toContain(decision);
          }
        }
      }
    }
  });
});

describe("policy and limit schemas", () => {
  it.each([
    [
      "a number op with a string value",
      {
        id: "p",
        effect: "deny",
        action: "*",
        when: [{ param: "n", op: "gt", value: "5" }],
      },
    ],
    [
      "a string op with a number value",
      {
        id: "p",
        effect: "deny",
        action: "*",
        when: [{ param: "s", op: "contains", value: 5 }],
      },
    ],
    [
      "an unknown op",
      {
        id: "p",
        effect: "deny",
        action: "*",
        when: [{ param: "s", op: "matches", value: "x" }],
      },
    ],
    ["an unknown effect", { id: "p", effect: "allow", action: "*" }],
    ["an uppercase glob", { id: "p", effect: "deny", action: "Gmail.*" }],
    [
      "a regex in the glob",
      { id: "p", effect: "deny", action: "gmail.(send|read)" },
    ],
    ["an unknown field", { id: "p", effect: "deny", action: "*", whne: [] }],
    ["an uppercase id", { id: "NoEmail", effect: "deny", action: "*" }],
  ])("rejects a policy with %s", (_name, value) => {
    expect(PolicySchema.safeParse(value).success).toBe(false);
  });

  it.each([
    ["no window and no items", { id: "l", action: "*", max: 5 }],
    [
      "both sum and items",
      {
        id: "l",
        action: "*",
        max: 5,
        per: "day",
        sum: "amount",
        items: ["to"],
      },
    ],
    ["a zero max", { id: "l", action: "*", max: 0, per: "hour" }],
    ["a fractional count max", { id: "l", action: "*", max: 1.5, per: "hour" }],
    ["an unknown window", { id: "l", action: "*", max: 5, per: "week" }],
  ])("rejects a limit with %s", (_name, value) => {
    expect(LimitSchema.safeParse(value).success).toBe(false);
  });

  it("allows a fractional spend limit", () => {
    expect(
      LimitSchema.safeParse({
        id: "l",
        action: "*",
        max: 9.99,
        per: "day",
        sum: "amount",
      }).success,
    ).toBe(true);
  });
});

describe("decide: amounts and recipients in any format", () => {
  const pay = (amount: unknown, risk: Risk = 3) =>
    send(amount === undefined ? {} : { amount }, {
      manifest: manifest(risk, { action: "stripe.pay" }),
    });
  const bigPayments = policy({
    id: "big-payments",
    effect: "deny",
    action: "stripe.*",
    when: [{ param: "amount", op: "gt", value: 1000 }],
  });
  const smallPayments = policy({
    id: "small-payments",
    effect: "delay",
    action: "stripe.*",
    when: [{ param: "amount", op: "lte", value: 100 }],
  });
  const denyEvil = policy({
    id: "no-evil",
    effect: "deny",
    action: "gmail.send",
    when: [{ param: "to", op: "equals", value: "x@evil.com" }],
  });
  const deny = { policies: [bigPayments] };
  const delay = { policies: [smallPayments] };
  const spend = (history: CountedAction[] = []) => ({
    limits: [spendPerDay],
    history,
    now: NOW,
  });

  const rows: Case[] = [
    // Numeric deny: readable formats are parsed.
    ["deny amount 1500", pay(1500), deny, "DENY", "policy:big-payments"],
    ["deny amount '1,500'", pay("1,500"), deny, "DENY", "policy:big-payments"],
    ["deny amount '$1500'", pay("$1500"), deny, "DENY", "policy:big-payments"],
    [
      "deny amount '1500 USD'",
      pay("1500 USD"),
      deny,
      "DENY",
      "policy:big-payments",
    ],
    [
      "deny amount 'USD 1,500.50'",
      pay("USD 1,500.50"),
      deny,
      "DENY",
      "policy:big-payments",
    ],
    [
      "deny amount '€1,500'",
      pay("€1,500"),
      deny,
      "DENY",
      "policy:big-payments",
    ],
    [
      "deny amount ' 1500 '",
      pay(" 1500 "),
      deny,
      "DENY",
      "policy:big-payments",
    ],
    [
      "deny amount fullwidth digits",
      pay("１５００"),
      deny,
      "DENY",
      "policy:big-payments",
    ],
    ["deny amount '999' passes", pay("999"), deny, "ASK", "risk_tier"],
    ["deny amount '$999.99' passes", pay("$999.99"), deny, "ASK", "risk_tier"],
    [
      "deny amount '1,000' passes (not > 1000)",
      pay("1,000"),
      deny,
      "ASK",
      "risk_tier",
    ],
    // Numeric deny: present but unreadable counts as a match.
    [
      "deny amount '1.5k' unreadable",
      pay("1.5k"),
      deny,
      "DENY",
      "policy:big-payments",
    ],
    [
      "deny amount '1.500,00' unreadable",
      pay("1.500,00"),
      deny,
      "DENY",
      "policy:big-payments",
    ],
    [
      "deny amount '1,50' unreadable",
      pay("1,50"),
      deny,
      "DENY",
      "policy:big-payments",
    ],
    [
      "deny amount 'lots' unreadable",
      pay("lots"),
      deny,
      "DENY",
      "policy:big-payments",
    ],
    [
      "deny amount '1e3' unreadable",
      pay("1e3"),
      deny,
      "DENY",
      "policy:big-payments",
    ],
    [
      "deny amount 'XYZ 5' unknown currency",
      pay("XYZ 5"),
      deny,
      "DENY",
      "policy:big-payments",
    ],
    [
      "deny amount object unreadable",
      pay({ value: 5 }),
      deny,
      "DENY",
      "policy:big-payments",
    ],
    [
      "deny amount true unreadable",
      pay(true),
      deny,
      "DENY",
      "policy:big-payments",
    ],
    [
      "deny amount missing does not match",
      pay(undefined),
      deny,
      "ASK",
      "risk_tier",
    ],
    // Numeric delay: readable formats are parsed, unreadable never qualifies.
    ["delay amount 50", pay(50, 2), delay, "DELAY", "policy:small-payments"],
    [
      "delay amount '$50'",
      pay("$50", 2),
      delay,
      "DELAY",
      "policy:small-payments",
    ],
    [
      "delay amount '1,500' too big",
      pay("1,500", 2),
      delay,
      "ASK",
      "risk_tier",
    ],
    [
      "delay amount '1.5k' unreadable asks",
      pay("1.5k", 2),
      delay,
      "ASK",
      "risk_tier",
    ],
    [
      "delay amount ['50', '1.5k'] asks",
      pay(["50", "1.5k"], 2),
      delay,
      "ASK",
      "risk_tier",
    ],
    // Spend limits read the same formats and fail closed on anything else.
    [
      "sum limit '$1,500' exceeds",
      pay("$1,500"),
      spend(),
      "DENY",
      "limit:spend",
    ],
    [
      "sum limit '20 USD' within",
      pay("20 USD"),
      spend([ran("stripe.pay", 60, { amount: "$80" })]),
      "ASK",
      "risk_tier",
    ],
    [
      "sum limit '1.5k' fails closed",
      pay("1.5k"),
      spend(),
      "ASK",
      "fail_closed",
    ],

    // Text deny on an address: normalised before matching.
    [
      "deny 'X@EVIL.COM'",
      send({ to: "X@EVIL.COM" }),
      { policies: [denyEvil] },
      "DENY",
      "policy:no-evil",
    ],
    [
      "deny ' x@evil.com '",
      send({ to: " x@evil.com " }),
      { policies: [denyEvil] },
      "DENY",
      "policy:no-evil",
    ],
    [
      "deny 'Bob <x@evil.com>'",
      send({ to: "Bob <x@evil.com>" }),
      { policies: [denyEvil] },
      "DENY",
      "policy:no-evil",
    ],
    [
      "deny '\"Bob Smith\" <X@Evil.com>'",
      send({ to: '"Bob Smith" <X@Evil.com>' }),
      { policies: [denyEvil] },
      "DENY",
      "policy:no-evil",
    ],
    [
      "deny '\"x@evil.com\"'",
      send({ to: '"x@evil.com"' }),
      { policies: [denyEvil] },
      "DENY",
      "policy:no-evil",
    ],
    [
      "deny 'mailto:x@evil.com'",
      send({ to: "mailto:x@evil.com" }),
      { policies: [denyEvil] },
      "DENY",
      "policy:no-evil",
    ],
    [
      "deny zero-width 'x@evil\\u200b.com'",
      send({ to: "x@evil\u200b.com" }),
      { policies: [denyEvil] },
      "DENY",
      "policy:no-evil",
    ],
    [
      "deny in a list after a name with a comma",
      send({ to: '"Smith, Bob" <bob@company.com>, Bob <x@evil.com>' }),
      { policies: [denyEvil] },
      "DENY",
      "policy:no-evil",
    ],
    [
      "deny in an array",
      send({ to: ["me@company.com", "Bob <X@evil.com>"] }),
      { policies: [denyEvil] },
      "DENY",
      "policy:no-evil",
    ],
    [
      "deny: other address passes",
      send({ to: "Bob <x@good.com>" }),
      { policies: [denyEvil] },
      "ASK",
      "risk_tier",
    ],
    [
      "not_ends_with: 'Bob <x@evil.com>'",
      send({ to: "Bob <x@evil.com>" }),
      { policies: [noExternalEmail] },
      "DENY",
      "policy:no-external-email",
    ],
    [
      "not_ends_with: 'Me <ME@Company.com>' passes",
      send({ to: "Me <ME@Company.com>" }),
      { policies: [noExternalEmail] },
      "ASK",
      "risk_tier",
    ],
    [
      "not_ends_with: space-separated pair",
      send({ to: "x@evil.com me@company.com" }),
      { policies: [noExternalEmail] },
      "DENY",
      "policy:no-external-email",
    ],

    // Text delay: every recipient must qualify after normalising.
    [
      "delay 'Me <me@company.com>'",
      send({ to: "Me <me@company.com>" }),
      { policies: [delayTeamEmail] },
      "DELAY",
      "policy:delay-team-email",
    ],
    [
      "delay '\"Smith, Bob\" <bob@company.com>' is one recipient",
      send({ to: '"Smith, Bob" <bob@company.com>' }),
      { policies: [delayTeamEmail] },
      "DELAY",
      "policy:delay-team-email",
    ],
    [
      "delay uses the real address, not the display name",
      send({ to: '"x@evil.com" <me@company.com>' }),
      { policies: [delayTeamEmail] },
      "DELAY",
      "policy:delay-team-email",
    ],
    [
      "delay: real address external behind an internal-looking name",
      send({ to: '"me@company.com" <x@evil.com>' }),
      { policies: [delayTeamEmail] },
      "ASK",
      "risk_tier",
    ],
    [
      "delay: unterminated quote hides a separator",
      send({ to: '"x@evil.com, me@company.com' }),
      { policies: [delayTeamEmail] },
      "ASK",
      "risk_tier",
    ],
    [
      "delay: unterminated bracket hides a separator",
      send({ to: "<x@evil.com, me@company.com" }),
      { policies: [delayTeamEmail] },
      "ASK",
      "risk_tier",
    ],
    [
      "delay: newline-separated",
      send({ to: "x@evil.com\nme@company.com" }),
      { policies: [delayTeamEmail] },
      "ASK",
      "risk_tier",
    ],
    [
      "delay: space-separated",
      send({ to: "x@evil.com me@company.com" }),
      { policies: [delayTeamEmail] },
      "ASK",
      "risk_tier",
    ],
    [
      "delay: tab-separated",
      send({ to: "x@evil.com\tme@company.com" }),
      { policies: [delayTeamEmail] },
      "ASK",
      "risk_tier",
    ],
    [
      "delay: lookalike suffix",
      send({ to: "me@company.com.evil.net" }),
      { policies: [delayTeamEmail] },
      "ASK",
      "risk_tier",
    ],
  ];

  it.each(rows)("%s", (_name, action, context, expected, rule) => {
    const result = decide(action, context);
    expect({ decision: result.decision, rule_id: result.rule_id }).toEqual({
      decision: expected,
      rule_id: rule,
    });
  });

  it("says why an unreadable amount was treated as risky", () => {
    expect(decide(pay("1.5k"), deny).reason).toBe(
      `Blocked by your policy "big-payments". Note: couldn't read amount '1.5k', treated as risky.`,
    );
    expect(decide(pay("1.5k", 2), delay).reason).toContain(
      "Note: couldn't read amount '1.5k', treated as risky.",
    );
    expect(decide(pay("1.5k"), spend()).reason).toContain(
      "couldn't read amount '1.5k'",
    );
  });

  it("sweep: no form of an outside address reaches ALLOW or DELAY", () => {
    const forms = [
      "x@evil.com",
      "X@EVIL.COM",
      " x@evil.com ",
      "Bob <x@evil.com>",
      '"Bob, Smith" <x@evil.com>',
      '"me@company.com" <x@evil.com>',
      "mailto:x@evil.com",
      '"x@evil.com"',
      "x@evil\u200b.com",
    ];
    const wrappers = (form: string): unknown[] => [
      form,
      [form],
      `me@company.com, ${form}`,
      `${form}; me@company.com`,
      `me@company.com\n${form}`,
      `${form} me@company.com`,
      ["me@company.com", form],
      `"${form}, me@company.com`,
    ];
    for (const form of forms) {
      for (const to of wrappers(form)) {
        for (const risk of [0, 1, 2] as const) {
          const action = send({ to }, { manifest: manifest(risk) });
          const denied = decide(action, {
            policies: [noExternalEmail, delayTeamEmail],
          });
          expect(denied.decision, JSON.stringify(to)).toBe("DENY");
          const delayed = decide(action, { policies: [delayTeamEmail] });
          expect(delayed.decision, JSON.stringify(to)).not.toBe("DELAY");
        }
      }
    }
  });

  it("sweep: an amount over the limit or unreadable is never allowed past a deny rule", () => {
    const amounts = [
      1500,
      "1500",
      "1,500",
      "$1,500",
      "1500 USD",
      "USD 1500",
      "€2,000.00",
      "1.5k",
      "1.500,00",
      "lots",
      "",
      "  ",
      "$",
      "1e9",
      null,
      {},
      [],
      ["1500"],
      [50, "2k"],
    ];
    for (const amount of amounts) {
      const { decision } = decide(pay(amount), {
        policies: [bigPayments, smallPayments],
      });
      const missing =
        amount === null || (Array.isArray(amount) && amount.length === 0);
      expect(decision, JSON.stringify(amount)).toBe(missing ? "ASK" : "DENY");
    }
  });
});
