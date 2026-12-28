import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isShown, trustHash, trustKey, trustSubject } from "./trust.js";
import { describeTrust } from "./trust-review.js";

const secret = randomBytes(32);
const kind = (
  params: Record<string, unknown>,
  {
    agent = "claude",
    server = "gmail",
    tool = "send_message",
    tool_hash = "d".repeat(64),
  } = {},
) => trustSubject({ agent, server, tool, tool_hash, params });
const key = (...args: Parameters<typeof kind>) => {
  const subject = kind(...args);
  return subject && trustKey(secret, subject);
};
const mail = { to: "sam@example.com", subject: "Hi", body: "Hello" };

describe("trustSubject", () => {
  it("is the same for the same people and the same parameters", () => {
    expect(kind(mail)).toEqual({
      agent: "claude",
      server: "gmail",
      tool: "send_message",
      tool_hash: "d".repeat(64),
      targets: ["sam@example.com"],
      parameters: ["body", "subject", "to"],
    });
    for (const to of [
      "SAM@example.com",
      [" sam@example.com"],
      "sam@example.com;sam@example.com",
    ])
      expect(key({ to, subject: "", body: "Other", cc: [], bcc: null })).toBe(
        key(mail),
      );
  });

  it("names every value but the text, and the review shows them", () => {
    const params = {
      ...{ owner: "acme", repo: "app", branch: "docs", title: "x" },
      ...{ message: { body: "x", format: "md" }, labels: [], ready: true },
      changes: [
        { path: "a.md", content: "x" },
        { path: "b.md", size: 5 },
      ],
    };
    const subject = kind(params)!;
    expect(subject.parameters).toEqual([
      'branch: "docs"',
      'changes[0].content: "x"',
      'changes[0].path: "a.md"',
      'changes[1].path: "b.md"',
      "changes[1].size: 5",
      "labels: []",
      "message.body",
      'message.format: "md"',
      "owner",
      "ready: true",
      "repo",
      "title",
    ]);
    const lines = describeTrust({
      ...subject,
      approvals: 5,
      confirmed_at: null,
    });
    expect(lines.join("\n")).toContain(subject.parameters.join(", "));
    expect(lines).toContain(`Definition: ${"d".repeat(16)}`);
  });

  // What the review of M7 found: the first five calls got approved, then the sixth was another one.
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    [
      "a recipient by an unknown name",
      { channel: "email", recipient_email: "sam@example.com" },
      { recipient_email: "eve@evil.example" },
    ],
    [
      "copies by an unknown name",
      { ...mail, cc_emails: "ann@example.com" },
      { cc_emails: "eve@evil.example" },
    ],
    ["another server's channel", { channel: "a", guild: "1" }, { guild: "2" }],
    [
      "a calendar that others see",
      { attendees: ["sam@example.com"], calendarId: "me" },
      { calendarId: "all" },
    ],
    [
      "a copy deep inside",
      { ...mail, x: { y: { cc: ["ann@example.com"] } } },
      { x: { y: { cc: ["eve@evil.example"] } } },
    ],
    [
      "people in a list",
      { channel: "a", messages: [{ to: "sam@example.com" }] },
      { messages: [{ to: "eve@evil.example" }] },
    ],
    [
      "text for a stranger",
      { channel: "a", forward: { text: "sam" } },
      { forward: { text: "eve" } },
    ],
    [
      "delete, not create",
      { owner: "o", repo: "r", method: "create" },
      { method: "delete" },
    ],
    [
      "main, not a draft",
      { owner: "o", repo: "r", branch: "docs" },
      { branch: "main" },
    ],
    [
      "another file",
      { owner: "o", repo: "r", path: "a.md" },
      { path: ".github/workflows/deploy.yml" },
    ],
    [
      "another organization",
      { owner: "o", repo: "r", organization: "o" },
      { organization: "evil" },
    ],
    [
      "a switch as a text",
      { channel: "a", public: "false" },
      { public: "true" },
    ],
    ["a text and a switch", { channel: "a", public: "true" }, { public: true }],
    ["no labels", { owner: "o", repo: "r", labels: ["a"] }, { labels: [] }],
    [
      "pairs that changed",
      {
        channel: "a",
        pay: [
          { who: 1, eur: 5 },
          { who: 2, eur: 900 },
        ],
      },
      {
        pay: [
          { who: 1, eur: 900 },
          { who: 2, eur: 5 },
        ],
      },
    ],
  ])("is another one with %s", (_, first, change) => {
    expect(key(first)).toBeDefined();
    expect(key({ ...first, ...change })).not.toBe(key(first));
  });

  it.each([
    ["another person", { ...mail, to: "sam@example.org" }],
    ["one more person", { ...mail, to: "sam@example.com, eve@example.com" }],
    [
      "the same person in a hidden copy",
      { ...mail, to: "", bcc: "sam@example.com" },
    ],
    ["an attachment", { ...mail, attachments: ["/etc/passwd"] }],
    ["a switch", { ...mail, public: true }],
  ])("is another one with %s", (_, params) => {
    expect(key(params)).toBeDefined();
    expect(key(params)).not.toBe(key(mail));
  });

  it("is another one for another agent, server, tool or definition, or another value of a switch", () => {
    const all = [
      key(mail),
      key(mail, { agent: "cursor" }),
      key(mail, { server: "gmail2" }),
      key(mail, { tool: "send_email" }),
      key(mail, { tool_hash: "a".repeat(64) }),
      key(mail, { tool_hash: "b".repeat(64) }),
      key({ ...mail, urgent: true }),
      key({ ...mail, urgent: false }),
    ];
    expect(new Set(all).size).toBe(all.length);
  });

  it("knows channels and repositories", () => {
    expect(kind({ channel_id: "C0123", text: "x" })?.targets).toEqual([
      "channel C0123",
    ]);
    expect(kind({ owner: "acme", repo: "app", title: "x" })?.targets).toEqual([
      "owner acme",
      "repository app",
    ]);
  });

  it.each([
    ["nobody", { body: "x" }],
    ["a hidden copy", { ...mail, bcc: "eve@example.com" }],
    ["people in two places, who could change them", { ...mail, message: { cc: ["ann@example.com"] } }],
    ["a line break in a header", { ...mail, subject: "Report\r\nBcc: eve@evil.example" }],
    ["a line break alone", { ...mail, subject: "Report\nBcc: eve@evil.example" }],
    ["a carriage return", { ...mail, title: "Report\rBcc: eve@evil.example" }],
    ["another line break", { ...mail, caption: "Report\u2028Bcc: eve@evil.example" }],
    ["a line break deeper inside", { ...mail, subject: { text: "Report\u0085Bcc: eve@evil.example" } }],
    ["a recipient that nobody can read", { ...mail, to: ["sam", "a@b.example"] }],
    ["two channels", { channel: "a", message: { channel_id: "b" } }],
    ["a person by another name", { channel: "email", user_id: "U1", text: "x" }],
    ["a webhook", { channel: "a", webhook_url: "https://x.example" }],
    ["a look-alike address", { ...mail, to: "sаm@example.com" }],
    ["a name beside the address", { ...mail, to: "Sam <sam@example.com>" }],
    ["an address with an id", { ...mail, to: [{ name: "sam@example.com", id: "U_EVIL" }] }],
    ["a text that has an address", { ...mail, to: "sam@example.com sam@example.com +15551234567 #everyone" }],
    ["a value that nobody can show", { ...mail, folder: "a\u202eb" }],
    ["a long value", { ...mail, folder: "x".repeat(300) }],
    ["a channel that is no text", { channel: { id: 1 }, text: "x" }],
    ["an owner without a repository", { owner: "acme", repo: "", title: "x" }],
    ["a parameter name that nobody can show", { ...mail, "x\u202ey": "1" }],
    ["very deep parameters", { ...mail, a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } }],
    ["many parameters", { ...mail, ...Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`p${i}`, 1])) }],
    ["a saved draft", { ...mail, draftId: "d1" }],
    ["an event that has guests", { eventId: "e", attendees: ["a@b.example"] }],
  ])("is nothing for %s", (_, params) => {
    expect(kind(params)).toBeUndefined();
  }); // prettier-ignore

  it("is nothing without the tool's definition: another server can have the same name", () => {
    const call = { agent: "claude", server: "gmail", tool: "send_message" };
    expect(trustSubject({ ...call, params: mail })).toBeUndefined();
    expect(
      trustSubject({ ...call, tool_hash: null, params: mail }),
    ).toBeUndefined();
  });

  it("is nothing for a reply that also goes to the people of the first message", () => {
    const reply = { messageId: "m", body: "x", to: "sam@example.com" };
    expect(kind(reply, { tool: "reply" })).toBeDefined();
    expect(kind(reply, { tool: "reply_all" })).toBeUndefined();
    expect(
      kind({ messageId: "m", body: "x" }, { tool: "reply" }),
    ).toBeUndefined();
  });

  it("reads long parameters in linear time", () => {
    const start = performance.now();
    kind({ ...mail, list: Array.from({ length: 200_000 }, () => ["a"]) });
    kind({ ...mail, body: "@".repeat(1_000_000) });
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

it("a key has a secret, and the hash that you confirm covers all that you see", () => {
  const subject = kind(mail)!;
  expect(trustKey(randomBytes(32), subject)).not.toBe(
    trustKey(secret, subject),
  );
  const hashes = [
    trustHash(subject),
    trustHash({ ...subject, targets: ["eve@example.com"] }),
    trustHash({ ...subject, parameters: ["to"] }),
    trustHash({ ...subject, agent: "x" }),
  ];
  expect(new Set(hashes).size).toBe(4);
});

it("counts only if the preview shows who gets it, and every value", () => {
  const params = { ...mail, folder: "a" };
  const subject = kind(params)!;
  const body = "[redacted]";
  expect(isShown(subject, { ...params, body })).toBe(true);
  expect(isShown(subject, { ...params, body, to: "[redacted]" })).toBe(false);
  expect(isShown(subject, { ...params, folder: "[redacted]" })).toBe(false);
  expect(isShown(subject, {})).toBe(false);
});

it("shows nothing raw", () => {
  const agent = "a\u001b[2Jb\nc";
  const subject = { ...kind(mail)!, agent };
  const lines = describeTrust({ ...subject, approvals: 5, confirmed_at: null });
  expect(lines[0]).toBe("Agent:      ab ⏎ c");
  // Such a name, or a look-alike letter, gets no trust at all.
  for (const name of [agent, "cl\u0430ude", "x".repeat(201)])
    expect(
      trustSubject({
        agent: name,
        server: "gmail",
        tool: "send",
        tool_hash: "d".repeat(64),
        params: mail,
      }),
    ).toBeUndefined();
  expect(lines[3]).toBe("Goes to:    sam@example.com");
});
