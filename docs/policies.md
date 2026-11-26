# Policies, limits and the kill switch

The gateway decides every tool call before it runs: **ALLOW**, **DELAY**, **ASK** or **DENY**. Each decision comes with a plain-English reason, which appears in the log (`decision`, `reason`, `rule_id`) and in what the agent is told.

## How a decision is made

Rules run in this order; the first that applies wins.

| #   | Rule                                                                                         | Result                                                | `rule_id`      |
| --- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------- | -------------- |
| 1   | `kill_switch` is on                                                                          | DENY                                                  | `kill_switch`  |
| 2   | A `deny` policy matches                                                                      | DENY                                                  | `policy:<id>`  |
| 3   | A limit would be exceeded                                                                    | DENY                                                  | `limit:<id>`   |
| 4   | The call may come from content the agent read (an email, a web page), and the risk is 2 or 3 | ASK (DENY at risk 3, or if a value could not be read) | `provenance`   |
| 5   | A `delay` policy matches, the risk is 0–2, and every value could be read                     | DELAY                                                 | `policy:<id>`  |
| 6   | A rule could not read a value it needed (`"1.5k"`, an object without an address)             | ASK                                                   | `needs_review` |
| 7   | Risk tier: 0 or 1                                                                            | ALLOW                                                 | `risk_tier`    |
|     | Risk tier: 2 or 3                                                                            | ASK                                                   | `risk_tier`    |
| –   | Anything goes wrong while deciding                                                           | ASK                                                   | `fail_closed`  |

Risk comes from the tool's [Action Manifest](../spec/action-manifest-v0.1.md): your own manifests, the gateway's bundled ones, the server's own (which can only raise risk), or, failing those, the tool's name. Rule 4 relies on [provenance tracking](./provenance.md).

**What the agent is told**

- DENY: an error result, `Blocked by Consent Layer: <reason>`.
- ASK / DELAY: a normal result starting `Not run yet.`, with the action id and the reason. Calling the same tool again with the same arguments returns the same action instead of a new one.

> **Until P1.4**, ASK and DELAY actions are held and never run: approving and the undo-window queue arrive with the API.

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

| Field    | Meaning                                                                                               |
| -------- | ----------------------------------------------------------------------------------------------------- |
| `id`     | Lowercase letters, digits, `_` and `-`. Unique.                                                       |
| `effect` | `deny`: block. `delay`: run after the undo window instead of asking. A delay never applies to risk 3. |
| `action` | Action id or glob.                                                                                    |
| `when`   | Conditions; all must hold. Leave it out to match every call to the action.                            |
| `reason` | Optional text shown instead of the default reason.                                                    |

Conditions are `{ "param", "op", "value" }` on a top-level tool parameter:

- Text: `equals`, `contains`, `starts_with`, `ends_with` and their `not_` forms.
- Numbers: `gt`, `gte`, `lt`, `lte` (the value must be a number).

**Text is normalised before matching:** lowercased, trimmed, Unicode-normalised (NFKC) and stripped of zero-width characters, and an address is taken out of `Bob <x@evil.com>`, `"x@evil.com"` or `mailto:x@evil.com`. A deny rule on `x@evil.com` therefore also catches `X@EVIL.COM` and `Bob <x@evil.com>`. A recipient object such as `{ "email": "x@evil.com", "name": "Bob" }` is judged by the addresses inside it. Addresses are found under any key, including `email`, `address`, `emailAddress`, `value` and Microsoft Graph's `{ "emailAddress": { "address": ... } }`. Any other value that is not text (an object without an address, `true`, `null`) cannot be read: see below.

**Lists.** A parameter can hold several values: an array, or a string separated by `,`, `;` or line breaks (`"a@x.com, Bob <b@y.com>"`). Commas inside a quoted name (`"Smith, Bob" <bob@x.com>`) do not split it. Several addresses run together without a separator (`"x@evil.com me@company.com"`) count as several values, and an unclosed quote or bracket falls back to splitting on every separator. A **deny** condition holds if **any** value matches, so one outside recipient is enough to block. A **delay** condition holds only if **every** value matches, so one outside recipient means you are asked. A missing parameter never matches.

**Numbers in the call** may be written `1500`, `"1,500"`, `"$1500"`, `"1500 USD"` or `"USD 1,500.50"` (common currency symbols and codes). Anything else (`"1.5k"`, `"1.500,00"`, `"lots"`) cannot be read.

**Values a rule cannot read** are never allowed and never silently denied: the call is **asked about** (`needs_review`, reason "Couldn't read amount, needs your review."), and a delay does not apply. Rules that come before still win for their own reason: the kill switch, a deny policy matched by a readable value, or a limit. A call that may come from content the agent read, at risk 2 or 3, is denied instead.

### Limits

| Kind  | Fields                                 | Denies when                                                                  |
| ----- | -------------------------------------- | ---------------------------------------------------------------------------- |
| Count | `max`, `per` (`minute`, `hour`, `day`) | `max` matching actions in the window already ran or are waiting              |
| Sum   | `max`, `per`, `sum` (a parameter name) | the parameter's total in the window, including this call, would exceed `max` |
| Items | `max`, `items` (parameter names)       | this call has more than `max` values across those parameters                 |

Windows are rolling. Actions waiting for approval (ASK) or staged behind an undo window (DELAY) count as well as those that ran, so an agent cannot queue past a limit; a retried identical call is not counted twice. If a sum limit's parameter is missing, unreadable or negative, the call needs your review (ASK).

### Kill switch

`"kill_switch": true` denies every call, reads included. The gateway watches `consent.config.json` and applies a change to `kill_switch` within about a second, without a restart, logging `kill_switch_changed`. Other changes to the file need a restart (`config_change_ignored` is logged).

If the file becomes invalid or is deleted, the gateway keeps its last valid configuration but **forces the kill switch on** and logs `config_invalid` (level `error`). It follows the file's `kill_switch` again once the file is valid (`config_valid_again`).

## Bundled manifests

The gateway ships manifests for two official servers, used when you give them these names in `servers`:

- `filesystem` ([`@modelcontextprotocol/server-filesystem`](https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem)): reads are risk 0, `create_directory` risk 1, every write, edit, append, copy or move risk 2.
- `github` ([GitHub's MCP server](https://github.com/github/github-mcp-server)): merging, deleting, creating repositories, rulesets and pull request reviews are risk 3; other writes risk 2. Tools without a bundled manifest (most reads) fall back to name inference.

A manifest in your own `manifests_dir` with the same `action` replaces the bundled one.

## Limits right now

- Limit counters and held actions live in memory and reset when the gateway restarts.
- A held action keeps counting towards limits until P1.4 can cancel, deny or expire it.
