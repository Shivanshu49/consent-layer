import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  anybodySubject,
  showsTargets,
  trustHash,
  trustKey,
  trustKeys,
  trustSubject,
} from "./trust.js";
import { describeTrust, isWide } from "./trust-review.js";

const secret = randomBytes(32);
const kind = (
  params: Record<string, unknown>,
  {
    agent = "claude",
    server = "gmail",
    tool = "send_message",
    tool_hash = undefined as string | undefined,
  } = {},
) => trustSubject({ agent, server, tool, tool_hash, params });
const key = (...args: Parameters<typeof kind>) => {
  const subject = kind(...args);
  return subject && trustKey(secret, subject);
};
const mail = { to: "Sam <sam@example.com>", subject: "Hi", body: "Hello" };

describe("trustSubject", () => {
  it("is the same for the same people and the same parameters", () => {
    expect(kind(mail)).toEqual({
      agent: "claude",
      server: "gmail",
      tool: "send_message",
      tool_hash: null,
      targets: ["sam@example.com"],
      parameters: ["body", "subject", "to"],
    });
    const again = { body: "Other", cc: "", to: ["SAM@example.com"] };
    expect(key({ ...again, subject: "x" })).not.toBe(key(mail)); // `to` is a list here
    expect(key({ ...mail, body: "Other", cc: [], bcc: null })).toBe(key(mail));
  });

  it.each([
    ["another person", { ...mail, to: "sam@example.org" }],
    ["one more person", { ...mail, to: "sam@example.com, eve@example.com" }],
    ["a hidden copy", { ...mail, bcc: "eve@example.com" }],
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
    ["a recipient that nobody can read", { ...mail, to: ["sam", "a@b.example"] }],
    ["two channels", { channel: "a", message: { channel_id: "b" } }],
    ["a person by another name", { channel: "email", user_id: "U1", text: "x" }],
    ["a webhook", { channel: "a", webhook_url: "https://x.example" }],
    ["a look-alike address", { ...mail, to: "sаm@example.com" }],
    ["a channel that is no text", { channel: { id: 1 }, text: "x" }],
    ["a parameter name that nobody can show", { ...mail, "x\u202ey": "1" }],
    ["very deep parameters", { ...mail, a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } }],
    ["many parameters", { ...mail, ...Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`p${i}`, 1])) }],
    ["a saved draft", { ...mail, draftId: "d1" }],
    ["an event that has guests", { eventId: "e", attendees: ["a@b.example"] }],
  ])("is nothing for %s", (_, params) => {
    expect(kind(params)).toBeUndefined();
  }); // prettier-ignore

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

describe("anybody at your domain", () => {
  const mine = ["example.com"];
  const wide = (to: string, domains = mine) => {
    const subject = kind({ ...mail, to });
    return subject && anybodySubject(subject, domains)?.targets;
  };

  it("is the same for each address there, and says where a subdomain is meant", () => {
    expect(wide("sam@example.com")).toEqual(["anybody at example.com"]);
    expect(wide("eve@example.com, sam@example.com")).toEqual([
      "anybody at example.com",
    ]);
    expect(wide("sam@example.com, li@eu.example.com")).toEqual([
      "anybody at eu.example.com",
      "anybody at example.com",
    ]);
  });

  it.each([
    ["another domain", "sam@example.org"],
    ["one of two in another domain", "sam@example.com, eve@example.org"],
    ["a domain that only ends like yours", "sam@notexample.com"],
    ["a domain that only starts like yours", "sam@example.com.evil.example"],
  ])("is nothing for %s", (_, to) => {
    expect(wide(to)).toBeUndefined();
  });

  it("is nothing where everybody can get an address, also if you list it", () => {
    for (const domain of [
      "gmail.com",
      "googlemail.com",
      "outlook.com",
      "yahoo.co.uk",
      "icloud.com",
      "proton.me",
      "gmx.de",
      "hotmail.fr",
    ])
      expect(wide(`sam@${domain}`, [domain])).toBeUndefined();
    expect(wide("sam@mailbox.example", ["mailbox.example"])).toBeDefined();
  });

  it("is nothing for a channel or a repository, whatever it is called", () => {
    for (const params of [
      { channel: "sam@example.com", text: "x" },
      { owner: "a@example.com", repo: "b@example.com", title: "x" },
    ]) {
      const subject = kind(params)!;
      expect(subject.targets).toBeDefined();
      expect(anybodySubject(subject, mine)).toBeUndefined();
    }
  });

  it("nobody can write a target that looks like it", () => {
    for (const params of [
      { ...mail, to: "anybody at example.com" },
      { channel: "anybody at example.com", text: "x" },
    ]) {
      const subject = kind(params);
      expect(subject && isWide(subject)).toBeFalsy();
    }
  });

  it("gives a second key, only with your domains", () => {
    const call = { agent: "claude", server: "gmail", tool: "send" };
    const keys = (to: string, domains?: string[]) =>
      trustKeys(secret, { ...call, params: { ...mail, to } }, domains);
    expect(keys("sam@example.com")).toHaveLength(1);
    const [sam, anybody] = keys("sam@example.com", mine);
    const [eve, same] = keys("eve@example.com", mine);
    expect(anybody).toBe(same);
    expect(new Set([sam, eve, anybody]).size).toBe(3);
    expect(keys("nobody", mine)).toEqual([]);
  });

  it("says in the review that it is wider, and what the model does", () => {
    const lines = (targets: string[]) =>
      describeTrust({
        ...{ ...kind(mail)!, targets, approvals: 10, confirmed_at: null },
      }).join("\n");
    expect(lines(["anybody at example.com"])).toMatch(
      /people that you never approved.*trust model.*95%/,
    );
    expect(lines(["sam@example.com"])).not.toContain("trust model");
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

it("counts only if the preview shows who gets it", () => {
  const subject = kind(mail)!;
  expect(showsTargets(subject, { ...mail, body: "[redacted]" })).toBe(true);
  expect(showsTargets(subject, { ...mail, to: "[redacted]" })).toBe(false);
  expect(showsTargets(subject, {})).toBe(false);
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
        params: mail,
      }),
    ).toBeUndefined();
  expect(lines[2]).toBe("Goes to:    sam@example.com");
});
