import { describe, expect, it } from "vitest";
import { valuesOf } from "./policy.js";
import { recipientsOf, summarize } from "./summary.js";

const line = (
  params: Record<string, unknown>,
  over: Partial<Parameters<typeof summarize>[0]> = {},
) =>
  summarize({
    action: "gmail.send_message",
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
    expect(line({ to: "a".repeat(200_000) })).toBe(
      "Send message to 1 recipient that Consent Layer can't read",
    );
  });

  it("counts files, and the type only if all have the same one", () => {
    expect(
      line(
        { files: [{ path: "a.ts" }, { path: "b.md" }] },
        { action: "github.push_files" },
      ),
    ).toBe("Push files: 2 files");
    expect(
      line({ attachments: ["a.pdf", "b.zip"], to: "b@mycompany.com" }),
    ).toBe("Send message with 2 attachments to 1 address");
    // An extension is shown only if it is short, plain text.
    expect(
      line({
        attachments: [{ filename: "x.\u202Efdp" }],
        to: "b@mycompany.com",
      }),
    ).toBe("Send message with 1 attachment to 1 address");
  });

  it("warns that a saved draft's recipients are unknown", () => {
    expect(line({ draftId: "r1" })).toBe(
      "Send message: a saved draft, its recipients are not in this call",
    );
  });

  it("is null when there is nothing to add to the action's name", () => {
    expect(line({ path: "/tmp/x" }, { action: "filesystem.move_file" })).toBe(
      null,
    );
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
    ).toEqual({ addresses: ["a@x.com"], unread: 0 });
  });
});

it("reads long recipient texts in linear time: an agent chooses them, and the API holds its lock", () => {
  const n = 300_000;
  const start = performance.now();
  valuesOf("x@y z@w " + "a".repeat(n));
  valuesOf("a" + " ".repeat(n) + "b@c");
  valuesOf("<" + "@a".repeat(n / 2) + "<");
  // The old, quadratic readers took a minute here.
  expect(performance.now() - start).toBeLessThan(3000);
});
