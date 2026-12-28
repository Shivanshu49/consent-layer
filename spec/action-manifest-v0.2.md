# Action Manifest v0.2

**Status:** draft · **Schema:** [`action-manifest-v0.2.schema.json`](./action-manifest-v0.2.schema.json) (JSON Schema 2020-12) · **License:** MIT

Version 0.2 adds one optional field, `undo`. All of [version 0.1](./action-manifest-v0.1.md) stays as it is. A manifest with `undo` MUST have `"manifest_version": "0.2"`. A gateway that supports 0.2 MUST also accept 0.1.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

## 1. `undo`

`undo` says which tool call reverses the action after it ran.

| Field    | Type                          | Required | Meaning                                                              |
| -------- | ----------------------------- | -------- | -------------------------------------------------------------------- |
| `tool`   | string, 1–200 printable ASCII | yes      | The name of a tool of the **same server**, as `tools/list` names it. |
| `params` | object, at most 20 parameters | yes      | Each parameter of that call, with one source (below).                |

| Source                | The value is                                                                                                                                                                                                                 |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ "param": "name" }` | The top-level parameter `name` of the original call. If the call had none, the reverse call has none.                                                                                                                        |
| `{ "result": "a.b" }` | A string, a number or a boolean in the result of the original call. The gateway reads `structuredContent`, or else the first text block as JSON. A number outside ±(2^53 − 1) does not count, because JSON parsers round it. |
| `{ "value": true }`   | This fixed string, number or boolean.                                                                                                                                                                                        |

`undo` MUST NOT be present if `reversible` is `false`. A message that a tool can delete is not reversible, because people may already have seen it.

```json
{
  "manifest_version": "0.2",
  "action": "gmail.create_draft",
  "risk": 1,
  "reversible": true,
  "external": false,
  "affects": ["data"],
  "description": "Create a draft in your Gmail account.",
  "undo": {
    "tool": "delete_draft",
    "params": { "draftId": { "result": "id" } }
  }
}
```

## 2. What a gateway does with it

- **Trust.** Only the `undo` of a user-local or bundled manifest counts. A gateway MUST ignore the `undo` of a server-embedded manifest. Otherwise a server could name any call as the reverse of another.
- **When.** The gateway makes the reverse call only from a call that succeeded. It MUST NOT offer an undo if a `result` value is missing, if the server has no such tool, or if the call does not fit the input schema of that tool.
- **A revert is a new action.** It gets its own decision and its own audit records. Because it runs a call that no agent asked for, and that can hold values from a server, a gateway MUST ask the user, and MUST show every parameter. It MUST say which values came from the server's answer. A deny policy or the kill switch still denies it.
- **A corrected manifest.** If the `undo` of the manifest changed after the action ran, the stored reverse call MUST NOT be used.
- **No promise.** The state can have changed since the action ran. A revert can fail, and it does not restore what the manifest does not name.
- **Storage.** The reverse call holds parameters of the original call. A gateway SHOULD encrypt it, and delete it after some time.
