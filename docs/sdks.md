# Ask Consent Layer from your own code

Use an SDK if your agent is a program of your own and its tools are functions. Before each call, the SDK asks Consent Layer. The function runs only after the answer "run".

An SDK can show and tighten. It cannot approve. You approve on your [paired phone](./phone.md) or in the terminal, as for every other action.

If your agent uses Model Context Protocol (MCP) servers, use the [gateway](./installer.md) for them. If it is Claude Code, use the [hook](./claude-code.md). If it uses LangGraph, CrewAI, the OpenAI Agents SDK, the Claude Agent SDK, AutoGen or AIOS, use an [adapter](./adapters.md).

## 1. Start Consent Layer

Run [`consent-layer up`](./up.md) once. It installs the command that both SDKs start: `~/.config/consent-layer/bin/consent-layer guard`.

In a checkout, start the API as in [the API setup](./api.md#run-it). Then give the SDK the command of the checkout, after `pnpm build`:

```python
Consent("invoice-agent", command=["node", "<path>/packages/gateway/dist/sdk-main.js"])
```

## 2. Wrap your tools

The packages are not published yet. Install them from a checkout.

### Python

Python 3.11 or later.

```bash
uv add <path>/packages/sdk-python     # or: pip install <path>/packages/sdk-python
```

```python
from consent_layer import Consent, NotAllowed

consent = Consent("invoice-agent", wait=120)

@consent("mail.send_message")
def send(to: str, subject: str) -> None: ...

try:
    send("ada@example.com", subject="Invoice 7")
except NotAllowed as no:
    print(no, no.decision.id)
```

It works for `async` functions too. [The complete example](../packages/sdk-python/examples/invoice.py) needs no model and no mail server.

### TypeScript

Node.js 24 or later.

```bash
pnpm --dir <path> --filter @consent-layer/sdk-ts build
pnpm add <path>/packages/sdk-ts
```

```ts
import { Consent, NotAllowedError } from "@consent-layer/sdk-ts";

const consent = new Consent("invoice-agent", { wait: 120 });
const send = consent.tool(
  "mail.send_message",
  async ({ to, subject }: { to: string; subject: string }) => {},
);
await send({ to: "ada@example.com", subject: "Invoice 7" });
```

A tool takes one object. It gets the copy that you saw, so nothing can change the object after the question. [The complete example](../packages/sdk-ts/examples/invoice.ts) does the same as the Python one.

## 3. Choose the names

- **The agent's name** is what you see when you are asked. Consent Layer puts `sdk:` in front of it, so a program cannot look like one of your other clients.
- **The action** is `<server>.<tool>`, such as `gmail.send_message`. The name decides the risk, as for a tool of an MCP server: a [bundled manifest](./policies.md#bundled-manifests) for that name, or the words in it. So name a function after what it does. If you name a function that deletes files `files.read`, nobody asks you.
- **The parameters** are what you see and approve. If something cannot be shown, such as an open file, `NaN`, a `SecretStr` or a private attribute of a model, the SDK refuses the call. Python also sends the default values and the hidden fields of a model. It refuses an attribute that is no field. If a field was not set, you see its default value, so your function must not make a difference between the two. A date, a path and a number above 2^53 are shown as text.

You can only raise the risk: `risk=3` on a call or on a tool. To lower it, write [your own manifest](./policies.md#your-own-manifests) for the action and confirm it. Your gateway or your hook uploads it. The SDKs then use it too, while the API runs. If you start the SDK with `--config`, that file needs the manifest too.

## 4. Handle the answers

| Answer | What happens                                                                                                                                                                                                                                                                       |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| run    | The function runs once. Then the SDK reports how it ended.                                                                                                                                                                                                                         |
| wait   | You have to approve, or the undo window is not over. The SDK asks again until you answer or the time in `wait` is over. The default is 10 seconds. If a delay ends later than that, the SDK does not wait for it. Make the same call again after your approval, within 10 minutes. |
| deny   | The call fails. If you denied it, the same call asks you again only if your program makes it again.                                                                                                                                                                                |

A call fails with `NotAllowed` (Python) or `NotAllowedError` (TypeScript). Its text is safe to give to the model. If the command is missing, fails, is slow or gives a strange answer, the call fails with `ConsentError`. It never runs then.

The call after an approval must be the same: the same session, agent, folder, action and parameters. Another call is another question.

## 5. Say when the user writes

Make one `Consent` object for each conversation. After a tool returned something, all later calls of that object count as [untrusted](./provenance.md): what the tool returned can be behind them. Consent Layer asks about more of them, and a delay policy does not count.

When your user writes a new message, call `consent.user_turn()` (Python) or `consent.userTurn()` (TypeScript). Never call it for a text that a tool returned, a subagent wrote or your program made. If the agent still works, wait until it ends. Else its next call can come from what a tool returned, and count as an idea of your user.

If your program continues a conversation in another process, give both the same `session`. The mark then stays for eight days after the last result.

## Without a decorator

Use `guard()` and `finished()` if you start the work yourself:

```python
decision = consent.guard("crm.update_contact", {"id": 7}, call="call-7")
if decision.allowed:
    ok = False
    try:
        update(7)
        ok = True
    finally:
        consent.finished("crm.update_contact", "call-7", ok)
```

Run exactly what you asked for, once. Always call `finished()`: without it, the action ends as failed after 10 minutes, and later calls do not count as untrusted.

## Rules and limits

The rules that you confirmed for your other clients count here too. [Learned trust](./policies.md#learned-trust) does not: Consent Layer sees no definition of your function. If you want fewer questions, write a [delay policy](./policies.md) for the action. A program without a configuration file has no rules of its own. If you want some, add `--config <file>` to the command. The file is the same as [the hook's](./claude-code.md#2-install-the-hook).

The SDKs have one gateway id of their own. Until you confirm it with `consent-layer gateways <id> confirm`, it has separate counters and at most 20 calls in a minute. A call that waits for you counts about five times a minute. If there are too many, the waiting calls go on waiting, and new ones fail.

If the API is offline, only reads can run, as [with the hook](./claude-code.md#3-check-one-call).

## Limits of the SDKs

- **It checks only what you wrap.** Code that calls the function directly, or runs in another process, is not checked.
- **It trusts your program.** A program can run a function without asking, or lie about its name. Consent Layer protects you from what the model decides, not from the code that you wrote. See the [threat model](./THREAT_MODEL.md#what-we-do-not-defend-against-yet).
- **Each question starts a process.** That takes about 0.3 seconds. Do not wrap a function that runs a thousand times in a minute.
- **macOS and Linux only,** like the installed command.

## The command

You need this only to write a client in another language. `consent-layer guard` reads one JSON object from stdin and prints one JSON object. Its exit code is 0. Treat everything except `"decision":"run"` as "do not run".

```json
{
  "event": "call",
  "session": "s1",
  "call": "c1",
  "agent": "invoice-agent",
  "action": "mail.send_message",
  "params": { "to": "ada@example.com" },
  "cwd": "/home/ada"
}
```

| Field         | Meaning                                                                                                        |
| ------------- | -------------------------------------------------------------------------------------------------------------- |
| `call`        | A new name for each call. The `result` event has the same one.                                                 |
| `cwd`         | A full path. Relative paths in `params` start there.                                                           |
| `provenance`  | Optional: `untrusted_content`.                                                                                 |
| `risk`        | Optional: 1, 2 or 3. It can only raise the risk.                                                               |
| `waiting_for` | Optional: the `id` of the last `wait` answer for this call. Without it, a call that you denied asks you again. |
| `wait_ms`     | Optional: how long the command waits for your approval, 0 to 10,000. The default is 10,000.                    |

The answers are `{"decision":"run"}`, `{"decision":"wait","id":"…","reason":"…","retry_at":"…"}` and `{"decision":"deny","reason":"…"}`. Two more events have the answer `{"ok":true}`:

```json
{ "event": "result", "session": "s1", "call": "c1", "action": "mail.send_message", "ok": true }
{ "event": "user_turn", "session": "s1" }
```

The command reads `service.key`. Your program never does.
