# Consent Layer

> **OAuth + Undo for AI agents.** Let AI act on its own when it's safe, and ask you only when it matters.

An email tells an agent to forward invoices to an outside address. The agent copies that address into the recipient field.
With direct access, the message goes out. With Consent Layer, it waits for you.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="./docs/site/poster.webp">
  <img src="./docs/launch/injection-demo.gif" width="864" height="486" alt="The agent sends one simulated message with direct access. With Consent Layer, the outbox stays empty.">
</picture>

[Watch the 24-second video](./docs/site/injection-demo.mp4), read the [live guide](https://consent.shivanshudev.me/), or [run the demo yourself](#run-the-demo).

## Quickstart

You need Linux, Node.js 24, and Docker 28.3.3 or Podman 4.9 (or newer). [What is supported](./docs/up.md).

1. Start Consent Layer from your home directory. In a project, `npx` can take another package with this name.

   > **Version 0.2.0 is not on npm yet.** Do not run this command until it is. To try Consent Layer now, [run it from a checkout](./CONTRIBUTING.md#run-it-from-a-checkout).

   ```sh
   cd ~
   npx consent-layer up
   ```

   It makes your keys in `~/.config/consent-layer`, and starts PostgreSQL, Redis, the API and the approvals app in containers. Only this machine can reach them.

2. Make your passkey. Open the link in a browser that your agent cannot control, then answer in the terminal. On Linux, the browser needs a passkey manager or a security key.

   ```sh
   ~/.config/consent-layer/bin/consent-layer enroll
   ```

3. Connect your agents. Read your [server commands](./docs/THREAT_MODEL.md#recommended-setup) first: they run with your rights.

   For Claude Desktop and Cursor, close them, then put Consent Layer in front of their MCP servers. The command shows every change, and waits until you type `install`. For servers in a project's `.cursor/mcp.json`, run it again [in that project](./docs/installer.md).

   ```sh
   ~/.config/consent-layer/bin/consent-layer init
   ```

   For Claude Code 2.1.295 or later, install [the hook](./docs/claude-code.md#2-install-the-hook). It also checks Claude Code's own tools, such as its terminal.

   ```sh
   ~/.config/consent-layer/bin/consent-layer hook install
   ```

   **Consent Layer checks only what goes through its gateway or this hook.** The terminal and the editor inside Cursor do not.

4. Start your client again. Open the approvals app at `http://localhost:3000` (not `127.0.0.1`) and sign in with your passkey.

5. Ask your agent to use a tool. Each client has its own gateway, and until you confirm it, it can make only 20 calls a minute. Look at the rules (`revisions <id>` shows one set), then confirm each gateway that says "not confirmed".

   ```sh
   ~/.config/consent-layer/bin/consent-layer revisions
   ~/.config/consent-layer/bin/consent-layer gateways
   ~/.config/consent-layer/bin/consent-layer gateways <id> confirm
   ```

   A delay rule, or another rule that makes something looser, works only after you confirm it with `revisions <id> confirm`.

`up` needs version 0.2.0 or newer (`npm view consent-layer version` shows the newest one). To run it from the source, see [CONTRIBUTING.md](./CONTRIBUTING.md#run-it-from-a-checkout).

### Every day

| You want to | Do this |
|---|---|
| See what waits for you | Open the app, or run `~/.config/consent-layer/bin/consent-layer approve` |
| Approve an action | Use your [paired phone](./docs/phone.md). Without one, run `~/.config/consent-layer/bin/consent-layer approve <id>`. The desktop browser can deny and cancel, but never approve |
| Hear about it in a chat | [Make a bot](./docs/chat.md) in Telegram, Slack or Discord. It can deny and stop everything, but never approve |
| Decide together with other people | [Start a team](./docs/teams.md). Some calls can need the approval of two people |
| Approve with a fingerprint in a native app | [Build the mobile app](./docs/mobile.md) for Android or iOS |
| Show an auditor who decided what | `~/.config/consent-layer/bin/consent-layer report <new folder>`. [What it can show](./docs/compliance.md) |
| Stop everything | Press "Stop everything" in the app, or run `~/.config/consent-layer/bin/consent-layer kill-switch on`. It blocks reads too. To go on, use your paired phone, or `kill-switch off` in the terminal |
| Stop or start the services | `~/.config/consent-layer/bin/consent-layer down`, then `up`. Your data stays. `down` cancels nothing: a delayed action whose time is over runs after the next `up` |
| Update | `cd ~ && npx consent-layer@latest up`. It makes a [checked backup](./docs/up.md#backups) before it changes the database. Then [update the clients](./docs/up.md#update) |
| Get or erase your data | `~/.config/consent-layer/bin/consent-layer export <new file>`, or `erase`. [What Consent Layer keeps](./docs/privacy.md) |
| Remove it | `~/.config/consent-layer/bin/consent-layer uninstall` restores your MCP settings, and `hook uninstall` removes the Claude Code hook. Then stop the services with `down`, or delete the database with [`delete-data`](./docs/up.md#delete-your-data) |

If you used v0.1.0, `up` [takes over its data](./docs/up.md#upgrade-from-v010).

## What happens to a tool call

Consent Layer checks tool calls that pass through its Model Context Protocol (MCP) gateway or the [Claude Code hook](./docs/claude-code.md).
The API applies your [rules and limits](./docs/policies.md#how-a-decision-is-made) to each call.

| Decision | What happens | Example |
|---|---|---|
| ALLOW | The tool can run now. | Read the inbox. |
| DELAY | A matching delay rule gives you time to cancel. | Send a message after a 120-second undo window. |
| ASK | The action waits for your approval. | Send to an address that the agent copied from an email. |
| DENY | The tool cannot run. | Read a protected `.env` file. |

- [Provenance tracking](./docs/provenance.md) finds calls that use information from tool results. A [red-team test](./docs/provenance.md#the-red-team-test) attacks it in CI.
- A [new or changed tool description](./docs/policies.md#tool-definitions) waits for your review. Until then, your agent does not see it.
- [Limits](./docs/policies.md#limits) can restrict the number of emails, the total spend or the number of recipients.
- The approval view shows the whole request and the reason. Review it in your terminal or on a [paired phone](./docs/phone.md).
- The timeline shows the history of each agent. You can cancel a delayed action before it runs, [revert](docs/policies.md#revert-a-finished-action) some finished ones, and verify the audit log.
- If you always approve one kind of call, you can [confirm that it asks no more](docs/policies.md#learned-trust). It then waits for its undo window. The text of the call can be different each time.
- The kill switch blocks new calls, and cancels waiting and delayed actions. It cannot reverse a completed action.
- Write a rule [by hand](./docs/policies.md#where-the-rules-live), or [draft it from a sentence](./docs/policies.md#draft-a-policy-from-a-sentence) in a checkout.

If the API is down, only reads can run. Read the [threat model](./docs/THREAT_MODEL.md) for what Consent Layer does not stop. Most important: run your tool servers as [another user or in a container](./docs/THREAT_MODEL.md#recommended-setup).

## How it works

```text
Agent → MCP gateway → Consent Layer API → decision and audit log
             ↓                 ↕
         Tool server     Approval inbox
```

The gateway runs permitted calls. For a delayed call, it waits until the undo window ends.
Install the [Claude Code hook](./docs/claude-code.md) to cover built-in tools and direct MCP calls outside the gateway.
Claude Code runs those tools. A delayed call needs one identical retry after the undo window.
If your agent is a program of your own, wrap its functions with the [Python or TypeScript SDK](./docs/sdks.md). If it uses LangGraph, CrewAI, the OpenAI Agents SDK, the Claude Agent SDK, AutoGen or AIOS, use an [adapter](./docs/adapters.md). For Tilo, use the [gateway](./docs/tilo.md). To refuse tool servers that somebody revoked, add a [registry](./docs/registry.md). To run the gateway without Node.js, build the [Rust daemon](./docs/daemon.md). It needs 9 MB of memory in place of 97 MB and keeps the tokens of your tool servers encrypted, but it does less than the default gateway.

## Run the demo

The demo uses temporary containers and a simulated mailbox. It needs no email account or model key.
Use Node 24, pnpm 9 and Docker or [Podman](./CONTRIBUTING.md#integration-tests).

```sh
git clone https://github.com/Shivanshu49/consent-layer.git
cd consent-layer
pnpm install --frozen-lockfile
pnpm build
pnpm demo
```

Look for `Held` and `Sent: 0 emails. Audit log: 4 events, chain verified.` [The steps and the output](./examples/injection-demo/README.md).
To read the guide offline, open [`docs/site/index.html`](./docs/site/index.html) in your browser.

## Action Manifest

A manifest declares the risk of a tool. If no manifest applies, Consent Layer estimates the risk from the tool and server names.

```json
{
  "action": "gmail.send",
  "risk": 2,
  "reversible": false,
  "undo_window_sec": 120,
  "external": true,
  "affects": ["people", "data"],
  "description": "Send an email from your Gmail account."
}
```

Risk tiers: `0` read · `1` draft/local · `2` write/send/post · `3` delete/pay/share/permission change.
Full spec: [`spec/`](./spec)

## How it compares

| | Full-access agents | AIOS | Tilo | **Consent Layer** |
|---|---|---|---|---|
| What it is | Autonomous assistant | Agent OS kernel | AI-native Linux OS | Trust gateway |
| Permissions | Broad access | Fixed groups + confirm | User-set | Rules, risk and provenance |
| Undo | No | File rollback | Inside Tilo | Cancel during the delay, revert some finished actions |
| Injection defence | No | No | Sandboxing | **Provenance-based** |
| Works with your existing apps | Yes | No | No (new OS) | **Yes** |

## Tech stack

TypeScript: the gateway (MCP SDK), the API (NestJS, PostgreSQL, Redis and BullMQ) and the approvals app (Next.js).

## Repository

```
spec/        Action Manifest spec
packages/    cli (the npm package), core, gateway
apps/        api, web
examples/    injection-demo, registry
docs/        guides, threat model, and the live guide (docs/site)
infra/       Docker Compose for a checkout
```

## Roadmap

[`PLAN.md`](./PLAN.md) lists future work, including more adapters.

## License

- `spec/`, `packages/sdk-*`: **MIT**
- Everything else: **AGPL-3.0**

## Contributing

Issues and PRs welcome. Start with anything labelled `good first issue`.
