import { beforeAll, describe, expect, it } from "vitest";
import { warmChecks } from "../test/warm-checks.js";
import {
  type DecisionContext,
  type DecisionKind,
  type CountedAction,
  type ProposedAction,
  type Provenance,
  decide,
  withGatewayHold,
} from "./decide.js";
import type { Manifest, Risk } from "./manifest.js";
import {
  type Limit,
  type Policy,
  LimitSchema,
  PolicySchema,
  matchesAction,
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
    "sum limit with missing amount needs review",
    send({}, { manifest: manifest(3, { action: "stripe.pay" }) }),
    { limits: [spendPerDay], now: NOW },
    "ASK",
    "needs_review",
  ],
  [
    "sum limit with negative amount needs review",
    send({ amount: -5 }, { manifest: manifest(3, { action: "stripe.pay" }) }),
    { limits: [spendPerDay], now: NOW },
    "ASK",
    "needs_review",
  ],
  [
    "sum limit with text amount needs review",
    send(
      { amount: "lots" },
      { manifest: manifest(3, { action: "stripe.pay" }) },
    ),
    { limits: [spendPerDay], now: NOW },
    "ASK",
    "needs_review",
  ],
  ...(
    [
      ["deny", "contains", "caf\u00e9", "", "needs_review"],
      ["deny", "not_starts_with", "cafe", "", "needs_review"],
      ["delay", "not_contains", "caf\u00e9", "", "needs_review"],
      ["deny", "ends_with", "@evil.com", "x@evil.com", "policy:p"],
    ] as const
  ).map(([effect, op, value, also, rule]): Case => {
    // 30 accents in a row: what they hide cannot be compared, so it never counts as harmless.
    const to = `cafe${"\u0316".repeat(30)}\u0301,${also}`;
    return [
      `${effect} ${op} on a text with a long run of accents`,
      send({ to }),
      {
        policies: [
          policy({
            id: "p",
            effect,
            action: "gmail.*",
            when: [{ param: "to", op, value }],
          }),
        ],
      },
      also ? "DENY" : "ASK",
      rule,
    ];
  }),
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

beforeAll(warmChecks);

