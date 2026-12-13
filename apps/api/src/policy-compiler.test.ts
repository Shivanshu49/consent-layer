import {
  type Policy,
  type Condition,
  evaluatePolicy,
  PolicySchema,
} from "@consent-layer/core";
import { expect, it, vi } from "vitest";
import { PolicyCompiler } from "./policy-compiler.js";
import { CompileResponse } from "./policy-draft.js";

type Example = [
  sentence: string,
  expected: Policy,
  match: Record<string, unknown>,
  miss: Record<string, unknown>,
  description: string,
];
const rule = (
  effect: Policy["effect"],
  action: string,
  ...when: Condition[]
): Policy => ({ id: "example", effect, action, when });

// The model is offline. Each expected translation is also a fixture for the real matcher.
// Test both sides of the rule, including mixed recipient lists and numeric boundaries.
const examples: Example[] = [
  [
    "Never send email outside @mycompany.com",
    rule("deny", "gmail.send", {
      param: "to",
      op: "not_ends_with",
      value: "@mycompany.com",
    }),
    { to: ["a@mycompany.com", "b@other.test"] },
    { to: "a@mycompany.com" },
    'any value of "to" does not end with "@mycompany.com"',
  ],
  [
    "Delay mail to @team.test",
    rule("delay", "gmail.send", {
      param: "to",
      op: "ends_with",
      value: "@team.test",
    }),
    { to: "a@TEAM.test" },
    { to: "a@team.test,b@other.test" },
    'every value of "to" ends with "@team.test"',
  ],
  [
    "Block Slack posts in general",
    rule("deny", "slack.post_message", {
      param: "channel",
      op: "equals",
      value: "general",
    }),
    { channel: "General" },
    { channel: "general-help" },
    '"channel" equals "general"',
  ],
  [
    "Delay Slack posts outside alerts",
    rule("delay", "slack.post_message", {
      param: "channel",
      op: "not_equals",
      value: "alerts",
    }),
    { channel: "news" },
    { channel: "alerts" },
    '"channel" does not equal "alerts"',
  ],
  [
    "Block emails with invoice in the subject",
    rule("deny", "gmail.send", {
      param: "subject",
      op: "contains",
      value: "invoice",
    }),
    { subject: "Your invoice" },
    { subject: "Receipt" },
    '"subject" contains "invoice"',
  ],
  [
    "Delay emails if the subject excludes urgent",
    rule("delay", "gmail.send", {
      param: "subject",
      op: "not_contains",
      value: "urgent",
    }),
    { subject: "Update" },
    { subject: "Urgent request" },
    '"subject" does not contain "urgent"',
  ],
  [
    "Block fs.write for paths under /private/",
    rule("deny", "fs.write", {
      param: "path",
      op: "starts_with",
      value: "/private/",
    }),
    { path: "/private/a" },
    { path: "/public/a" },
    '"path" starts with "/private/"',
  ],
  [
    "Block GitHub PRs outside the dev- branch prefix",
    rule("deny", "github.create_pr", {
      param: "branch",
      op: "not_starts_with",
      value: "dev-",
    }),
    { branch: "main" },
    { branch: "dev-app" },
    '"branch" does not start with "dev-"',
  ],
  [
    "Block stripe.create_payment with amount above 500",
    rule("deny", "stripe.create_payment", {
      param: "amount",
      op: "gt",
      value: 500,
    }),
    { amount: 501 },
    { amount: 500 },
    '"amount" is greater than 500',
  ],
  [
    "Block orders.create at 10 units or more",
    rule("deny", "orders.create", { param: "units", op: "gte", value: 10 }),
    { units: 10 },
    { units: 9 },
    '"units" is at least 10',
  ],
  [
    "Delay issues.create for priority below 3",
    rule("delay", "issues.create", { param: "priority", op: "lt", value: 3 }),
    { priority: 2 },
    { priority: 3 },
    '"priority" is less than 3',
  ],
  [
    "Delay orders.create for at most 4 units",
    rule("delay", "orders.create", { param: "units", op: "lte", value: 4 }),
    { units: 4 },
    { units: 5 },
    '"units" is at most 4',
  ],
  [
    "Block GitHub merges to main on the app repo",
    rule(
      "deny",
      "github.merge_pr",
      { param: "base", op: "equals", value: "main" },
      { param: "repo", op: "equals", value: "app" },
    ),
    { base: "main", repo: "app" },
    { base: "main", repo: "other" },
    '"main" and any value of "repo" equals "app"',
  ],
  [
    "Delay emails to @team.test with subjects starting with weekly",
    rule(
      "delay",
      "gmail.send",
      { param: "to", op: "ends_with", value: "@team.test" },
      { param: "subject", op: "starts_with", value: "weekly" },
    ),
    { to: "a@team.test", subject: "Weekly 1" },
    { to: "a@team.test" },
    '"@team.test" and every value of "subject" starts with "weekly"',
  ],
  [
    "Block every fs action with a .pem path",
    rule("deny", "fs.*", { param: "path", op: "ends_with", value: ".pem" }),
    { path: "file.pem" },
    { path: "file.txt" },
    'actions that match "fs.*"',
  ],
  [
    "Block Drive shares with public access",
    rule("deny", "drive.share", {
      param: "access",
      op: "equals",
      value: "public",
    }),
    { access: "public" },
    { access: "team" },
    '"access" equals "public"',
  ],
  [
    "Delay Slack posts to channels starting with team-",
    rule("delay", "slack.post_message", {
      param: "channel",
      op: "starts_with",
      value: "team-",
    }),
    { channel: "team-a" },
    { channel: "news" },
    'every value of "channel" starts with "team-"',
  ],
  [
    "Block mail to bob@example.com",
    rule("deny", "gmail.send", {
      param: "to",
      op: "equals",
      value: "bob@example.com",
    }),
    { to: "Bob <Bob@example.com>" },
    { cc: "bob@example.com" },
    '"to" equals "bob@example.com"',
  ],
  [
    "Block uploads above 1000 bytes",
    rule("deny", "files.upload", { param: "bytes", op: "gt", value: 1000 }),
    { bytes: "1,001" },
    { bytes: 1000 },
    '"bytes" is greater than 1000',
  ],
  [
    "Delay posts that contain release in the title",
    rule("delay", "blog.post", {
      param: "title",
      op: "contains",
      value: "release",
    }),
    { title: "A release" },
    { title: "Weekly" },
    '"title" contains "release"',
  ],
];

