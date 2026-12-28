# M2. Default manifests and the approval summary line

## Manifests

`packages/gateway/manifests/` gets files for Gmail and Slack, and the missing tools of GitHub and the filesystem server. The tool names come from each server's own documentation on 2026-12-27.

- Reads are risk 0 and not external. Sending, writing, drafts and labels are risk 2. Deleting for good, sharing, access and code that runs are risk 3.
- No preview shows a message text.
- A manifest is never below the risk that the tool's name gives, except for a list in the test. All of these are reads, and `create_directory`.

A wrong risk here lets a call run without a question. The tests check each file against the name inference, without the server's name in front (`slack_get_users`). The gateway finds a bundled manifest by the server's name alone, so the server's own claims can still raise its risk.

## The summary line

"Send message with 14 PDF attachments to 1 address outside your domain, for the first time."

- Core `summarize()` makes it from the real params: counts, fixed words and the tool's name. It holds no other text that the agent wrote, so nobody can write a calming sentence into it.
- The API makes it in `propose()` and stores it with the action. The agent never sees it.
- "Outside your domain" needs `my_domains` in the configuration. Without it, the line says nothing about domains.
- "For the first time" needs a memory. The API stores a keyed hash (HMAC, a subkey of `data.key`) of each address with the action, at most 100. An address is known after an ASK or a DELAY to it ran. An ALLOW does not count, because an agent could make an address known with a call that only reads.
- A recipient that is not a plain address is counted as one that Consent Layer cannot read. It is never left out.
- A reply names the people in the original message too, unless the call replaces them.
- The terminal, the phone, the inbox and the timeline show the line above the other facts. It decides nothing.

Migration `0015` adds two columns that can be null, and one partial index. Older actions have no line.

## Also here

The readers for addresses in `policy.ts` took quadratic time on long texts. An agent can choose those texts, and the API reads them while it holds its lock. They are linear now, and gave the same result as the old ones on 1.6 million random texts.