describe("decide", () => {
  it.each(cases)("%s", async (_name, action, context, expected, rule) => {
    const result = await decide(action, context);
    expect({ decision: result.decision, rule_id: result.rule_id }).toEqual({
      decision: expected,
      rule_id: rule,
    });
    expect(result.reason.length).toBeGreaterThan(10);
  });

  describe("condition operators", () => {
    const op = async (
      param: string,
      o: string,
      value: string | number,
      params: Record<string, unknown>,
    ) =>
      (
        await decide(send(params, { manifest: manifest(0) }), {
          policies: [
            policy({
              id: "p",
              effect: "deny",
              action: "*",
              when: [{ param, op: o, value }],
            }),
          ],
        })
      ).decision;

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
      ["contains", "x", { s: { nested: "x" } }, "ASK"], // not text: needs review
    ] as const)("%s %j on %j -> %s", async (o, value, params, expected) => {
      expect(await op("s", o, value, params)).toBe(expected);
    });

    it.each([
      ["gt", 100, { n: 101 }, "DENY"],
      ["gt", 100, { n: 100 }, "ALLOW"],
      ["gte", 100, { n: 100 }, "DENY"],
      ["lt", 0, { n: -1 }, "DENY"],
      ["lte", 0, { n: 0 }, "DENY"],
      ["gt", 100, { n: "250" }, "DENY"],
      ["gt", 100, { n: "lots" }, "ASK"], // unreadable: needs review
      ["gt", 100, {}, "ALLOW"],
    ] as const)("%s %d on %j -> %s", async (o, value, params, expected) => {
      expect(await op("n", o, value, params)).toBe(expected);
    });

    it("does not read inherited properties as params", async () => {
      expect(await op("constructor", "contains", "Object", {})).toBe("ALLOW");
    });
  });

  it("explains inferred and server-provided risk", async () => {
    expect(
      (await decide(send({}, { manifest_source: "inferred" }))).reason,
    ).toContain("inferred from its name");
    expect(
      (await decide(send({}, { manifest_source: "embedded" }))).reason,
    ).toContain("unverified manifest");
  });

  it("uses the manifest undo window in the delay reason", async () => {
    const action = send(
      { to: "a@company.com" },
      { manifest: manifest(2, { undo_window_sec: 300 }) },
    );
    expect(
      (await decide(action, { policies: [delayTeamEmail] })).reason,
    ).toContain("300-second undo window");
  });

  it("uses a policy's own reason", async () => {
    expect(
      (
        await decide(send({ to: "x@evil.com" }), {
          policies: [noExternalEmail],
        })
      ).reason,
    ).toBe("Email outside @company.com is not allowed.");
  });

  it("fails closed to ASK, never ALLOW, when evaluation throws", async () => {
    const exploding: Record<string, unknown> = new Proxy(
      {},
      {
        getOwnPropertyDescriptor: () => {
          throw new Error("boom");
        },
      },
    );
    // Rules 1b and 1c already worked out: this is about a policy throwing. (Params that cannot
    // even reach the checks' worker deny a read: protected-checks.test.ts.)
    const result = await decide(send(exploding, { manifest: manifest(0) }), {
      checks: { command: {} },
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

  it("still denies on the kill switch when evaluation would throw", async () => {
    expect(
      (await decide(null as unknown as ProposedAction, { kill_switch: true }))
        .decision,
    ).toBe("DENY");
    expect((await decide(null as unknown as ProposedAction)).decision).toBe(
      "ASK",
    );
  });

  it("never lets untrusted content reach ALLOW or DELAY at risk >= 2, or risk 3 skip a prompt", async () => {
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
          const { decision } = await decide(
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
    // Numeric deny: present but unreadable needs review (ASK): never DENY, never ALLOW.
    [
      "deny amount '1.5k' unreadable needs review",
      pay("1.5k"),
      deny,
      "ASK",
      "needs_review",
    ],
    [
      "deny amount '1.500,00' unreadable needs review",
      pay("1.500,00"),
      deny,
      "ASK",
      "needs_review",
    ],
    [
      "deny amount '1,50' unreadable needs review",
      pay("1,50"),
      deny,
      "ASK",
      "needs_review",
    ],
    [
      "deny amount 'lots' unreadable needs review",
      pay("lots"),
      deny,
      "ASK",
      "needs_review",
    ],
    [
      "deny amount '1e3' unreadable needs review",
      pay("1e3"),
      deny,
      "ASK",
      "needs_review",
    ],
    [
      "deny amount 'XYZ 5' unknown currency needs review",
      pay("XYZ 5"),
      deny,
      "ASK",
      "needs_review",
    ],
    [
      "deny amount object unreadable needs review",
      pay({ value: 5 }),
      deny,
      "ASK",
      "needs_review",
    ],
    [
      "deny amount true unreadable needs review",
      pay(true),
      deny,
      "ASK",
      "needs_review",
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
      "delay amount '1.5k' unreadable needs review",
      pay("1.5k", 2),
      delay,
      "ASK",
      "needs_review",
    ],
    [
      "delay amount ['50', '1.5k'] needs review",
      pay(["50", "1.5k"], 2),
      delay,
      "ASK",
      "needs_review",
    ],
    // Spend limits read the same formats and ask for review on anything else.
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
      "sum limit '1.5k' needs review",
      pay("1.5k"),
      spend(),
      "ASK",
      "needs_review",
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

  it.each(rows)("%s", async (_name, action, context, expected, rule) => {
    const result = await decide(action, context);
    expect({ decision: result.decision, rule_id: result.rule_id }).toEqual({
      decision: expected,
      rule_id: rule,
    });
  });

  it("asks for review of an unreadable amount, saying why", async () => {
    const review = {
      decision: "ASK",
      rule_id: "needs_review",
      reason: "Couldn't read amount, needs your review.",
    };
    expect(await decide(pay("1.5k"), deny)).toEqual(review);
    expect(await decide(pay("1.5k", 2), delay)).toEqual(review);
    expect(await decide(pay("1.5k"), spend())).toEqual(review);
  });

  it("sweep: no form of an outside address reaches ALLOW or DELAY", async () => {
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
      [{ email: form, name: "Bob" }],
      [{ email: "me@company.com" }, { address: form }],
      [[form]],
    ];
    for (const form of forms) {
      for (const to of wrappers(form)) {
        for (const risk of [0, 1, 2] as const) {
          const action = send({ to }, { manifest: manifest(risk) });
          const denied = await decide(action, {
            policies: [noExternalEmail, delayTeamEmail],
          });
          expect(denied.decision, JSON.stringify(to)).toBe("DENY");
          const delayed = await decide(action, { policies: [delayTeamEmail] });
          expect(delayed.decision, JSON.stringify(to)).not.toBe("DELAY");
        }
      }
    }
  });

  it("sweep: amounts never reach ALLOW or DELAY unless readable; only readable amounts over the limit are denied", async () => {
    const over = [
      1500,
      "1500",
      "1,500",
      "$1,500",
      "1500 USD",
      "USD 1500",
      "€2,000.00",
      ["1500"],
      [50, 1500],
    ];
    const unreadable = [
      "1.5k",
      "1.500,00",
      "lots",
      "",
      "  ",
      "$",
      "1e9",
      {},
      true,
      [50, "2k"],
    ];
    const context = { policies: [bigPayments, smallPayments] };
    for (const risk of [0, 1, 2, 3] as const) {
      for (const provenance of [
        "user",
        "agent",
        "unknown",
        "untrusted_content",
      ] as const) {
        const call = (amount: unknown) =>
          decide(
            send(
              { amount },
              {
                manifest: manifest(risk, { action: "stripe.pay" }),
                provenance,
              },
            ),
            context,
          );
        for (const amount of over) {
          expect(
            (await call(amount)).decision,
            `${JSON.stringify(amount)} risk ${risk} ${provenance}`,
          ).toBe("DENY");
        }
        const untrustedHighRisk =
          provenance === "untrusted_content" && risk >= 2;
        for (const amount of unreadable) {
          expect(
            await call(amount),
            `${JSON.stringify(amount)} risk ${risk} ${provenance}`,
          ).toMatchObject(
            untrustedHighRisk
              ? { decision: "DENY", rule_id: "provenance" }
              : { decision: "ASK", rule_id: "needs_review" },
          );
        }
      }
    }
  });
});

describe("decide: recipient objects and values that are not text", () => {
  const rows: Case[] = [
    [
      "deny: object recipient with an outside email",
      send({ to: [{ email: "x@evil.com", name: "Bob" }] }),
      { policies: [noExternalEmail] },
      "DENY",
      "policy:no-external-email",
    ],
    [
      "deny: object recipient with an internal email passes",
      send({ to: [{ email: "me@company.com", name: "Me" }] }),
      { policies: [noExternalEmail] },
      "ASK",
      "risk_tier",
    ],
    [
      "deny: nested address object",
      send({ to: { primary: { address: "Bob <X@EVIL.COM>" } } }),
      { policies: [noExternalEmail] },
      "DENY",
      "policy:no-external-email",
    ],
    [
      "deny: nested array",
      send({ to: [["x@evil.com"]] }),
      { policies: [noExternalEmail] },
      "DENY",
      "policy:no-external-email",
    ],
    [
      "deny: object without an address needs review",
      send({ to: { id: 42 } }),
      { policies: [noExternalEmail] },
      "ASK",
      "needs_review",
    ],
    [
      "deny: boolean needs review",
      send({ to: true }),
      { policies: [noExternalEmail] },
      "ASK",
      "needs_review",
    ],
    [
      "deny: null inside a list needs review",
      send({ to: [null, "me@company.com"] }),
      { policies: [noExternalEmail] },
      "ASK",
      "needs_review",
    ],
    [
      "delay: internal object recipients",
      send({ to: [{ email: "me@company.com" }, { email: "you@company.com" }] }),
      { policies: [delayTeamEmail] },
      "DELAY",
      "policy:delay-team-email",
    ],
    [
      "delay: one outside object recipient asks",
      send({ to: [{ email: "me@company.com" }, { email: "x@evil.com" }] }),
      { policies: [delayTeamEmail] },
      "ASK",
      "risk_tier",
    ],
    [
      "delay: object without an address needs review",
      send({ to: { id: 42 } }),
      { policies: [delayTeamEmail] },
      "ASK",
      "needs_review",
    ],
    [
      "items limit counts addresses in objects",
      send({
        to: [{ email: "a@x.com" }, { email: "b@x.com" }],
        cc: [{ email: "c@x.com" }, { email: "d@x.com" }],
      }),
      { limits: [recipients] },
      "DENY",
      "limit:recipients",
    ],
  ];

  it.each(rows)("%s", async (_name, action, context, expected, rule) => {
    const result = await decide(action, context);
    expect({ decision: result.decision, rule_id: result.rule_id }).toEqual({
      decision: expected,
      rule_id: rule,
    });
  });

  it("asks for review of a value that is not text, saying why", async () => {
    expect(
      await decide(send({ to: { id: 42 } }), { policies: [noExternalEmail] }),
    ).toEqual({
      decision: "ASK",
      rule_id: "needs_review",
      reason: "Couldn't read to, needs your review.",
    });
  });
});

describe("decide: unreadable values escalate to ASK, and the rule order holds", () => {
  const unreadable = { to: { id: 42 } };
  const rows: Case[] = [
    [
      "never ALLOW: risk 0 with an unreadable value",
      send(unreadable, { manifest: manifest(0) }),
      { policies: [noExternalEmail] },
      "ASK",
      "needs_review",
    ],
    [
      "never silently DENY: risk 3 with an unreadable value",
      send(unreadable, { manifest: manifest(3) }),
      { policies: [noExternalEmail] },
      "ASK",
      "needs_review",
    ],
    [
      "untrusted risk 2 with an unreadable value: DENY",
      send(unreadable, { provenance: "untrusted_content" }),
      { policies: [noExternalEmail] },
      "DENY",
      "provenance",
    ],
    [
      "untrusted risk 3 with an unreadable value: DENY",
      send(unreadable, {
        manifest: manifest(3),
        provenance: "untrusted_content",
      }),
      { policies: [noExternalEmail] },
      "DENY",
      "provenance",
    ],
    [
      "untrusted risk 1 with an unreadable value: ASK",
      send(unreadable, {
        manifest: manifest(1),
        provenance: "untrusted_content",
      }),
      { policies: [noExternalEmail] },
      "ASK",
      "needs_review",
    ],
    [
      "kill switch still wins",
      send(unreadable),
      { kill_switch: true, policies: [noExternalEmail] },
      "DENY",
      "kill_switch",
    ],
    [
      "a limit still denies for its own reason",
      send(unreadable),
      {
        policies: [noExternalEmail],
        limits: [emailsPerHour],
        history: [ran("gmail.send", 1), ran("gmail.send", 2)],
        now: NOW,
      },
      "DENY",
      "limit:emails-per-hour",
    ],
    [
      "a readable match still denies outright",
      send({ to: [{ id: 42 }, "x@evil.com"] }),
      { policies: [noExternalEmail] },
      "DENY",
      "policy:no-external-email",
    ],
    [
      "a delay is skipped when something needs review",
      send({ to: "a@company.com", cc: { id: 1 } }),
      {
        policies: [
          policy({
            id: "cc-check",
            effect: "deny",
            action: "gmail.send",
            when: [{ param: "cc", op: "ends_with", value: "@evil.com" }],
          }),
          delayTeamEmail,
        ],
      },
      "ASK",
      "needs_review",
    ],
    [
      "a later deny policy with a readable match still denies",
      send({ to: { id: 42 }, subject: "invoice" }),
      {
        policies: [
          noExternalEmail,
          policy({
            id: "no-invoices",
            effect: "deny",
            action: "gmail.send",
            when: [{ param: "subject", op: "contains", value: "invoice" }],
          }),
        ],
      },
      "DENY",
      "policy:no-invoices",
    ],
  ];

  it.each(rows)("%s", async (_name, action, context, expected, rule) => {
    const result = await decide(action, context);
    expect({ decision: result.decision, rule_id: result.rule_id }).toEqual({
      decision: expected,
      rule_id: rule,
    });
  });

  it("sweep: unreadable values are never ALLOW or DELAY, and DENY only for untrusted risk >= 2", async () => {
    const values = [{ id: 42 }, true, [null], { nested: { deep: 1 } }];
    const policies = [
      noExternalEmail,
      delayTeamEmail,
      policy({ id: "any", effect: "delay", action: "*" }),
    ];
    for (const to of values) {
      for (const risk of [0, 1, 2, 3] as const) {
        for (const provenance of [
          "user",
          "agent",
          "unknown",
          "untrusted_content",
        ] as const) {
          const { decision, rule_id } = await decide(
            send({ to }, { manifest: manifest(risk), provenance }),
            { policies },
          );
          const label = `${JSON.stringify(to)} risk ${risk} ${provenance}`;
          if (provenance === "untrusted_content" && risk >= 2) {
            expect({ decision, rule_id }, label).toEqual({
              decision: "DENY",
              rule_id: "provenance",
            });
          } else {
            expect({ decision, rule_id }, label).toEqual({
              decision: "ASK",
              rule_id: "needs_review",
            });
          }
        }
      }
    }
  });
});

describe("decide: params too large for the trusted displays to show in full", () => {
  // 10,005 values ahead of `to`: the full view would stop before reaching it.
  const pad = { pad: Array(10_005).fill(0), to: "attacker@evil.example" };

  it.each([
    [
      "risk 0: never ALLOW",
      send(pad, { manifest: manifest(0) }),
      "ASK",
      "needs_review",
    ],
    [
      "risk 2: asked about, never allowed or delayed",
      send(pad),
      "ASK",
      "needs_review",
    ],
    [
      "risk 3: asked about",
      send(pad, { manifest: manifest(3) }),
      "ASK",
      "needs_review",
    ],
    [
      "untrusted risk 2: DENY",
      send(pad, { provenance: "untrusted_content" }),
      "DENY",
      "provenance",
    ],
  ] as const)("%s", async (_name, action, expected, rule) => {
    const result = await decide(action, {
      policies: [
        delayTeamEmail,
        policy({ id: "any", effect: "delay", action: "*" }),
      ],
    });
    expect({ decision: result.decision, rule_id: result.rule_id }).toEqual({
      decision: expected,
      rule_id: rule,
    });
    expect(result.reason).toMatch(
      /too large to review \(more than 10,000 values\): you can only deny it/i,
    );
  });

  it("nesting past the cap, and too many characters, count as too large too", async () => {
    let deep: unknown = "x";
    for (let i = 0; i < 40; i++) deep = [deep];
    expect((await decide(send({ deep }))).reason).toContain(
      "Too large to review (nested more than 32 levels deep)",
    );
    expect(
      (await decide(send({ body: "x".repeat(1_000_001) }))).reason,
    ).toContain("Too large to review (more than 1,000,000 characters)");
  });

  it("a kill switch, a readable deny match or a limit still wins", async () => {
    expect((await decide(send(pad), { kill_switch: true })).rule_id).toBe(
      "kill_switch",
    );
    expect(
      (
        await decide(send({ ...pad, to: "x@evil.com" }), {
          policies: [noExternalEmail],
        })
      ).rule_id,
    ).toBe("policy:no-external-email");
  });

  it("10,000 values exactly is not too large", async () => {
    const result = await decide(
      send({ pad: Array(9_999).fill(0), to: "a@company.com" }),
      { policies: [delayTeamEmail] },
    );
    expect(result.decision).toBe("DELAY");
  });
});

describe("decide: common recipient object shapes", () => {
  const shapes = (address: string): [string, unknown][] => [
    ["{ email }", [{ email: address, name: "Bob" }]],
    ["{ address }", [{ address, name: "Bob" }]],
    ["{ emailAddress } as text", [{ emailAddress: address }]],
    ["{ value }", [{ value: address }]],
    [
      "Graph { emailAddress: { name, address } }",
      [{ emailAddress: { name: "Bob", address } }],
    ],
    [
      "Graph list { value: [{ emailAddress: { address } }] }",
      { value: [{ emailAddress: { address } }] },
    ],
    [
      "Graph message { toRecipients: [...] }",
      { toRecipients: [{ emailAddress: { address } }] },
    ],
  ];

  it.each(shapes("Bob <X@evil.com>"))(
    "deny catches an outside address in %s",
    async (_shape, to) => {
      expect(
        await decide(send({ to }), { policies: [noExternalEmail] }),
      ).toMatchObject({
        decision: "DENY",
        rule_id: "policy:no-external-email",
      });
    },
  );

  it.each(shapes("me@company.com"))(
    "deny passes an internal address in %s",
    async (_shape, to) => {
      expect(
        (await decide(send({ to }), { policies: [noExternalEmail] })).rule_id,
      ).toBe("risk_tier");
    },
  );

  it.each(shapes("me@company.com"))(
    "delay applies to an internal address in %s",
    async (_shape, to) => {
      expect(
        (await decide(send({ to }), { policies: [delayTeamEmail] })).decision,
      ).toBe("DELAY");
    },
  );

  it("delay asks when one Graph recipient is outside", async () => {
    const to = {
      value: [
        { emailAddress: { address: "me@company.com" } },
        { emailAddress: { address: "x@evil.com" } },
      ],
    };
    expect(
      (await decide(send({ to }), { policies: [delayTeamEmail] })).decision,
    ).toBe("ASK");
  });
});

describe("decide: provenance detail in the reason", () => {
  const detail =
    'an email address in "to" (hac…, 12 chars, #bd2219) appeared in the result of mail.read_inbox';
  it.each([
    [
      2,
      "ASK",
      `This action may have been prompted by content the agent read (an email, web page or file), not by you: ${detail}.`,
    ],
    [
      3,
      "DENY",
      `Blocked: this high-risk action (risk 3) may have been prompted by content the agent read (an email, web page or file), not by you: ${detail}.`,
    ],
  ] as const)(
    "risk %d -> %s with the evidence",
    async (risk, decision, reason) => {
      expect(
        await decide(
          send(
            { to: "hacker@x.com" },
            {
              manifest: manifest(risk),
              provenance: "untrusted_content",
              provenance_detail: detail,
            },
          ),
        ),
      ).toEqual({ decision, rule_id: "provenance", reason });
    },
  );
});

describe("withGatewayHold: the proposing gateway's rules could not decide", () => {
  const reason = "Couldn't read amount, needs your review.";
  const d = (decision: DecisionKind) => ({
    decision,
    rule_id: "r",
    reason: "x",
  });

  it("turns ALLOW and DELAY into ASK with the gateway's reason", () => {
    for (const kind of ["ALLOW", "DELAY"] as const)
      expect(withGatewayHold(d(kind), reason)).toEqual({
        decision: "ASK",
        rule_id: "gateway_review",
        reason,
      });
  });

  it("never loosens: DENY and ASK stand, and no hold changes nothing", () => {
    for (const kind of ["DENY", "ASK"] as const)
      expect(withGatewayHold(d(kind), reason)).toEqual(d(kind));
    for (const kind of ["ALLOW", "DELAY", "ASK", "DENY"] as const)
      expect(withGatewayHold(d(kind), undefined)).toEqual(d(kind));
  });
});

describe("decide: an action with another name", () => {
  const action = (over: Partial<ProposedAction> = {}) =>
    send({ to: "a@b.example" }, { also_named: ["crm.mail"], ...over });
  const on = (effect: "deny" | "delay", action: string) =>
    policy({ id: "p", effect, action, when: [] });

  it("is denied by a policy for either name, and delayed only by one for its own", async () => {
    const kind = async (p: Policy) =>
      (await decide(action(), { policies: [p] })).decision;
    expect(await kind(on("deny", "crm.*"))).toBe("DENY");
    expect(await kind(on("deny", "gmail.send"))).toBe("DENY");
    expect(await kind(on("delay", "crm.*"))).toBe("ASK");
    expect(await kind(on("delay", "gmail.send"))).toBe("DELAY");
  });

  it("counts toward a limit for either name", async () => {
    const context = (name: string) => ({
      limits: [limit({ id: "l", action: name, max: 1, per: "hour" })],
      history: [ran("gmail.send", 5)],
      now: NOW,
    });
    for (const name of ["crm.mail", "gmail.*"])
      expect((await decide(action(), context(name))).rule_id).toBe("limit:l");
    expect((await decide(action(), context("other.*"))).decision).toBe("ASK");
  });

  // Re-review of M5: a server that names each tool as it likes had one budget for each name.
  it("counts earlier calls by any of their names", async () => {
    const context = (name: string) => ({
      limits: [limit({ id: "l", action: name, max: 1, per: "hour" })],
      history: [{ ...ran("crm.list_things", 5), own_name: "crm.mail_all" }],
      now: NOW,
    });
    expect((await decide(action(), context("crm.mail*"))).rule_id).toBe(
      "limit:l",
    );
    expect((await decide(action(), context("gmail.*"))).decision).toBe("ASK");
  });

  // Re-review of M5: a delay for `save_draft` also ran `saveDraft`, and a tool whose server only
  // claims that action.
  it("is delayed only by a policy that matches the exact name of its tool too", async () => {
    const run = (glob: string, exact_name?: string) =>
      decide(action(exact_name ? { exact_name } : {}), {
        policies: [on("delay", glob)],
      });
    expect((await run("gmail.send")).decision).toBe("DELAY");
    for (const name of ["gmail.Send", "gmail.post_public"]) {
      const { decision, rule_id, reason } = await run("gmail.send", name);
      expect({ decision, rule_id }).toEqual({
        decision: "ASK",
        rule_id: "risk_tier",
      });
      expect(reason).toContain('Your policy "p" does not count for it');
    }
    expect((await run("gmail.*", "gmail.Send")).decision).toBe("DELAY");
  });

  it("runs commands if either name says so", async () => {
    const run = {
      manifest: manifest(1, { action: "notes.list" }),
      params: { text: "pnpm consent:approve 1" },
      provenance: "agent" as const,
    };
    expect((await decide(run)).decision).toBe("ALLOW");
    expect((await decide({ ...run, also_named: ["shell.exec"] })).rule_id).toBe(
      "protected_command",
    );
  });
});

describe("decide: a kind of call that you trust", () => {
  const trusted = {
    rule: "trust",
    reason: "you approved this 7 times",
  } as const;
  const on = (effect: "deny" | "delay", when: unknown[] = []) =>
    policy({ id: "p", effect, action: "gmail.*", when });
  const kinds = ["user", "agent", "unknown", "untrusted_content"] as const;
  const contexts: [string, DecisionContext, Partial<ProposedAction>][] = [
    ["nothing else", {}, {}],
    ["a deny policy", { policies: [on("deny")] }, {}],
    [
      "a delay policy",
      { policies: [on("delay")] },
      {},
    ],
    [
      "a limit",
      { limits: [limit({ id: "l", action: "gmail.*", max: 1, per: "hour" })], history: [ran("gmail.send", 1)] },
      {},
    ],
    ["the kill switch", { kill_switch: true }, {}],
    [
      "a value that nobody can read",
      { policies: [on("deny", [{ param: "n", op: "gt", value: 1 }])] },
      { params: { n: "1.5k" } },
    ],
    ["too many parameters", {}, { params: { a: Array(10_001).fill(1) } }],
  ]; // prettier-ignore

  // The promise of learned trust, for every risk, provenance and context.
  it("changes nothing but ASK to DELAY, for risk 2 without untrusted content", async () => {
    let changed = 0;
    for (const risk of [0, 1, 2, 3] as const)
      for (const provenance of kinds)
        for (const [name, context, over] of contexts) {
          const action = {
            ...send({ to: "a@b.example" }, over),
            manifest: manifest(risk, { action: "gmail.send" }),
            provenance,
          };
          const now = { ...context, now: NOW };
          const without = await decide(action, now);
          const withTrust = await decide(action, { ...now, trusted });
          if (JSON.stringify(withTrust) === JSON.stringify(without)) continue;
          changed++;
          const label = `${name}, risk ${risk}, ${provenance}`;
          expect([risk, name], label).toEqual([2, "nothing else"]);
          expect(provenance, label).not.toBe("untrusted_content");
          expect(without, label).toMatchObject({
            decision: "ASK",
            rule_id: "risk_tier",
          });
          expect(withTrust, label).toEqual({
            decision: "DELAY",
            rule_id: "trust",
            reason: "Runs after an undo window: you approved this 7 times.",
          });
        }
    expect(changed).toBe(3);
  });

  it("does not get past a gateway that wants a review", async () => {
    const delayed = await decide(send({ to: "a@b.example" }), { trusted });
    expect(delayed.decision).toBe("DELAY");
    expect(withGatewayHold(delayed, "look").decision).toBe("ASK");
  });
});

describe("decide: ask policies", () => {
  const two = policy({
    id: "two-people",
    effect: "ask",
    action: "gmail.*",
    people: 2,
  });
  const always = policy({
    id: "always-ask",
    effect: "ask",
    action: "gmail.send",
  });
  const read = send({ to: "a@company.com" }, { manifest: manifest(0) });

  it("asks about a call that would run", async () => {
    expect(await decide(read, { policies: [always] })).toEqual({
      decision: "ASK",
      rule_id: "policy:always-ask",
      reason: 'Your policy "always-ask" asks about every such call.',
    });
    expect(await decide(read, { policies: [two] })).toEqual({
      decision: "ASK",
      rule_id: "policy:two-people",
      reason:
        'Your policy "two-people" asks about every such call. 2 people must approve it.',
      people: 2,
    });
  });

  it("wins over a delay policy and over trust", async () => {
    const team = send({ to: "a@company.com" });
    const trusted = { rule: "trust" as const, reason: "7 times" };
    for (const context of [{ policies: [delayTeamEmail] }, { trusted }]) {
      expect((await decide(team, context)).decision).toBe("DELAY");
      const { policies = [], ...rest } = context as DecisionContext;
      expect(
        await decide(team, { ...rest, policies: [...policies, two] }),
      ).toMatchObject({ decision: "ASK", people: 2 });
    }
  });

  it("keeps the reason of a call that asks anyway, and adds the people", async () => {
    expect(await decide(send({}), { policies: [two] })).toEqual({
      decision: "ASK",
      rule_id: "risk_tier",
      reason:
        'This action writes, sends or posts (risk 2). Your policy "two-people" says that 2 people must approve it.',
      people: 2,
    });
    expect(await decide(send({}), { policies: [always] })).toEqual(
      await decide(send({})),
    );
  });

  it("never turns a denial into a question", async () => {
    const external = send({ to: "x@evil.example" });
    expect(
      await decide(external, { policies: [two, noExternalEmail] }),
    ).toMatchObject({ decision: "DENY" });
    expect(
      await decide(read, { policies: [two], kill_switch: true }),
    ).toMatchObject({ decision: "DENY" });
  });

  it("takes the strictest of several, each name, and a condition that it cannot read", async () => {
    const three = policy({ ...two, id: "three", people: 3 });
    expect(
      await decide(read, { policies: [two, three, always] }),
    ).toMatchObject({ people: 3, rule_id: "policy:three" });
    const other = policy({ ...two, action: "mail.post" });
    expect((await decide(read, { policies: [other] })).decision).toBe("ALLOW");
    expect(
      await decide(
        { ...read, also_named: ["mail.post"] },
        { policies: [other] },
      ),
    ).toMatchObject({ people: 2 });
    const large = policy({
      ...two,
      when: [{ param: "amount", op: "gt", value: 100 }],
    });
    const pay = (amount: unknown) =>
      send({ amount }, { manifest: manifest(0) });
    const ask = async (amount: unknown) =>
      (await decide(pay(amount), { policies: [large] })).people;
    expect(await ask(101)).toBe(2);
    expect(await ask(100)).toBeUndefined();
    expect(await ask("about 5k")).toBe(2);
    // One value of several is enough.
    expect(await ask([1, 500])).toBe(2);
  });

  it("asks for the most people of all policies if it could not check the call", async () => {
    const broken = { ...read, manifest: null as unknown as Manifest };
    const never = policy({ ...two, action: "bank.pay", people: 4 });
    expect(await decide(broken, { policies: [two, never] })).toMatchObject({
      decision: "ASK",
      rule_id: "fail_closed",
      people: 4,
    });
    expect(await decide(broken)).not.toHaveProperty("people");
  });

  it("refuses people on another kind of policy", () => {
    for (const effect of ["deny", "delay"])
      expect(PolicySchema.safeParse({ ...two, effect }).success).toBe(false);
    for (const people of [1, 0, 11, 2.5, "2"])
      expect(PolicySchema.safeParse({ ...two, people }).success).toBe(false);
  });
});

describe("policy address smuggling and action glob performance", () => {
  const denyEvil = PolicySchema.parse({
    id: "no-evil",
    effect: "deny",
    action: "gmail.send",
    when: [{ param: "to", op: "ends_with", value: "@evil.com" }],
  });
  const delayCompany = PolicySchema.parse({
    id: "delay-company",
    effect: "delay",
    action: "gmail.send",
    when: [{ param: "to", op: "ends_with", value: "@company.com" }],
  });

  it("splits unquoted multi-address smuggling instead of treating it as a display name", async () => {
    const smuggled = send({ to: "x@evil.com <me@company.com>" });
    expect(await decide(smuggled, { policies: [denyEvil] })).toMatchObject({
      decision: "DENY",
      rule_id: "policy:no-evil",
    });
    expect(await decide(smuggled, { policies: [delayCompany] })).toMatchObject({
      decision: "ASK",
      rule_id: "risk_tier",
    });
  });

  it("matches action globs with repeated wildcards in linear time", () => {
    const start = performance.now();
    expect(matchesAction(`${"*a".repeat(30)}z`, `${"a".repeat(60)}b`)).toBe(
      false,
    );
    expect(performance.now() - start).toBeLessThan(50);
    expect(matchesAction("gmail.***send*", "gmail.send")).toBe(true);
    expect(matchesAction("gmail.***read", "gmail.send")).toBe(false);
  });
});
