# M4. The open lines of "Production must-haves"

Section 8 of [PLAN.md](../../../PLAN.md#8-production-must-haves) lists what a tool needs before people rely on it. This milestone closes the lines that were open and need no hosted service.

## What we build

| Part                   | What it does                                                                                       | Where                                                                                     |
| ---------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Time limits and pauses | A limit for each call, a circuit breaker for each tool, and a restart of tool servers that stopped | `packages/gateway/src/gateway.ts`, `circuits.ts`                                          |
| Parameters             | A call that does not fit the tool's input schema goes back to the agent. You are not asked         | `packages/gateway/src/params.ts`                                                          |
| Stopping               | The gateway waits for running calls. The API stops within 20 seconds, also without Redis           | `gateway.ts`, `apps/api/src/timers.ts`, `main.ts`                                         |
| Logs                   | One JSON format for the gateway, the API and the app, with the action's id                         | `apps/api/src/log.ts`, `apps/web/proxy.ts`                                                |
| Outages                | Limits for database connections and statements, and tests with PostgreSQL and Redis gone or silent | `apps/api/src/db.ts`, `outage.int.test.ts`                                                |
| Versions               | A token names the version of the interface. Another version gets a clear error                     | `packages/core/src/secrets.ts`                                                            |
| Red team               | About 3,000 attacks by an agent that obeys a hostile text                                          | `packages/gateway/src/red-team.test.ts`                                                   |
| Load test              | What a call costs, and how many calls fit                                                          | `examples/injection-demo/src/load.ts`, [results](../../performance.md)                    |
| Your data              | Export to a file, and erasure of private details while the audit chain stays whole                 | `apps/api/src/export-data.ts`, `audit.ts` (migration `0017`), [privacy](../../privacy.md) |

## Decisions

- **No second try for a tool call.** A tool server can ignore our idempotency key, so a repeated call can send an email twice. The agent is told that nobody knows if it ran.
- **An open circuit refuses before the decision.** A refused call asks nobody and does not count toward a limit.
- **The schema check follows the parameters, not the schema.** A tool server writes the schema, so a pattern or `$ref` in it could take a very long time. The check finds missing parameters and wrong types only.
- **The version is in the token,** because every request has one.
- **Private details stand beside the chain.** The backlog had "crypto-shredding": encrypt the details with a key for each user, and destroy the key. We store a salted hash in the chain and the details next to it instead. The result is the same: the details go, and the chain stays whole. There is no key to manage, and the check also finds a changed detail.
- **An erasure needs the terminal.** Nobody can undo it, so a browser or a phone cannot do it. Later, the event in the log shows that it happened.
- **A read that names a web address is risk 2.** The red-team test showed that `get_page` could carry data out at risk 0.
- **What the gateway cannot compare is untrusted.** Before, an address after 200 others, or after 10,000 characters, was not looked at.

## Not here

- Error tracking, uptime checks and cost alerts belong to a hosted service. They are in the design document of M15.
- The test with the trust service down comes with the trust service (M7).
- Erasing the data of one person among several comes with teams (M14).
