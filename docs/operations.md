# Operations: time limits, stopping and logs

This page is for you if something is slow, does not answer or has to stop.

## If a tool server does not answer

- **Time limit.** The gateway waits 60 seconds for each tool call. To change this for one server, set `timeout_sec` (1 to 540) in [`consent.config.json`](./claude-desktop.md#2-move-your-servers-into-consentconfigjson).
- **No second try.** The gateway never repeats a call. If there is no answer, or none that it can read, the agent is told: "It may have run." Look at the result before you let the agent try again.
- **Pause.** If a tool fails five times in a row without an answer, the gateway refuses calls of it for 30 seconds. Then one call can try it. Each new failure doubles the pause, up to 5 minutes. A call also counts if the agent gave up after half of the time limit. An error that the server itself sends does not count. A refused call does not ask you anything.
- **Restart.** If a server stops, the gateway starts it again: after 1 second, then after 2, 4 and so on, up to a minute. The other servers keep working. If a remote server answers 400 or 404, the gateway asks if it still knows the connection. If not, it makes a new one.
- **Parameters.** If a call does not fit the tool's own input schema (a parameter is missing or has the wrong type), the agent gets an error, and you are not asked. The tool server still checks everything itself.

## If a part of Consent Layer is down

| Down                              | What happens                                                                                                                                              |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The API                           | Only reads run, and [only some of them](./policies.md#when-the-api-is-unreachable). Everything else is refused.                                           |
| PostgreSQL, or it does not reply  | The API answers with an error, at the latest after about 25 seconds. The gateway waits 5 seconds. For it, this is the same as an API that is down.        |
| Redis, or it does not reply       | Decisions, approvals and denials work. Delayed and approved actions start up to a minute later, because a check of the database once a minute finds them. |
| The tool server                   | See above.                                                                                                                                                |
| A gateway, while an action is due | Nothing starts the action. After 10 minutes the API marks it as failed.                                                                                   |

An action that you approved can wait while another one runs. The gateway reads the kill switch again just before it starts each one. If it cannot read it, the action waits.

If the database fails at the very end of a change, the API answers with an error although the change is made. The terminal then says that it may have gone through. Look at the status before you try again.

Nothing runs without a decision in any of these cases. The tests cut the connections to PostgreSQL and Redis, and also keep them open without an answer (`apps/api/src/outage.int.test.ts`, `packages/gateway/src/reliability.test.ts`).

## How it stops

- **The gateway** takes no new calls and waits up to 10 seconds for the ones that run. Approved actions that did not start yet are recorded as failed. Then it stops the tool servers. If a call was still not done, the log has `calls_cut_off`, and the call is recorded as failed: "It may have run."
- **The API** finishes its open requests. It stops after 20 seconds at the latest, also if Redis does not answer. The database has everything that it answered.

## Versions

The terminal commands, the approvals app and the API must come from the same version. Each request names the version of the interface. If they are different, the API refuses the request: "This program and this API are from different versions of Consent Layer." The approvals app says it in other words. Update all of them, and restart your MCP client.

A gateway can be older than the API, because each MCP client and the Claude Code hook have a copy of their own. It works as before, but without what is new in the API. For example, its calls do not wait for [your review of a new or changed tool](policies.md#tool-definitions), and there is no Revert. [Update these copies](up.md#update) soon. A gateway can never be newer than the API.

## Logs

The gateway, the API and the approvals app write one JSON object on each line:

```json
{
  "ts": "2026-12-27T17:54:47.438Z",
  "level": "info",
  "event": "action",
  "id": "01M89XH20B736CXKQ3AHMD4304",
  "status": "proposed",
  "decision": "ASK"
}
```

| Field   | Meaning                                                                                                       |
| ------- | ------------------------------------------------------------------------------------------------------------- |
| `ts`    | The time in UTC                                                                                               |
| `level` | `info`, `warn` or `error`                                                                                     |
| `event` | What happened                                                                                                 |
| `id`    | The action, if the line is about one. It is the same in the gateway, the API, the database and the audit log. |

To see everything about one action, search all logs for its id. The API logs a line for each request, which has the id when a gateway sends a new action (`"event":"request"`), and one for each change of status (`"event":"action_status"`).

The logs never have parameters in clear, except those that your manifest lists. They never have keys, tokens or the text of a file or an email. If a tool answers with an error, the log has its first 300 characters. A tool can put anything into it, for example an address.

Where they are:

- **The gateway** writes to stderr. [Your MCP client saves it](./claude-desktop.md#4-read-the-log).
- **The API and the app** in containers: `docker logs consent-layer-api` and `docker logs consent-layer-web` (or `podman`).
- **The API and the app** in a checkout: the terminal where you started them.

Send the lines to any log tool that reads JSON. Set an alarm on `"level":"error"`, on `/health` of the API, and on `/api/health` of the app. Consent Layer sends no data about errors or use to us or to anybody else.
