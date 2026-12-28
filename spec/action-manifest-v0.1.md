# Action Manifest v0.1

**Status:** draft · **Schema:** [`action-manifest.schema.json`](./action-manifest.schema.json) (JSON Schema 2020-12) · **License:** MIT

An Action Manifest declares what one agent-callable action does and how risky it is, so a gateway can decide ALLOW / DELAY / ASK / DENY without guessing. A manifest is a claim, not a guarantee: the gateway treats it as input to policy, and the trust rules below limit who may make which claims.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

## 1. Fields

| Field              | Type                    | Required | Meaning                                                                                                                                                                                         |
| ------------------ | ----------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest_version` | `"0.1"`                 | no       | Spec version. Absent means `"0.1"`.                                                                                                                                                             |
| `action`           | string                  | yes      | Namespaced id, lowercase, at least two dot-separated segments: `gmail.send`. Pattern `^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$`, max 128 chars.                                                  |
| `risk`             | integer 0–3             | yes      | Risk tier (section 2).                                                                                                                                                                          |
| `reversible`       | boolean                 | yes      | `true` only if the effect can be fully undone after execution, including its effect on other people. A sent message that can be deleted is **not** reversible: people may already have seen it. |
| `undo_window_sec`  | integer 0–86400         | no       | How long to hold the action when the decision is DELAY. Gateways default to 120.                                                                                                                |
| `external`         | boolean                 | yes      | `true` if the effect reaches or is visible to anyone other than the user.                                                                                                                       |
| `affects`          | array, unique           | yes      | Any of `"money"`, `"data"`, `"people"`, `"access"`: what can be harmed if the action is wrong. May be empty.                                                                                    |
| `params_preview`   | array of string, unique | no       | Top-level parameter names safe to show in approval previews and logs. Every other parameter is redacted. Absent means none. Never list message bodies, tokens or secrets.                       |
| `description`      | string, 1–500 chars     | yes      | One plain-English sentence shown to the user.                                                                                                                                                   |

No other fields are allowed. A manifest with an unknown field is invalid, so typos fail loudly instead of being ignored.

## 2. Risk tiers

| Tier | Meaning                                        | Examples                                                                                |
| ---- | ---------------------------------------------- | --------------------------------------------------------------------------------------- |
| `0`  | Read: no side effects                          | read inbox, list files, search issues                                                   |
| `1`  | Draft / local: side effects only the user sees | create a draft, write to a scratch file                                                 |
| `2`  | Write / send / post                            | send an email, post to Slack, create an issue                                           |
| `3`  | Delete / pay / share / permission change       | delete a file, make a payment, share a doc, add a collaborator, merge a PR (can deploy) |

Pick the highest tier that applies. When unsure, pick the higher one.

## 3. Examples

The six reference manifests live in [`examples/`](./examples) and are validated against the schema in CI.

| Action                  | Risk | Reversible | External | Affects      | Preview params                         |
| ----------------------- | ---- | ---------- | -------- | ------------ | -------------------------------------- |
| `gmail.read`            | 0    | yes        | no       | data         | query, max_results                     |
| `gmail.send`            | 2    | no         | yes      | people, data | to, cc, bcc, subject                   |
| `slack.post_message`    | 2    | no         | yes      | people, data | channel, thread_ts                     |
| `github.merge_pr`       | 3    | no         | yes      | data, access | owner, repo, pull_number, merge_method |
| `fs.delete`             | 3    | no         | no       | data         | path                                   |
| `stripe.create_payment` | 3    | no         | yes      | money        | amount, currency, customer             |

`github.merge_pr` is risk 3 although merging is a write: a merge can trigger deploys and change what runs with production credentials (hence `access`), and a revert is a new commit, not an undo.

```json
{
  "action": "gmail.send",
  "risk": 2,
  "reversible": false,
  "undo_window_sec": 120,
  "external": true,
  "affects": ["people", "data"],
  "params_preview": ["to", "cc", "bcc", "subject"],
  "description": "Send an email from your Gmail account."
}
```

## 4. Embedding a manifest in an MCP server

MCP's `annotations` object is a fixed set of hints (`readOnlyHint`, `destructiveHint`, …); `_meta` is MCP's extension point for custom data. An MCP server therefore embeds the manifest under the `_meta` key `consent-layer/manifest` of each tool it returns from `tools/list`:

```json
{
  "name": "send_email",
  "description": "Send an email",
  "inputSchema": {
    "type": "object",
    "properties": { "to": { "type": "string" } }
  },
  "annotations": { "destructiveHint": false, "openWorldHint": true },
  "_meta": {
    "consent-layer/manifest": {
      "action": "gmail.send",
      "risk": 2,
      "reversible": false,
      "external": true,
      "affects": ["people", "data"],
      "params_preview": ["to", "subject"],
      "description": "Send an email from your Gmail account."
    }
  }
}
```

The `_meta` key may change to a reverse-DNS form once the project domain is final; gateways SHOULD accept both during 0.x.

### Trust rules

Manifests come from two levels of trust:

| Source                                                                   | Trust                                                                                                          | How the gateway uses it                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **User-local** (manifests directory, section 6)                          | Authoritative: the user wrote or chose it                                                                      | Used as-is. It MAY set any risk, including lower than name inference (section 5) would give. Embedded manifests and MCP hints for that tool are ignored. An agent may be able to write to the directory, so a gateway SHOULD let the user confirm these files first. |
| **Server-embedded** (`_meta`) and **standard MCP hints** (`annotations`) | Untrusted: the server is describing itself, and a malicious or buggy server could call a dangerous tool risk 0 | MAY only RAISE risk above what fallback inference gives.                                                                                                                                                                                                             |

Without a user-local manifest, the gateway starts from fallback inference and applies the server's claims:

- **Embedded manifest:** risk is the higher of the embedded and inferred risk. `external` is true if either says so, `reversible` only if both do, and `affects` is the union. `undo_window_sec` is used only if it is longer than the gateway default (120 s); a server may lengthen the undo window, never shorten it. `params_preview` is ignored: only user-local manifests can un-redact parameters. `description` is shown labelled as unverified and naming the server. The gateway builds the result field by field; no other embedded field is passed through.
- **Embedded `action`** is kept only if it starts with `<server>.`, where `<server>` is the name the user gave the server in the gateway config. Otherwise the gateway uses `<server>.<tool>`. This stops a server from posing as another service to match that service's policies.
- **Invalid embedded manifest**, including one with an unsupported `manifest_version`: ignored. Inference and MCP hints still apply. (A user-local file with an unsupported version rejects the whole directory instead; section 6.)
- **MCP hints:** an explicit `destructiveHint: true` raises risk to 3. No other hint changes anything: `readOnlyHint` could only lower risk, inferred manifests already assume `external: true`, and MCP's defaults for absent hints are not applied.

## 5. Fallback when no manifest exists

The gateway infers a manifest from the tool name, erring towards asking.

**Tokenize** the tool name:

1. Split on every character that is not a letter or digit (`_`, `-`, `.`, `/`, spaces). This covers snake_case and kebab-case.
2. Split camelCase before an uppercase letter that follows a lowercase letter or digit (`deleteFile` → `delete`, `File`), and before the last capital of an acronym that is followed by a lowercase letter (`HTMLParser` → `HTML`, `Parser`).
3. Lowercase every token.

**Match whole tokens, never raw substrings.** A list entry ending in `*` matches any token that starts with it (`payment*` matches `payment` and `payments`). Every other entry must equal the token (`pay` matches `pay`, not `payload`).

1. If the name says it runs commands or code → **risk 3**: a token matches `exec* shell* bash zsh sh fish powershell pwsh cmd terminal* eval* subprocess* spawn*`, or a token is `run`, `invoke` or `launch` and another matches `command* cmd* script* code program*` (`run_command`, `run_script`). This also applies when the **server** name says so (a server named `terminal` or `shell`) and to the `action` of a server-embedded manifest (`tools.shell_run`). A shell can do anything the user can; only a user-local manifest may lower it.
2. If any token matches `delete* remove* destroy* drop purge* wipe* erase* truncate* pay payment* payout* charge* refund* transfer* share* invite* grant* revoke* permission* merge*` → **risk 3**.
3. Otherwise, if the **first** token is one of `get list read search find query describe view lookup count` **and no other token is a write verb** → **risk 0**. Write verbs (whole tokens): `send post reply forward publish submit upload push commit deploy create add insert append write save set put patch update upsert edit modify change replace rename move copy fork archive restore import sync apply run rerun execute exec trigger dispatch install start stop restart cancel reset enable disable approve reject accept decline assign close lock unlock mark schedule book order buy sign follow subscribe unsubscribe star unstar mute block ban`. Some are also nouns (`get_commit`); that costs a prompt, never a missed one.
4. Otherwise → **risk 2**.

| Tool name            | Tokens               | Risk                                        |
| -------------------- | -------------------- | ------------------------------------------- |
| `deleteFile`         | delete, file         | 3                                           |
| `merge_pull_request` | merge, pull, request | 3                                           |
| `list-payments`      | list, payments       | 3 (a false positive that costs one prompt)  |
| `get_payload`        | get, payload         | 0 (`payload` is not `pay`)                  |
| `undeleteFile`       | undelete, file       | 2 (`undelete` does not start with `delete`) |
| `listMessages`       | list, messages       | 0                                           |
| `send_email`         | send, email          | 2                                           |
| `search_and_replace` | search, and, replace | 2 (`replace` is a write verb)               |
| `list_then_send`     | list, then, send     | 2                                           |
| `get_and_delete`     | get, and, delete     | 3                                           |
| `list_posts`         | list, posts          | 0 (`posts` is not `post`)                   |
| `run_command`        | run, command         | 3 (runs commands)                           |
| `browser_evaluate`   | browser, evaluate    | 3 (`evaluate` runs code)                    |
| `get_shell_history`  | get, shell, history  | 3 (a read verb does not make a shell safe)  |
| `list_commands`      | list, commands       | 0 (nothing runs)                            |

**Reads that name a web address.** A tool that is risk 0 only by its name is risk 2 for a call that names a web address: a parameter holds `http:` or `https:`, or its name has a word such as `url`, `uri`, `link`, `domain`, `host` or `endpoint` (a `file:` address does not count). `get_page` can carry data out in the address, just like `fetch`.

Inferred manifests use `action: "<server>.<tool>"`, `reversible: false`, `external: true`, `affects: ["data"]`, no `params_preview` (all parameters redacted), and a description saying the risk was inferred. Decision reasons SHOULD say when a manifest was inferred.

Verbs that take a URL (`fetch`, `browse`, `open`, `navigate`) are deliberately not in the read list: a "read" that sends parameters to an arbitrary server can leak data.

## 6. Manifests directory

A gateway loads local manifests from a directory of `*.json` files (non-recursive; other files are ignored). Each file holds one manifest or an array of manifests. The gateway MUST refuse to start if any file is invalid JSON, any manifest is invalid (including an unsupported `manifest_version`), or two manifests declare the same `action`. Skipping a bad file would silently fall back to inferred risk, which may be lower than what the file declared.

## 7. Versioning

- `manifest_version` is `MAJOR.MINOR`. Each version has its own schema file.
- **Before 1.0**, any minor version may make breaking changes; they are listed in the changelog.
- **From 1.0**, a minor version only adds optional fields and never changes the meaning of existing fields or risk tiers. Breaking changes need a new major version.
- A gateway MUST NOT guess at a `manifest_version` it does not support. In a user-local file it rejects the whole manifests directory (section 6). In a server-embedded manifest it ignores the manifest and uses fallback inference plus MCP hints (section 4).

## 8. Security considerations

- The risk tier is input to policy, not a guarantee. Users' deny rules, blast-radius limits and provenance checks apply on top.
- Tiers 0 and 1 are typically auto-allowed. Do not declare an action risk 0 if its parameters reach a third party (a URL fetch can carry secrets in its query string).
- `params_preview` decides what appears in logs and approval screens. Keep it to identifiers (recipients, channel, path, amount), never bodies or credentials. As a backstop for mistakes in local manifests, gateways SHOULD always redact parameters whose names look like credentials (`token`, `password`, `secret`, `key`, `authorization`, `cookie`), whatever `params_preview` says.
- Name inference is a heuristic. Ship a manifest for any tool that matters.
