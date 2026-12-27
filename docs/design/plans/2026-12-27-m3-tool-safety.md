# M3. Safety against bad tool servers

A tool server tells the agent what its tools do. The agent reads these texts as instructions. So a server can attack the agent there: from the start (tool poisoning), or after an update that you did not look at (rug pull).

## What we build

- **Pinning.** The API keeps each tool definition that you know, by its hash: name, description, input schema, annotations and `_meta`. The first list of a server is trusted, as you did when you installed it. After that, a new or changed definition waits for your review.
- **Scanning.** A definition that looks like an attack is not trusted, not even the first time. The scan looks for hidden characters, instructions to the agent, names of key files, email addresses and long encoded texts.
- **Changes while the gateway runs.** The gateway follows `tools/list_changed` of each server, and tells its own client when the list that it offers changes.

While a definition waits, the agent sees nothing that the server wrote about it. A new tool is not listed. A changed one keeps its name only. Each call of it asks you, also a read. Deny rules, limits and the kill switch work as before.

## Where it is

| Part                                       | What it does                                                                                                                                                    |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core/src/tool-review.ts`         | The hash, the scan, the definition that an agent sees while a tool waits, and the lines that you review. No Node modules, because the phone uses it.            |
| `apps/api/src/tools.service.ts`            | `tool_pins`, `tool_reviews` and `tool_servers` (migration `0016`). First use, review, confirmation. `propose()` holds a call whose `tool_hash` is not known.    |
| `packages/gateway/src/gateway.ts`          | Uploads each server's list, hides what waits, sends `tool_hash`, follows changes. `tool-pins.ts` keeps the API's last answer for the time when it is down.      |
| `approve.ts tools`, the phone's Rules page | The review, with every line of every definition. Both check the hash. Confirmation needs the typed word or the phone's step-up (`confirm_tools`), as for rules. |

## Decisions

- A server's first list is its first one, also if it is empty or if nothing in it is trusted (`tool_servers`). Nothing deletes that mark, and the runtime role has no right to.
- Names of parameters and values can be instructions too, so the agent sees none of them before your review.
- The API decides, not the gateway: it scans again by itself, and it holds the call even if a gateway does not hide the tool.
- There is no "reject". If you do not trust a definition, do not confirm it, and remove the server.
- A review holds the whole difference between the server's list and what you know. If the server goes back to the old list, the review goes away.
- Every definition that you confirmed stays known. A server that goes back to an old version does not ask again.
- A changed definition does not run an action that you approved before the change.
- The output schema is not part of the hash. The gateway drops it, so no agent sees it.
- The Claude Code hook gets only a tool's name, so it cannot pin anything.
