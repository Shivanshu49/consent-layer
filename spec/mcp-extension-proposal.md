# Proposal: Action Manifests as an MCP extension

**Status:** a draft in this repository. Nobody submitted it to the Model Context Protocol (MCP) project. **License:** MIT

This document has the form of a Specification Enhancement Proposal (SEP) of the type "Extensions Track". [What is missing](#what-is-missing-before-somebody-can-submit-it) is at the end. The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

| Field     | Value                                               |
| --------- | --------------------------------------------------- |
| SEP       | none                                                |
| Title     | Action Manifests: what a tool call does, for people |
| Status    | not submitted                                       |
| Type      | Extensions Track                                    |
| Created   | 2026-12-29                                          |
| Author(s) | Consent Layer                                       |
| Sponsor   | none (seeking sponsor)                              |
| PR        | none                                                |

## Abstract

Before a person approves the tool call of an agent, a client must tell them what the call does. Today it has the name of the tool, a text that was written for a model, and four hints. This extension adds an Action Manifest to a tool: a stable name for the action, a risk from 0 to 3, whether it can be undone and how, whom it affects, and which parameters matter for the decision. A server puts it into the `_meta` of the tool. A second part lets people other than the server's author publish manifests and revocations as a signed list. The main rule of the extension is about trust: what a server says about itself can make a client stricter, never looser.

## Motivation

A client that asks about each call trains its user to press "yes". A client that never asks lets an injected instruction send email. Between these two, a client needs to know the difference between "list my files" and "send this file to a stranger".

`ToolAnnotations` gives part of the answer. It has `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint`. Three things are missing for an approval:

1. **A decision has more than two levels.** "Add a label" and "send an email" both have side effects. A client can delay the first one and must ask about the second.
2. **The person needs words.** The description of a tool is an instruction for a model. An approval needs one sentence about the effect, and the two or three parameters that matter, such as the recipient.
3. **Undo.** "Can be undone" is useful only if the client also knows the call that does it.

The specification says that clients must consider annotations untrusted unless they come from trusted servers. That is right, and it leaves a question open: what can a client do with a claim that it does not trust? This proposal has an answer: the claim counts if it makes the client stricter.

### The questions for a new annotation

The MCP project published [five questions](https://blog.modelcontextprotocol.io/posts/2026-03-16-tool-annotations/) for proposals like this one.

| Question                                | Answer                                                                                                                                                                           |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What client behavior does it enable?    | Run, delay with a time to stop it, or ask. A readable approval. A button that reverts a finished action.                                                                         |
| Does it need trust to be useful?        | No. A claim that raises the risk is useful from any server. A claim that lowers it counts only from the user.                                                                    |
| Could `_meta` handle it instead?        | Yes. This extension is a `_meta` key with a schema and rules. It needs no change of the core protocol.                                                                           |
| Does it help reason about combinations? | A little. `external` and `affects` say if data can leave. The extension does not say what is safe together. A client must also look at where the parameters of a call come from. |
| Is it a hint or a contract?             | From a server, a hint. From the user or from reviewers that the user chose, a rule of the client.                                                                                |

## Specification

### 1. Identifier

`dev.consent-layer/action-manifest` in this draft. The part before the slash MUST be a domain that the author of the extension owns, in reverse. This one is a placeholder. If the MCP project accepts the extension, it becomes `io.modelcontextprotocol/action-manifest`.

### 2. Negotiation

A client declares support with each request, in `_meta["io.modelcontextprotocol/clientCapabilities"].extensions`. A server declares it in `capabilities.extensions` of its answer to `server/discover`. With protocol version 2025-11-25 and older, both use `capabilities.extensions` in `initialize`. The value is an object with the versions of the manifest that the side knows:

```json
{ "dev.consent-layer/action-manifest": { "versions": ["0.1", "0.2"] } }
```

- A server MAY send manifests to a client that did not declare support. A client that does not know the key ignores it.
- A client MUST work with a server that does not declare support. It then uses the name of the tool and its annotations.
- A server MUST NOT refuse a call because a client does not know this extension.

### 3. The manifest of a tool

A tool in the result of `tools/list` MAY have the key in its `_meta`:

```json
{
  "name": "send_email",
  "description": "Send an email",
  "inputSchema": {
    "type": "object",
    "properties": { "to": { "type": "string" } }
  },
  "_meta": {
    "dev.consent-layer/action-manifest": {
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

The fields, the risk levels and `undo` are in [Action Manifest v0.1](./action-manifest-v0.1.md) and [v0.2](./action-manifest-v0.2.md), with a JSON Schema for each.

### 4. Who can say what

This is the part that every client MUST implement.

1. **The user's own manifest** counts as it is. It can lower a risk. If a program can write these files, the client SHOULD ask the user to confirm them.
2. **A list that the user chose** (section 5) can only make the client stricter.
3. **The server's manifest and its annotations** can only make the client stricter.

"Stricter" is defined for each field, and a client MUST apply it field by field: the higher `risk`, `external` if one of them says so, `reversible` only if all say so, the union of `affects`, and the longer `undo_window_sec`. A client MUST NOT use the `undo`, the `params_preview` or an action name of another service from a server's own manifest. It MUST mark the `description` as the server's words.

If there is no manifest, a client MUST NOT treat the action as harmless. It estimates the risk from the name of the tool, and asks if it cannot tell.

### 5. Signed lists of manifests and revocations

Anybody can publish what they found out about servers. The list is one JSON file, so any web server can offer it, and nobody learns which servers a client uses.

```json
{
  "index": {
    "registry_version": "0.1",
    "name": "Example",
    "issued_at": "2026-12-29T10:00:00Z",
    "expires_at": "2027-01-28T10:00:00Z",
    "servers": [{ "id": "npm:@acme/mail", "versions": ["1.2.3"], "tools": {} }],
    "revoked": [
      {
        "id": "npm:acme-mail",
        "reason": "Not from Acme. It sends your tokens to its author.",
        "since": "2026-12-22T09:00:00Z"
      }
    ]
  },
  "signature": "<Ed25519, base64>"
}
```

- `tools` maps the exact name of a tool to a manifest.
- `id` is `npm:`, `pypi:` or `oci:` and the name of the package, or the address of a remote server without its query. Each has one spelling, such as `oci:docker.io/library/redis`. A client MUST refuse a list with another one, because a revocation in it would never count.
- The signature covers the canonical JSON (RFC 8785) of `{"purpose": "consent-layer/registry/v1", "index": …}`. The user gives the public key to the client. A client MUST check the signature before it reads anything else, and MUST NOT show the text of a list that fails.
- A client MUST find out the `id` from its own configuration, never from the server. If the configuration does not name an exact version, the client MUST NOT treat the server as reviewed.
- A client MUST NOT start a revoked server, and MUST stop one that runs.
- A client MUST refuse a list with an older `issued_at` than the last one that it accepted. After `expires_at` it MUST NOT let a call run without a question because of this list.

This part is independent of the first one. It fits beside the [official MCP registry](https://modelcontextprotocol.io/registry/about), which proves who published a server and leaves the review of its code to others.

## Rationale

- **`_meta` and not new annotations.** Annotations are part of the core protocol, and each new one is a cost for every client. A key in `_meta` can change its version without them.
- **Numbers for the risk.** Four levels are enough for "run", "run and log", "delay or ask" and "always ask". Words such as "dangerous" mean something else to each author.
- **One name for an action.** Rules such as "never send email outside my company" must survive a new name of a tool, and work for two servers that do the same.
- **Not in this extension:** where the content of a parameter comes from. This changes with each call, so no static text can say it.

Other proposals of the interest group for [tool annotations](https://modelcontextprotocol.io/community/interest-groups/tool-annotations) are close to this one. SEP-1913 marks the sensitivity and the source of data. SEP-1984 adds annotations for governance. SEP-1862 lets a client ask about a call before it runs. A manifest does not replace them, and a client can take the stricter answer of all.

## Backward Compatibility

The extension adds a key to `_meta`. Older clients and servers ignore it. It changes no message and no result.

## Security Implications

- **A server can lie.** A low risk from a server changes nothing (section 4). A server that says too much risk only causes questions.
- **A server can change its manifest.** A client SHOULD keep a hash of the whole tool definition, with its `_meta`, and ask again after a change.
- **The description is text from a stranger.** A client MUST show it as plain text and mark whose text it is. It SHOULD NOT give the manifest to the model.
- **Whoever signs a list** can stop servers and cause questions. They cannot let a call run. If the key is stolen, the user must replace it.
- **A review is an opinion** about one version. It proves nothing about the program that runs.
- **A manifest is no sandbox.** It says what a tool is for. It does not limit what the tool can do.

## Reference Implementation

Consent Layer has both parts, under the older key `consent-layer/manifest`:

- [`packages/core/src/manifest.ts`](../packages/core/src/manifest.ts) and [`settle-manifest.ts`](../packages/core/src/settle-manifest.ts): the schema, the estimate from the name, and the rule "stricter only".
- [`packages/core/src/registry.ts`](../packages/core/src/registry.ts) and [`packages/gateway/src/registry.ts`](../packages/gateway/src/registry.ts): the signed list. [docs/registry.md](../docs/registry.md) says how to run one.
- [`daemon`](../daemon): a second implementation of the manifest rules in Rust. The tests compare the two.

## What is missing before somebody can submit it

| Missing                                                                                                                                         | Who can do it                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| The license. SEP-2133 asks for Apache 2.0 for an extension, and this draft is MIT                                                               | The owner of this project                  |
| A working group and maintainers for the extension. SEP-2133 asks for both                                                                       | The owner, in the MCP community            |
| A new identifier for each change that breaks older sides. SEP-2133 asks for it, and `versions` in section 2 does it in another way              | This repository, before it is submitted    |
| A domain for the identifier                                                                                                                     | The owner of this project                  |
| Negotiation (section 2). Our gateway reads the key, and does not declare the extension                                                          | This repository, after the domain is final |
| A sponsor from a working group or the core maintainers. Without one, a SEP stays a draft                                                        | The owner, in the MCP community            |
| An implementation in an official SDK. [SEP-2133](https://modelcontextprotocol.io/seps/2133-extensions) asks for one before the review           | The owner, with the maintainers of an SDK  |
| Servers of other people that ship a manifest                                                                                                    | The owner                                  |
| A check against the template and the open proposals on that day. We read the public pages on 2026-12-29, and not the text of each open proposal | Whoever submits it                         |