it.each(examples)(
  "%s",
  async (sentence, expected, match, miss, description) => {
    const compiler = new PolicyCompiler({
      generate: (input) =>
        Promise.resolve(input === sentence ? expected : null),
    });
    const result = CompileResponse.parse(await compiler.compile({ sentence }));
    expect(PolicySchema.parse(result.policy)).toEqual(expected);
    expect(result.read_back).toContain(description);
    expect(
      result.read_back.startsWith(
        expected.effect === "deny" ? "Block " : "Delay ",
      ),
    ).toBe(true);
    const action = expected.action.replace("*", "write");
    expect(evaluatePolicy(result.policy, action, match).result).toBe("yes");
    expect(evaluatePolicy(result.policy, action, miss).result).toBe("no");
  },
);

it.each([
  'Block "https://dummy:example@example.test"',
  `Never send ${"A".repeat(43)}=.`,
])(
  "rejects a credential inside punctuation before calling the provider %#",
  async (sentence) => {
    const generate = vi.fn<() => Promise<unknown>>().mockResolvedValue(null);
    await expect(
      new PolicyCompiler({ generate }).compile({ sentence }),
    ).rejects.toMatchObject({ status: 400 });
    expect(generate).not.toHaveBeenCalled();
  },
);

it.each(["Team ", " Team", "Team\u00a0", "\u00a8Team"])(
  "refuses a delay whose displayed prefix would change during matching %#",
  async (value) => {
    const policy = rule("delay", "gmail.send", {
      param: "subject",
      op: "starts_with",
      value,
    });
    const compiler = new PolicyCompiler({
      generate: () => Promise.resolve(policy),
    });
    await expect(
      compiler.compile({ sentence: "Delay team emails" }),
    ).rejects.toMatchObject({ status: 502 });
  },
);

it.each([
  { effect: "allow" },
  { action: "send" },
  { action: "gmail..send" },
  { action: "gmail.1send" },
  { action: "gmail..*" },
  { action: "github.*_pr*" },
  { reason: "This will block everything." },
  { when: undefined },
  { when: [{ param: "to", op: "gt", value: "4" }] },
  { when: [{ param: " to", op: "equals", value: "bob" }] },
  { when: [{ param: "to", op: "contains", value: "\u200b" }] },
  { when: [{ param: "to", op: "equals", value: "a\u202eb" }] },
  { when: [{ param: "to", op: "equals", value: "sk-" + "x".repeat(28) }] },
  { when: [{ param: "to", op: "contains", value: `(${"A".repeat(43)}=)` }] },
  { when: [{ param: "amount", op: "gt", value: Number.MAX_SAFE_INTEGER + 1 }] },
  { when: Array(11).fill({ param: "to", op: "equals", value: "bob" }) },
])("rejects unsafe or partial draft %#", async (bad) => {
  const compiler = new PolicyCompiler({
    generate: () => Promise.resolve({ ...rule("deny", "gmail.send"), ...bad }),
  });
  await expect(
    compiler.compile({ sentence: "Never send to Bob" }),
  ).rejects.toMatchObject({ status: 502 });
});

it.each(["*", "*.send", "gmail.*", "gmail.se*d", "gmail*send", "gmail.s*nd"])(
  "accepts a draft that can match gmail.send with %s",
  async (action) => {
    const compiler = new PolicyCompiler({
      generate: () => Promise.resolve(rule("deny", action)),
    });
    const { policy } = await compiler.compile({
      sentence: "Block matching actions",
    });
    expect(evaluatePolicy(policy, "gmail.send", {}).result).toBe("yes");
  },
);
