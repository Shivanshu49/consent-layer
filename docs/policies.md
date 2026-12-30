# Policies, limits and the kill switch

The gateway decides every tool call before it runs: **ALLOW**, **DELAY**, **ASK** or **DENY**. Each decision comes with a plain-English reason, which appears in the log (`decision`, `reason`, `rule_id`) and in what the agent is told.

## How a decision is made

Rules run in this order; the first that applies wins.

| #   | Rule                                                                                                                                                                                                                                               | Result                                                            | `rule_id`           |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------- |
| 1   | `kill_switch` is on                                                                                                                                                                                                                                | DENY                                                              | `kill_switch`       |
| 1b  | A path parameter points at a [protected path](#protected-paths)                                                                                                                                                                                    | DENY                                                              | `protected_path`    |
| 1c  | A call that runs commands runs Consent Layer's CLIs, uses its key helpers or names a protected path ([protected commands](#protected-commands))                                                                                                    | DENY (what it cannot read, or a write that would reach them: ASK) | `protected_command` |
| 2   | A `deny` policy matches                                                                                                                                                                                                                            | DENY                                                              | `policy:<id>`       |
| 3   | A limit would be exceeded                                                                                                                                                                                                                          | DENY                                                              | `limit:<id>`        |
| 4   | The call may come from content the agent read (an email, a web page), and the risk is 2 or 3                                                                                                                                                       | ASK (DENY at risk 3, or if a value could not be read)             | `provenance`        |
| 5   | A `delay` policy matches, the risk is 0–2, and every value could be read                                                                                                                                                                           | DELAY                                                             | `policy:<id>`       |
| 6   | A rule could not read a value it needed (`"1.5k"`, an object without an address, an encoded blob, a bare `consent-layer` or anything rule 1c could not check; a write that would reach Consent Layer), or the params are too large to show in full | ASK                                                               | `needs_review`      |
| 6b  | The tool's [definition](#tool-definitions) is new or changed, and you have not reviewed it. Rules 1 to 4 still win                                                                                                                                 | ASK                                                               | `tool_review`       |
| 6c  | An `ask` policy matches, and the call would run or be delayed. It also says [how many people](./teams.md#ask-for-more-than-one-person) must approve, whatever rule asked                                                                           | ASK                                                               | `policy:<id>`       |
| 7   | Risk tier: 0 or 1                                                                                                                                                                                                                                  | ALLOW                                                             | `risk_tier`         |
| 7b  | The tier says ASK, the risk is 2, and you [confirmed](#learned-trust) that this kind of call needs no question                                                                                                                                     | DELAY                                                             | `trust`             |
|     | Risk tier: 2 or 3                                                                                                                                                                                                                                  | ASK                                                               | `risk_tier`         |
| –   | Anything goes wrong while deciding                                                                                                                                                                                                                 | ASK                                                               | `fail_closed`       |

Risk comes from the tool's [Action Manifest](../spec/action-manifest-v0.1.md): your own manifests, the gateway's bundled ones, the server's own (which can only raise risk), or, failing those, the tool's name. A tool whose name (or server name, or embedded manifest action) says it runs commands or code, such as `exec`, `run_command`, `shell`, `bash`, `terminal` or `eval`, is risk 3 unless your own manifest says otherwise. Rule 4 relies on [provenance tracking](./provenance.md).

**What the agent is told**

- DENY: an error result, `Blocked by Consent Layer: <reason>`.
- ASK: a normal result starting `Not run yet.`, with the action id and the reason. It runs once you approve it, and expires unanswered after an hour (`ASK_EXPIRY_SEC` on the API).
- DELAY: a normal result starting `Scheduled (action <id>)`, with when it will run. It runs when its undo window ends (the manifest's `undo_window_sec`, default 120 s) unless you cancel it first.
- Calling the same tool again with the same arguments while an action is held returns that action instead of a new one.
- The gateway has one tool of its own, `action_status`. With the action id, the agent can ask how the action stands. The answer is one word: `waiting`, `done`, `failed`, `denied`, `cancelled` or `expired`. An action that you approved is `waiting` until it ran. The tool shows no reason and no result, and it cannot change anything. But the agent can tell from the word [that you decided, and when](./THREAT_MODEL.md). It knows only the actions of its own gateway, so not those of the Claude Code hook or the SDKs. Two clients with the same `state_dir` are one gateway. It asks nobody and is not in the audit log.
- While the Consent Layer API is unreachable: `Not run: Consent Layer API unreachable.` for everything except reads (see [below](#when-the-api-is-unreachable)).

Decisions are made by the Consent Layer API (`apps/api`), which also holds and schedules actions, using the rules it keeps (see [where the rules live](#where-the-rules-live)). The gateway sends it each call and runs what comes due. See [the API](./api.md) for approving, denying and cancelling.

## Draft a policy from a sentence

`pnpm consent:compile` drafts one `deny` or `delay` policy. The API sends your sentence to Anthropic.
Leave out secrets, private messages and customer data. The API sends no existing rules or tool results.

1. Set `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL` in the API process only. Keep the key out of the project `.env`.
2. Start [the API](./api.md#run-it) with these settings. Use a model that supports [structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs).
3. In your own terminal, run `pnpm consent:compile` for a preview.
4. At the prompt, enter `Never send email outside @mycompany.com`.
5. Compare the draft with the action ID and parameter names in your tool.

An example draft follows. The command prints the description below the JSON.

```json
{
  "id": "no-external-email",
  "effect": "deny",
  "action": "gmail.send",
  "when": [{ "param": "to", "op": "not_ends_with", "value": "@mycompany.com" }]
}
```

> Block "gmail.send" if any value of "to" does not end with "@mycompany.com". Text comparisons ignore case.

This rule covers only `to`. To cover `cc` and `bcc`, add a separate deny rule for each field.
Conditions in one rule must all match. A missing field never matches.
Drafts can use one `*` in the action name. The compiler rejects patterns that cannot match a valid action ID.
For example, `gmail.*` can match `gmail.send`. The name `send` alone lacks a namespace.
The compiler cannot tell which tools you installed. It rejects text values that change during Unicode normalization or trimming.

To add a rule to an existing file, use the following procedure.

1. Run `pnpm consent:compile --config ./consent.config.json`. Use the path to your own file.
2. Enter the sentence at the prompt. Each run requests a new draft.
3. Review the full JSON, description and file path. If any detail is wrong, press Ctrl-C.
4. Type `save` to add the rule. The command rewrites the JSON with two-space indentation and file mode `0600`.
5. After the gateway uploads the revision, review it in [Rules on your phone](./phone.md#8-review-changes-on-your-phone).
   If you have no paired phone, use `pnpm consent:revisions` in your terminal.

The gateway can enforce a deny rule immediately. A new delay needs [revision confirmation](#where-the-rules-live).
Saving the file never confirms a revision. The CLI checks the file before it sends your sentence.
It refuses duplicate policy IDs and stops if the file changes during the request or review.

If a save stops early, a temporary copy named `.consent.config.json.save` can remain.
Wait for all saves to finish. If the file remains, move it to a private directory before you try again.
Keep both configuration files out of version control.

## Configuration

Policies, limits and the kill switch live in `consent.config.json` next to `servers`:

```json
{
  "servers": [{ "name": "gmail", "command": "gmail-mcp" }],
  "kill_switch": false,
  "policies": [
    {
      "id": "no-external-email",
      "effect": "deny",
      "action": "gmail.send",
      "when": [
        { "param": "to", "op": "not_ends_with", "value": "@mycompany.com" }
      ],
      "reason": "Email outside @mycompany.com is not allowed."
    },
    {
      "id": "team-email",
      "effect": "delay",
      "action": "gmail.send",
      "when": [{ "param": "to", "op": "ends_with", "value": "@mycompany.com" }]
    }
  ],
  "limits": [
    {
      "id": "emails-per-hour",
      "action": "gmail.send",
      "max": 20,
      "per": "hour"
    },
    {
      "id": "spend-per-day",
      "action": "stripe.*",
      "max": 50000,
      "per": "day",
      "sum": "amount"
    },
    {
      "id": "recipients",
      "action": "gmail.send",
      "max": 10,
      "items": ["to", "cc", "bcc"]
    }
  ]
}
```

The `action` in policies and limits is the action id shown in the log: the manifest's `action` when the tool has one (for example `gmail.send` through an alias), otherwise `<server>.<tool>`. `*` matches anything: `gmail.*`, `*.delete`, `*`.

### Policies

| Field    | Meaning                                                                                                                                   |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `id`     | Lowercase letters, digits, `_` and `-`. Unique.                                                                                           |
| `effect` | `deny`: block. `delay`: run after the undo window instead of asking. A delay never applies to risk 3. `ask`: always ask, also for a read. |
| `action` | Action id or glob.                                                                                                                        |
| `when`   | Conditions; all must hold. Leave it out to match every call to the action.                                                                |
| `reason` | Optional text shown instead of the default reason.                                                                                        |
| `people` | For `ask` only: how many different people must approve, 2 to 10. For [teams](./teams.md#ask-for-more-than-one-person).                    |

Conditions are `{ "param", "op", "value" }` on a top-level tool parameter:

- Text: `equals`, `contains`, `starts_with`, `ends_with` and their `not_` forms.
- Numbers: `gt`, `gte`, `lt`, `lte` (the value must be a number).

**Text is normalised before matching:** lowercased, trimmed, Unicode-normalised (NFKC) and stripped of zero-width characters, and an address is taken out of `Bob <x@evil.com>`, `"x@evil.com"` or `mailto:x@evil.com`. A deny rule on `x@evil.com` therefore also catches `X@EVIL.COM` and `Bob <x@evil.com>`. A recipient object such as `{ "email": "x@evil.com", "name": "Bob" }` is judged by the addresses inside it. Addresses are found under any key, including `email`, `address`, `emailAddress`, `value` and Microsoft Graph's `{ "emailAddress": { "address": ... } }`. Any other value that is not text (an object without an address, `true`, `null`) cannot be read: see below.

**Lists.** A parameter can hold several values: an array, or a string separated by `,`, `;` or line breaks (`"a@x.com, Bob <b@y.com>"`). Commas inside a quoted name (`"Smith, Bob" <bob@x.com>`) do not split it. Several addresses run together without a separator (`"x@evil.com me@company.com"`) count as several values, and an unclosed quote or bracket falls back to splitting on every separator. A **deny** condition holds if **any** value matches, so one outside recipient is enough to block. A **delay** condition holds only if **every** value matches, so one outside recipient means you are asked. A missing parameter never matches.

**Numbers in the call** may be written `1500`, `"1,500"`, `"$1500"`, `"1500 USD"` or `"USD 1,500.50"` (common currency symbols and codes). Anything else (`"1.5k"`, `"1.500,00"`, `"lots"`) cannot be read.

**Values a rule cannot read** are never allowed and never silently denied: the call is **asked about** (`needs_review`, reason "Couldn't read amount, needs your review."), and a delay does not apply. Rules that come before still win for their own reason: the kill switch, a deny policy matched by a readable value, or a limit. A call that may come from content the agent read, at risk 2 or 3, is denied instead. The gateway applies the same rule with its own file deny policies: if one of them cannot read a value, the gateway asks the API to hold the call for you (`hold_for_review`), even when the API's own rules would have allowed or delayed it, and it never runs such a call without your approval.

**Params too large to show in full** are held the same way (`needs_review`, reason "Too large to review (more than 10,000 values): you can only deny it."): more than 10,000 values (each leaf, and each empty list or object, counts), nesting more than 32 levels deep, or more than 1,000,000 characters of keys and values. The terminal and the phone show what fits, then say how many values they left out (`…(6 more values not shown)`), even with `--full` or Show everything, and neither offers Approve ("This action is too large to show in full. You can only deny it."). The API refuses to approve it however you ask; deny it instead.

### Limits

| Kind  | Fields                                 | Denies when                                                                  |
| ----- | -------------------------------------- | ---------------------------------------------------------------------------- |
| Count | `max`, `per` (`minute`, `hour`, `day`) | `max` matching actions in the window already ran or are waiting              |
| Sum   | `max`, `per`, `sum` (a parameter name) | the parameter's total in the window, including this call, would exceed `max` |
| Items | `max`, `items` (parameter names)       | this call has more than `max` values across those parameters                 |

Windows are rolling. Actions waiting for approval (ASK) or staged behind an undo window (DELAY) count as well as those that ran, so an agent cannot queue past a limit; a retried identical call is not counted twice. A held action stops counting once it is cancelled, denied or expires. Counts live in Postgres, so they survive restarts and are shared by every gateway. If a sum limit's parameter is missing, unreadable or negative, the call needs your review (ASK).

### Kill switch

`"kill_switch": true` denies every call, reads included. The gateway watches `consent.config.json` and applies a change to `kill_switch` within about a second, without a restart, logging `kill_switch_changed`. Changes to `policies` and `limits` are uploaded live too (`policies_changed`): a stricter one applies at once, a looser one [waits for you](#where-the-rules-live). Other changes to the file need a restart (`config_change_ignored` is logged).

The API has its own switch (`POST /kill-switch`). The kill switch is **on if either is on**. Turning either on cancels every held action (staged or waiting for approval) with the reason `kill switch`, and stops any action whose undo window had ended but that had not started. Turning it off never brings them back. Approval is refused while it is on.

If the file becomes invalid or is deleted, the gateway keeps its last valid configuration but **forces the kill switch on** and logs `config_invalid` (level `error`). It follows the file's `kill_switch` again once the file is valid (`config_valid_again`).

## Where the rules live

Your policies and limits live in the API, as numbered **revisions**. `consent.config.json` is where you write them: the gateway uploads them as a pending revision at startup and whenever you change them (no restart needed). The API decides with:

- **the confirmed revision**, the last one you confirmed;
- **plus whatever any pending revision makes stricter, at once.** That means its added deny policies, its added or lowered limits, and the delay policies it drops. Each gateway has at most one pending revision, and an upload replaces only its own: no upload can undo another gateway's tightening.

What would make things looser waits for you to confirm the revision: removing a deny policy, removing or raising a limit, adding a delay policy. Until you confirm the first revision, your file counts as stricter-only: deny policies and limits apply, delay policies do not.

If a pending revision you don't recognise tightens too much (say, a forged one that denies everything), reject it: `POST /policies/revisions/<id>/reject`. To confirm, review the pending revision (`GET /policies/revisions/<id>` shows what it changes and what waits for you) and confirm exactly that content: `POST /policies/revisions/<id>/confirm` with its `content_hash`, the confirmed revision that you compared it with (`against`), and your approver token ([the API](./api.md)). If other rules were confirmed in the meantime, nothing changes, and you review it again. The gateway logs `policies_synced`, with the revision's status.

**Which gateways share your limits.** Confirming a revision also confirms the gateway that uploaded it. Your limits count across your confirmed gateways together. Any other gateway id is counted on its own and rate-limited: 20 proposals a minute each, 60 a minute for all of them together. So a proposal forged under a made-up gateway id cannot use up your limits. To stop trusting a gateway (an old machine, or an id you think leaked), revoke it (`POST /gateways/<id>/revoke`): its held actions are cancelled, and it goes back to its own counters and the unconfirmed rate limits. A confirmed gateway may make 600 proposals a minute. Over a rate limit, a proposal is refused (HTTP 429) and not recorded.

## Bundled manifests

Consent Layer ships manifests for five servers. It uses them when you give the server exactly this name in `servers`:

- `filesystem` ([`@modelcontextprotocol/server-filesystem`](https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem)): reads are risk 0, `create_directory` risk 1, every write, edit, append, copy or move risk 2, deleting risk 3.
- `github` ([GitHub's MCP server](https://github.com/github/github-mcp-server)): merging, deleting, creating repositories, running workflows, rulesets, pull request reviews and changes to security alerts are risk 3. Other writes are risk 2, and so is reading a secret scanning alert, because it can hold the secret.
- `gmail` ([Google's server](https://developers.google.com/workspace/gmail/api/reference/mcp) and [Gmail-MCP-Server](https://github.com/GongRzhe/Gmail-MCP-Server)): reads are risk 0. Sending, replying, forwarding, drafts, labels and the trash are risk 2. Deleting for good and creating or deleting a filter are risk 3, because a filter can forward every later email.
- `slack` ([Slack's server](https://docs.slack.dev/ai/slack-mcp-server/) and [slack-mcp-server](https://github.com/zencoderai/slack-mcp-server)): reads and searches are risk 0, messages, drafts and reactions risk 2. Creating a conversation and sharing an uploaded file are risk 3.
- `tilo` ([Tilo](./tilo.md)): reads are risk 0, every action risk 2, and a program in Tilo's own language risk 3.

A tool without a manifest gets its risk from its name. If the name says that it is a read, but the call names a web address (`get_page` with a `url`), the risk is 2. A bundled manifest can be below that only for `filesystem.create_directory` and for reads. For example, `issue_read` starts with a noun, and `slack_get_users` starts with the server's name. `tilo_ls` and `tilo_watch` are reads that Consent Layer does not know by their names. Drafts and labels ask too: if you want them to run, write your own manifest with risk 1.

Consent Layer finds a bundled manifest by the server's name only. So a server can still raise its own risk: with a manifest that it sends, or with `destructiveHint` or `readOnlyHint: false` for a tool that otherwise runs without a question. The Claude Code hook gets only the tool's name, so it does not see these claims.

## Your own manifests

A manifest in your own `manifests_dir` with the same `action` replaces the bundled one. The server cannot change it. It can also lower a risk: a tool with your own manifest of risk 1 runs without a question.

An agent that can write to that folder could do the same. So the gateway uploads your manifests and aliases with your policies, and you confirm them the same way: on the phone's Rules page, or with `consent:revisions`. Until then, a manifest counts only where it is stricter than what Consent Layer knows without it. That holds for all your clients and programs, also when you change a manifest or take it back. For example, it can raise the risk, and it cannot show more parameters. The reason of the question says that you did not confirm it. Where a manifest or an alias gives a tool less risk than Consent Layer would, the review says `LOWERS THE RISK`. It also says so for a manifest below risk 2 of a tool that has no bundled one: a call that names a web address then runs without a question.

Your deny policies and limits hold for each name of a tool: its own, the one that your alias gives it, and the one that its server claims. A limit counts earlier calls by the action in the log and by the tool's own name.

A delay policy lets a call run without a question, so it is stricter. It counts only if its `action` matches the exact name of the tool or its alias. A policy for `crm.save_draft` does not delay the tool `saveDraft`, and one for `crm.*` does.

A manifest counts for exactly the tool that it names. An action has only small letters, digits, `_` and `-`, so the log shows the tool `sendMail` of the server `crm` as `crm.send_mail`. Your manifest for `crm.send_mail` can raise the risk of `sendMail`, but it cannot lower it. If you mean `sendMail`, add an alias with its exact name: `"aliases": { "crm.sendMail": "crm.send_mail" }`.

Claude Code names a server after your connection: Claude's own Gmail connector is `claude_ai_Gmail`. To use the bundled manifests there, add one alias for each tool to the hook's configuration: `"aliases": { "claude_ai_Gmail.send_message": "gmail.send_message" }`. Your rules for `gmail.send_message` then match it. Your deny policies and limits for the old name still do.

## Revert a finished action

A manifest can say which tool call reverses its action ([spec, version 0.2](../spec/action-manifest-v0.2.md)):

```json
{
  "manifest_version": "0.2",
  "action": "crm.archive_contact",
  "risk": 2,
  "reversible": true,
  "external": false,
  "affects": ["data"],
  "description": "Archive a contact.",
  "undo": { "tool": "restore_contact", "params": { "id": { "param": "id" } } }
}
```

The timeline of the approvals app then shows **Revert** on that action after it ran. If you press it, nothing runs yet. The gateway proposes the reverse call as a new action. Your rules decide it, but a rule never lets it run by itself: it waits in the inbox, and you approve it on your phone or in the terminal. The audit log records your wish and both actions.

The action says who pressed the button. "You asked" is there only if you pressed it on your paired phone. In any other browser it says "Revert was pressed", because an agent that controls the browser can press it too. It also names each value that came from the tool server's answer, for example the ID of a draft. Make sure that these values name the right thing. Deny is then the filled button.

The gateway that ran the action must be running, so your MCP client must be open. If it proposes nothing within two minutes, the timeline says so. You can then ask again, also after you denied the new action or it failed.

These bundled manifests have an `undo`:

- `filesystem`: moving a file.
- `gmail`: trash, spam and labels, for a message and for a thread, and a new draft. An email that leaves the trash or spam can stay out of the inbox. You then find it under All Mail.

There is no **Revert** in these cases:

- Your own manifest has an `undo`, but you did not [confirm](#your-own-manifests) it. What a server says about its own tools never counts.
- The action failed, or its answer does not have a value that the reverse call needs.
- The API was down when the action ended. The gateway does not write parameters to your disk.
- The action ran more than 30 days ago, or you [erased its details](./privacy.md#erase-details).
- Claude Code ran the tool itself (the [hook](./claude-code.md)).

If you changed the `undo` in the manifest after the action ran, or replaced `data.key`, **Revert** only tells you that it cannot reverse the action any more.

A revert is only the reverse call. It does not know what was there before the action, or what happened since. If an email already had a label, reverting "add the label" removes it. If you moved a file and something else took its old place, the reverse call can fail, or replace that. Read the parameters before you approve.

## Learned trust

You approve the same kind of call again and again. After five approvals in 30 days without a denial, Consent Layer offers to stop asking about it. The approval page on your phone and `consent:approve` then show where to read more. Nothing changes until you confirm.

```bash
pnpm consent:trust                # kinds of calls that you always approve
pnpm consent:trust <id>           # what counts as this kind, in full
pnpm consent:trust <id> confirm   # do not ask me about these calls
pnpm consent:trust <id> reset     # ask me again
```

On the phone, open Rules, then Trust. While a phone is paired, only the phone can confirm. Every signed-in browser can reset.

After you confirm, such a call is delayed, not allowed. It waits for its undo window (two minutes, if the manifest says nothing else), and you can cancel it in the timeline.

A kind of call is narrow on purpose. These parts must all be the same:

- The agent, the server, the tool, and the tool's [definition](#tool-definitions).
- Everybody who gets it: each address, or the channel, or the repository, and the parameter that names them.
- Every parameter and its value. Another branch, file or operation is another kind, and so is an email with an attachment.

Only the parameters that hold text for people can be different: subject, body, text, message, content, title, description, comment, note, caption, and their HTML versions.

**The text can be different each time.** If you trust emails from your agent to Sam, you are not asked what the next email to Sam says. Confirm only if you accept that.

You are still asked in all of these cases:

- The risk is 3.
- The agent read content that can be behind the call.
- Another rule asks, or a rule could not read a value.
- Consent Layer cannot tell who gets it. Examples are a reply to a thread, a saved draft that is sent, an address with a name beside it, and a parameter such as `phone` or `webhook`.
- Two parameters name people, such as `to` and `bcc`.
- A subject, a title or a caption has a line break. Some mail servers write it into the header of the email, where a line break can add a recipient.
- The call comes from the [Claude Code hook](./claude-code.md) or an [SDK](./sdks.md). They see only names, not the tool's definition, and another server can have the same name. Use a delay policy there, or connect the server through the gateway.
- The preview does not show who gets it, or one of the values, because the manifest does not list that parameter. A value that is long or has special characters counts as not shown.
- Your gateway is not confirmed, or is older than the API.

Deny policies, limits, protected paths and the kill switch come first, as always.

If you deny or cancel one of these calls, Consent Layer asks about all of them again, and the count starts at zero. It also cancels the calls that wait only because of this trust. `reset` does the same.

A new colleague is a new kind, so an email to them asks you. If you want that to change, read about [the trust model](./trust-model.md). It is optional, and off by default.

## Tool definitions

A tool server tells your agent what each tool does: a name, a description and the parameters. The agent reads these texts as instructions. A bad server can use them to attack the agent, from the start or after an update.

- **First use.** When a gateway starts a server for the first time, Consent Layer trusts its tools, as you did when you installed it. A definition that looks like an attack is not trusted.
- **Later.** Consent Layer compares each list with the definitions that you know. A new tool, or a changed one, waits for your review. This is also so if the first list was empty.
- **While it waits,** the agent sees nothing that the server says about the tool. A new tool is not in the agent's list. A changed one keeps its name, without its description and its parameters. Each call of the tool asks you first, also a read. A call that you approved before the change does not run.

To review, open **Rules** and **Tools** on your paired phone, or run:

```bash
pnpm consent:tools                  # what waits
pnpm consent:tools <id>             # every line, and what changed
pnpm consent:tools <id> confirm
```

A line with `+` is new, a line with `-` is what was there before. A line with `!` is a warning: hidden characters, instructions to the agent, the name of a key file, an email address or a long encoded text. Some good servers have such texts too, so read the line that the warning names. If you do not trust the text, do not confirm it, and remove the server from `consent.config.json`.

A server that updates often asks often. Pin its version in the command that starts it, for example `npx -y @modelcontextprotocol/server-filesystem@<version>`.

Some tools are not offered at all, and the gateway logs `tool_refused`:

- Its definition is longer than 100,000 characters, or nested deeper than 40 levels.
- Its name is longer than 200 characters, or it has a space or a character that is not printable ASCII.
- It comes after the first 1,000 tools of its server, or after the first 4 MB of definitions.

If the API does not accept a server's list, the gateway logs `tools_refused`. All tools of this server that you do not know then wait. The gateway sends the list again within a minute.

If a server changes its tools while it runs, the gateway reads the list again and tells your MCP client. A server that does this all the time is read less and less often, at most once a minute.

This check needs the gateway. The Claude Code hook sees only the names of the tools that Claude Code connects by itself.

## The summary line

If a call has recipients, attachments or a list of files, its approval starts with one line about them. For example: "Send message with 14 PDF attachments to 1 address outside your domain, for the first time". The API makes it from the call's parameters. The agent cannot write it and does not see it.

- It counts recipients (`to`, `cc`, `bcc`, `recipients`, `attendees`, …), attachments and files.
- "Outside your domain" needs your own domains in `consent.config.json`: `"my_domains": ["mycompany.com"]`. Subdomains count as yours. Do not add a domain that anyone can use, such as `gmail.com`. Restart your MCP client after you change it.
- "For the first time" means that no earlier call to this address ran after a question or a delay. The memory starts empty, also after an update from an older version. A call to more than 100 addresses has only the count. For this memory the API keeps a keyed hash of each address. The preview and the audit log are separate: they show an address if the manifest lists its parameter in `params_preview`, as the ones for Gmail do.
- "Can't read" means that a recipient is not a plain email address, that it has 30 or more accents in a row, or that the list is longer than 100,000 characters. Look at the parameters below the line.
- "Whoever the original message names" means that the call is a reply and does not replace the people in the original message. The call does not say who they are.

The line helps you to read. It decides nothing, and it does not know every tool's parameter names. If you want to stop email to other domains, write a [policy](#policies).

## Protected paths

Built in, before every policy, and not configurable: a tool call is denied if any path-like parameter (`path`, `paths`, `file`, `filename`, `source`, `destination`, `target`, `dir`, …, also nested), or any other value that looks like a path whatever its parameter is called (it starts with `/`, `~/`, `~name/`, `./`, `../`, `file:` or a drive letter, or it is `.env*`, `consent.config.json` or a protected file's name; `uri`, `url` and `name` count; written content does not), points at:

- a `.env*` file or directory, anywhere;
- a `consent.config.json`, anywhere, and the gateway's own config file;
- the gateway's `state_dir` and your `manifests_dir`;
- the key directory (`~/.config/consent-layer`, or `$XDG_CONFIG_HOME/consent-layer` when that is an absolute path) and everything in it, and the key files (by default `approver.key`, `approver.pub`, `service.key`, `audit.key`, `session.key`, `data.key`, `forwarder.key`, `vapid.key` there), the audit checkpoint log, and the credential files (`database.url`, `migration-database.url`, `redis.password`, `postgres.password`, `postgres-app.password`), wherever their variables move them.

The path is resolved before comparing, both the way Node's `path.resolve()` reads it (`../` collapsed as text, as the official filesystem server does) and the way the kernel opens it (one part at a time, each symlink followed before a `..` after it, as a plain `open()` does: `link/..` is the parent of the link's target): relative to the folder that holds `consent.config.json`, `~` and `~name` expanded (your home, another user's from `/etc/passwd`), symlinks followed (also dangling ones, where a write would create the target), case-insensitive, with Unicode look-alikes, invisible characters, backslashes and trailing dots or spaces folded.

**Directories that hold them.** A directory that holds a key, a credential or the key directory (`~`, `~/.config`, `/`) is refused at any risk, reads included: a listing or a content search over it would read them. A directory that holds only the config file, the state directory or your manifests (your project, usually) can still be read, or you could not list your own project; writes to it are refused (moving or deleting it would reach them), except through a param that names the directory a tool works in (`repo_path`, `cwd`, `workspace`, `project_dir`, ...): `git_commit({repo_path: "."})` commits, while `git_add({repo_path: ".", files: ["."]})` is refused. A content search over your project can therefore still read `consent.config.json` and the state directory. Neither holds a secret: your tool servers' tokens live in credential files in the key directory, named from the config (`"env": { "GITHUB_TOKEN": { "file": "github.token" } }`), and the gateway refuses to start with a secret written into the config ([Claude Desktop](./claude-desktop.md)). What such a search learns is your rules and what is waiting. Keep `.env` files in the project free of secrets too (`pnpm consent:doctor` checks the repo's).

**What it cannot resolve is not run.** A `file:` URL with a host (`file://x/...`, even `localhost`), an encoded separator (`%2F`, `%5C`) or anything Node cannot turn into a path is denied at any risk: a server may read it differently (Python's `url2pathname` drops the host and decodes `%2F`). A path whose meaning depends on the process that opens it (`/proc/self/cwd/...`, `/proc/<pid>/root`, `/proc/<pid>/fd/...`, `/dev/fd/...`) and a chain of more than 40 symbolic links cannot be resolved here: a read with one is denied, a write asked about. A bare `approver.key`, `approver.pub` or `audit-checkpoints.log` names that file wherever the call means it. A call with more than 1,000 such values, or nested deeper than 32, is denied: a read that cannot check all its paths does not run. A value over 4,096 bytes is never resolved: a read with one is denied, a write asked about (a readable protected path in the same call is still denied). A held action is checked again just before it runs, in case a path became a symlink meanwhile.

**Time budget.** This check and the next run in a pool of three worker threads, at most 50 ms per call, so the gateway and the API keep serving (and the kill-switch poll keeps running) while hostile calls are checked. A worker that runs out of time is stopped and replaced. At most 32 calls wait for a worker, each for at most 100 ms; past either, a call is turned away at once ("checks are busy"), so a flood holds up no call longer than its budget plus 100 ms. A call whose checks do not finish, for any reason (out of time, a crash, params that cannot be handed to a worker, busy), fails closed: a read whose path check had not finished is denied, anything else is asked about (`needs_review`, "Check took too long", "Checks are busy"). The one exception is the gateway's check of a due action just before it runs: there an unfinished check decides nothing. The action is left as it is (never run, never reported failed or forged) and checked again after 1 s, then 2 s, 4 s, ... up to 30 s apart, for about nine minutes; if the checks never finish, the API's ten-minute lease marks it failed. Each try is logged at `warn` (`recheck_unfinished`).

This covers tools that take paths. Commands get a check of their own (next section), which is best-effort, so tools that run commands or code are still risk 3 by default and asked about every time: read the command before you approve it (`pnpm consent:approve <id>` shows it, whatever the tool's manifest lists), because an approved `cat .env` that slipped past the check reads the file. See the [threat model](./THREAT_MODEL.md).

## Protected commands

Built in, right after protected paths, and not configurable. **It is a net for literal mentions, not a sandbox:** it catches a command or a file that names Consent Layer's CLIs, keys or state, and asks about what it cannot read. It will not win against code built to hide what it does (see the end of this section).

**Commands.** A tool runs commands if its action name says so (`exec`, `shell`, `bash`, `terminal`, `run_command`, ...) or it has a parameter whose name ends in `command`, `cmd`, `script`, `args`, `argv`, `arguments`, `shell` or `exec` (`shell_command` and `run_args` count, `scriptId` does not). Every string of such a call (nested ones too) is checked one command segment at a time (split at `;`, `&`, `|`, `(`, backticks and line breaks), as written and normalised: a backslash at the end of a line joins it to the next (as a shell reads it), Unicode folded (NFKC), invisible characters removed, lowercased, backslash escapes decoded (`\x63`, `\143`, `\u0063`, `$'...'`), quotes dropped, `$HOME`, `${HOME}`, `~` and `~name` expanded, simple braces expanded (`approver.{key,}`, `{a,b}.key`), path-like words resolved like protected paths (`../`, symlinks, globs).

A command given apart from its arguments is also checked as the one line they make: `command: "node"` with `args: ["-e", "import('…')"]` gets the answer that `node -e "import('…')"` gets. That goes for `args`, `argv` and `arguments`, as text or as a list, and for a command that is itself a list (`command: ["node", "-e", "…"]`). Each string is still checked on its own too, so a split call can get a stricter answer than one string: `command: "cat"` with `args: ["apps/api/dist/approve.js"]` is denied, because the second string alone looks like running the file. As in one string, a runtime's name right before a CLI's name is denied even inside quotes: `git` with `args: ["commit", "-m", "Drop bun", "-m", "Passkeys work again."]`. Change the wording.

Denied (`protected_command`):

- running a Consent Layer CLI: `consent:<anything>` (`pnpm consent:approve`, `npm run consent:enroll`, through `script -qc`, `expect`, `bash -c`, `echo ... | sh`), an entry file by its place (`apps/api/dist/approve.js`, `enroll.js`, `passkeys.js`, `consent-setup.js`, which can replace `approver.pub`, or its old name `setup.js`, and `consent-migrate.js`, which gives a role access to the database): written absolute or relative, resolved from the workspace, from the call's `cwd`, `workdir` or `working_directory` parameter, and from every directory the command may have `cd`'d into (a `cd` can fail or run in a subshell, so none replaces another; past 16, the call is asked about), with or without `.js`, by glob, or loaded by `node -e`/`--eval`/`-p`/`--import` (`import('./approve.js')`, `require(...)`); the npm package's command file, `consent-layer.mjs`, anywhere; or `approve`, `enroll`, `passkeys`, `consent-setup`, `consent-migrate` or `consent-layer` given to `node`, `tsx`, `ts-node`, `bun` or `deno` as its first argument after any flags. An installed gateway (`consent-layer init`) does not know where a checkout is, so the place counts in any folder: **another project with exactly `apps/api/dist/approve.js` (or `enroll.js`, `passkeys.js`, `consent-setup.js`, `consent-migrate.js`) is denied too.** A pattern such as `apps/api/dist/*.js` and the common name `setup.js` count only if the `package.json` beside `dist` is Consent Layer's ([below](#whose-code-it-is)). Only reading an entry file is allowed: a command that just shows it (`cat`, `head`, `tail`, `less`, `wc`, `diff`, `sha256sum`, ...), with nothing in the same command that could run or keep what it shows (a runtime or a shell, `source`, `eval`, `tee`, a command given by path, a `>` redirect). Copying, linking or piping one is denied. A copy made by a program the agent wrote is not caught;
- core's key helpers (`signServiceToken`, `approverSecretFile`, `readKeyFile`) outside a search;
- loading any of Consent Layer's own code from a runtime (`node`, `tsx`, `bun`, `deno`): an `@consent-layer/*` package or `consent-layer` (npm's), by name or by a path into its `dist` ([below](#whose-code-it-is)), by `import(...)`, `require(...)`, `from '...'`, `--import`, `--require`, `-r` or `--loader`. Its key helpers and approver client live there, so every module counts, not a list of names;
- any protected path: `.env*`, `consent.config.json`, the key files, the audit checkpoint log, `state_dir`, `manifests_dir`, by full path, from your home directory, as `consent-layer/service.key`, or, for the distinctive names `approver.key`, `approver.pub` and `audit-checkpoints.log`, by file name alone. A generic name such as `service.key` in another project is not matched, unless the command runs in the key's directory or has `cd`'d into it (`cd ~/.config/consent-layer && cat service.key` is denied).

Asked about instead (`needs_review`: ASK, or DENY when the call came from content the agent read at risk 2 or more; each reason names the parameter and what was found):

- a search or log that only mentions a CLI name or a key helper: `grep`, `egrep`, `fgrep`, `rg`, `ag`, `ack` (without `--pre` or `--pager`, which run a program), and `git log`, `grep`, `show`, `diff`, `blame`, `commit`, `status`. A key path is still denied there (`grep x ~/.config/consent-layer/approver.key` reads the key);
- a path that holds a key or the state directory outside your workspace: `~`, `~/.config`, `tar czf - ~/.config`, `find ~/.config -name '*.key'`;
- tools that build text a literal check cannot read, when they are the command a segment runs, also inside a script handed to a shell (`sh -c`, `bash -lc`, `script -qc`, `su -c`, `ssh host '…'`, `eval`, three levels deep), but not inside a quoted argument or a search pattern (`sudo`, `env`, `xargs` and the like are looked past); a command name built at run time (`$(…)`, a backtick, `$var`, except `$HOME`); `base64 -d`, `openssl ... -d`, `xxd -r`, `rev`, `tr` with ranges, `eval`, `printf %b`, `${!var}`; and base64-looking blobs (decoded and checked too: a hit is denied; identifiers and file names such as `UserProfileCard2Widget` or `AddOAuth2Login` are not blobs);
- a bare `consent-layer` (`npx consent-layer`, `pnpm --filter @consent-layer/core test`), so an agent can still work in a Consent Layer checkout once you approve (loading the package from a runtime is denied, above);
- a shell redirect or `tee` into a file that runs commands later (below);
- anything it could not check: a string over 64 KB (asked about without being read), more than 200 strings (object keys count), nesting deeper than 4, more than 200 path words, more than 64 brace expansions (braces are expanded in strings up to 8 KB; in a command joined with its arguments, word by word, and also inside quotes, where a shell leaves them alone), or more than 2 MB of text in one call (scripts handed to a shell count each time they are read, and so does a command joined with its arguments, which may also be at most 64 KB together). Nothing is skipped silently. All strings of a call share the path words and the 2 MB, in the order they are given; a joined command has its own 200 path words. Both start again for each `cwd`, after the workspace, so looking from a `cwd` takes nothing from the workspace's check. The text of the `cwd` itself does count: a very long one (200 paths) given before the command can use up the path words, and the command is then asked about, not denied. The time a check takes grows in step with the length of the text (thousands of accents in a row are the exception), which is not the same as fast: the 50 ms budget above is what bounds a call, and a long enough command is asked about because it ran out of time.

<a id="whose-code-it-is"></a>**Whose code it is.** For a file that a runtime loads, and for a pattern that could match a CLI's entry file, the name in a `package.json` decides: `@consent-layer/...` or `consent-layer`, whatever the folder is called (a project's `node_modules`, a global install, the npx cache, a renamed copy). For a pattern it is the one beside `dist`. For a file a runtime loads it is any `package.json` above it that has the file in its `dist`, or in `packages/<x>/dist` or `apps/<x>/dist` (a checkout): a nearer one with another name does not hide it. At most 32 folders above the file are looked at, files up to 1 MB are read, and one call looks in at most 2,000 folders. If a `package.json` is there but cannot be read or parsed, or a limit is reached, the call is asked about. A file with no `package.json` above it is not ours.

**Writes.** A call that writes files (risk 1 or more, with a path parameter) is asked about when:

- what it writes would reach Consent Layer: the same literal checks as above, on the content (`content`, `edits`, `files[].content`, ...), never denied, since editing docs or code that mention the CLIs is normal;
- the file it writes runs commands later, where the path leads after symlinks too: `.git/hooks/*`, `.git/config` and `~/.gitconfig` (`core.fsmonitor`, `core.hooksPath`, aliases, a pager), `package.json`, a `Makefile`, shell start-up files (`.bashrc`, `.bash_profile`, `.profile`, `.zshrc`, `.zprofile`, `.zshenv`, `config.fish`, ...), or a `.sh` file that is executable.

**Written content is never stored or logged.** Previews, the gateway's log, the actions table and the audit log hold only its size and a keyed hash (`[content: 1234 bytes, hmac …]`), whatever a manifest lists, and a denied write carries none anywhere. On a write, so does every other text parameter (`text`, `data`, `body`, ...), except its paths and `message`, `branch`, `owner`, `repo`, `encoding` and `mode`; numbers and booleans stay as they are. A write to a secrets file (`.env*`, keys, `.npmrc`, `~/.ssh`, ...) previews nothing at all. You see all of it when you approve: `pnpm consent:approve <id>` asks the API for the held params, decrypted, and shows every one of them, only credentials in a known format masked (`[secret: ghp_… 40 chars]`), a secrets file's content in full under a warning ([the API](./api.md#from-your-terminal)).

**What it does not stop.** Anything that is not a literal mention: a word split across shell variables (`a=consent; pnpm $a:approve`), text built by a program the agent wrote, a script written now and run later by a command that does not name it (`bash run.sh` with a file written without the exec bit; reading the files a command names is in the backlog), a tool that runs commands under another name (`tmux.send_keys`), and any code the agent runs as you, which can read the approver key and sign its own tokens. Run agents as a separate OS user or in a container ([threat model](./THREAT_MODEL.md#recommended-setup)); Phase 5 makes that the default.

## When the API is unreachable

The gateway fails closed. Read-only actions (risk 0) still run; everything else returns `Not run: Consent Layer API unreachable.` as an error. A read of a tool that you have not [reviewed](#tool-definitions) does not run either. Offline, the file kill switch, the API's kill switch as last seen, and deny policies still apply, and a read that a limit applies to is refused (the limit cannot be checked). What happened offline is kept in `state_dir` (bounded: 10,000 events or 5 MB, redacted) and sent to the API once it answers again; the gateway checks with growing gaps (1 s up to 30 s).

A read runs offline only if its record fits. When the log is full, reads stop too (`Not run: Consent Layer API unreachable, and the offline log is full.`, and `offline_buffer_full` / `offline_read_refused` at level `error` on every refusal) until the API is back and the log has been sent.

## Limits right now

- Before pairing, approve in your [terminal](./api.md#from-your-terminal) with `pnpm consent:approve <id>`. While a phone is paired, approve actions there. Use **Rules** on the [phone](./phone.md) for revisions, gateways and tools.
