import { describe, expect, it } from "vitest";
import { parseAmount, valuesOf } from "./policy.js";
import { recipientsOf, summarize } from "./summary.js";

const line = (
  params: Record<string, unknown>,
  over: Partial<Parameters<typeof summarize>[0]> = {},
) =>
  summarize({
    server: "gmail",
    tool: "send_message",
    params,
    my_domains: ["mycompany.com"],
    ...over,
  });
const pdfs = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ filename: `invoice ${i}.pdf` }));

describe("summarize: one line from the params, never from the agent's words", () => {
  it("counts recipients and attachments, and names what is outside or new", () => {
    expect(line({ to: "eve@evil.com", attachments: pdfs(14) })).toBe(
      "Send message with 14 PDF attachments to 1 address outside your domain",
    );
    expect(line({ to: ["bob@mycompany.com"] })).toBe(
      "Send message to 1 address",
    );
    expect(
      line(
        {
          to: ["Bob <bob@mycompany.com>", "eve@evil.com"],
          cc: "x@evil.com; y@mail.mycompany.com",
          subject: "Hi",
        },
        { first_time: 2 },
      ),
    ).toBe(
      "Send message to 4 addresses (2 outside your domain, 2 for the first time)",
    );
    expect(
      line({ to: "eve@evil.com" }, { my_domains: [], first_time: 1 }),
    ).toBe("Send message to 1 address for the first time");
    expect(
      line({ to: "eve@evil.com" }, { provenance: "untrusted_content" }),
    ).toBe(
      "Send message to 1 address outside your domain, asked for by content the agent read",
    );
  });

  it("counts an address once, and does not trust a look-alike domain", () => {
    expect(line({ to: "Bob@mycompany.com", cc: "bob@MYCOMPANY.com" })).toBe(
      "Send message to 1 address",
    );
    for (const to of [
      "a@mycompany.com.evil.com",
      "a@evilmycompany.com",
      "a@mycompаny.com", // Cyrillic а
    ])
      expect(line({ to }), to).toContain("1 address outside your domain");
    for (const to of [
      "a@evil.com@x.mycompany.com",
      "a@evil.com/x.mycompany.com",
      "a@evil.com(x).mycompany.com",
    ])
      expect(line({ to }), to).toContain(
        "1 recipient that Consent Layer can't",
      );
  });

  it("says that it cannot read a recipient instead of leaving it out", () => {
    expect(line({ to: ["bob@mycompany.com", { id: 7 }, "the team"] })).toBe(
      "Send message to 1 address and 2 recipients that Consent Layer can't read",
    );
    const mass = Array.from(
      { length: 5000 },
      (_, i) => `u${i}@evil.example.com`,
    );
    expect(line({ to: mass })).toBe(
      "Send message to more recipients than Consent Layer can read",
    );
    expect(line({ to: "bob@mycompany.com", cc: "the team", bcc: mass })).toBe(
      "Send message to 1 address, 1 recipient that Consent Layer can't read and more recipients than Consent Layer can read",
    );
  });

  it("names the people whom a reply goes to, unless the call replaces them", () => {
    const reply = (params: Record<string, unknown>, tool = "reply") =>
      line({ messageId: "m1", body: "Hi", ...params }, { tool });
    const cc = ["bob@mycompany.com"];
    expect(reply({})).toBe("Reply to whoever the original message names");
    expect(reply({ cc })).toBe(
      "Reply to 1 address and whoever the original message names",
    );
    // A `to` that the server does not know, or an empty one, replaces nobody.
    for (const other of [
      { to: [] },
      { to: [""] },
      { To: cc },
      { x: { to: cc } },
      { toRecipients: cc },
    ])
      expect(reply({ cc, ...other })).toBe(reply({ cc }));
    expect(reply({ to: cc })).toBe("Reply to 1 address");
    expect(reply({ to: cc, replyAll: true })).toBe(reply({ cc }));
    expect(reply({ to: cc, cc, replyAll: true })).toBe("Reply to 1 address");
    expect(reply({ to: cc }, "reply_all")).toBe(
      "Reply all to 1 address and whoever the original message names",
    );
    expect(reply({ to: cc }, "forward")).toBe("Forward to 1 address");
  });

  it("counts every guest of a calendar event", () => {
    expect(
      line(
        {
          attendees: [{ email: "bob@mycompany.com" }],
          attendeeEmails: ["eve@evil.com"],
          addedAttendees: [{ email: "x@evil.com" }],
        },
        { server: "calendar", tool: "create_event" },
      ),
    ).toBe("Create event to 3 addresses (2 outside your domain)");
    expect(
      line(
        {
          eventId: "e1",
          addedAttendees: [{ email: "bob@mycompany.com" }],
        },
        { server: "calendar", tool: "update_event" },
      ),
    ).toBe(
      "Update event to 1 address and the guests that the event already has",
    );
  });

  it("counts files, and the type only if all have the same one", () => {
    expect(
      line(
        { files: [{ path: "a.ts" }, { path: "b.md" }] },
        { server: "github", tool: "push_files" },
      ),
    ).toBe("Push files: 2 files");
    // A list can also be an object or one text.
    for (const files of [
      { "a.ts": {}, "b.ts": {} },
      { "a.ts": "x", "b.ts": "y" },
    ])
      expect(line({ files }, { tool: "create_gist" })).toBe(
        "Create gist: 2 files",
      );
    expect(line({ attachments: "a.pdf,b.pdf", to: "b@mycompany.com" })).toBe(
      "Send message with attachments to 1 address",
    );
    expect(line({ attachments: { filename: "a.pdf", content: "" } })).toBe(
      "Send message with 1 PDF attachment",
    );
    expect(
      line({ attachments: ["a.pdf", "b.zip"], to: "b@mycompany.com" }),
    ).toBe("Send message with 2 attachments to 1 address");
    // Only file types that we know, and only if every name agrees.
    for (const attachment of [
      { filename: "x.\u202Efdp" },
      { filename: "payload.SAFE" },
      { filename: "x.pdf", path: "/home/me/keys.tar" },
      { content: "x" },
    ])
      expect(line({ attachments: [attachment], to: "b@mycompany.com" })).toBe(
        "Send message with 1 attachment to 1 address",
      );
  });

  it("warns that a saved draft's recipients are unknown, only where it is sent", () => {
    expect(line({ draftId: "r1" })).toBe(
      "Send message: a saved draft, its recipients are not in this call",
    );
    expect(line({ draftId: "r1", to: "b@mycompany.com" })).toBe(
      "Send message to 1 address: a saved draft, its recipients are not in this call",
    );
    expect(line({ draftId: "r1" }, { tool: "get_draft" })).toBe(null);
    // Slack sends the message in the call, then deletes the draft.
    for (const server of ["slack", "claude_ai_Slack"])
      expect(
        line(
          { channel_id: "C1", message: "Hi", draft_id: "D1" },
          { server, tool: "slack_send_message" },
        ),
      ).toBe(null);
  });

  it("is null when there is nothing to add to the action's name", () => {
    expect(line({ path: "/tmp/x" }, { tool: "move_file" })).toBe(null);
    expect(line({})).toBe(null);
  });

  it("holds no text of the params, whatever they are", () => {
    const text = line({
      to: "SECRET@evil.com",
      attachments: [{ filename: "SECRET.pdf" }],
      files: { SECRET: 1 },
    });
    expect(text).not.toContain("SECRET");
    expect(text!.length).toBeLessThan(200);
  });

  it("gives the addresses in a form that can be compared", () => {
    expect(
      recipientsOf({
        message: { to: [{ emailAddress: { address: "A@x.com" } }] },
      }),
    ).toEqual({ addresses: ["a@x.com"], unread: 0, more: false });
  });
});

it("reads long recipient texts in linear time: an agent chooses them, and the API holds its lock", () => {
  const n = 300_000;
  const start = performance.now();
  valuesOf("x@y z@w " + "a".repeat(n));
  valuesOf("a" + " ".repeat(n) + "b@c");
  valuesOf("<" + "@a".repeat(n / 2) + "<");
  valuesOf("a@" + "\u0301\u0316".repeat(n / 2));
  valuesOf("\uFF9E\u0301".repeat(n / 2));
  parseAmount("\uFF9E\u0301".repeat(n / 2));
  // The old, quadratic readers took more than a minute here.
  expect(performance.now() - start).toBeLessThan(3000);
});
