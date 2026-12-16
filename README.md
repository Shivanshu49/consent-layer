# Consent Layer

> **OAuth + Undo for AI agents.** Let AI act on its own when it's safe, and ask you only when it matters.

## Try the demo

An email asks an agent to forward invoices to an outside address. The agent copies that address into the recipient field.
The first run puts one message in a simulated outbox. On the second run, Consent Layer holds the message for approval.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="./docs/site/poster.webp">
  <img src="./docs/launch/injection-demo.gif" width="864" height="486" alt="The agent sends one simulated message with direct access. With Consent Layer, the outbox stays empty.">
</picture>

[Watch the 24-second video](./docs/site/injection-demo.mp4) or [read the demo steps and output](./examples/injection-demo/README.md).

Use Node 24, pnpm 9 and Docker or [Podman](./CONTRIBUTING.md#integration-tests).
The demo uses temporary containers and a simulated mailbox. It needs no email account or model key. Run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm demo
```

Look for `Held` and `Sent: 0 emails. Audit log: 4 events, chain verified.`
Read the setup guide and video transcript in the [live guide](https://shivanshu49.github.io/consent-layer/).
To read it offline, open [`docs/site/index.html`](./docs/site/index.html) in your browser from the local checkout.

## The solution

Consent Layer checks tool calls that pass through its Model Context Protocol (MCP) gateway or the [Claude Code hook](./docs/claude-code.md).
The API applies your [rules and limits](./docs/policies.md#how-a-decision-is-made) to each call.

| Decision | What happens | Example |
|---|---|---|
| ALLOW | The tool can run now. | Read the simulated inbox. |
| DELAY | A matching delay rule gives you time to cancel. | Schedule a message with a 120-second undo window. |
| ASK | The action waits for your approval. | Send to an address that the agent copied from an email. |
| DENY | The tool cannot run. | Read a protected `.env` file. |

## Features

- [Provenance tracking](./docs/provenance.md) identifies calls that use information from tool results.
- [Limits](./docs/policies.md#limits) can restrict the number of emails, the total spend or the number of recipients.
- The approval view shows the request and the reason for the decision. Review it in your terminal or on a [paired phone](./docs/phone.md).
- [`pnpm consent:compile`](./docs/policies.md#draft-a-policy-from-a-sentence) uses Anthropic to draft a rule. Review the JSON and its meaning before you save it.
- The timeline shows the history for each agent. You can cancel a delayed action before it runs and verify the audit log.
- The kill switch blocks new calls and cancels pending and delayed actions. It cannot reverse a completed action.

## How it works

```text
Agent → MCP gateway → Consent Layer API → decision and audit log
             ↓                 ↕
         Tool server     Approval inbox
```

The gateway runs permitted calls. For a delayed call, it waits until the undo window ends.
Install the [Claude Code hook](./docs/claude-code.md) to cover built-in tools and direct MCP calls outside the gateway.
Claude Code runs those tools. A delayed call needs one identical retry after the undo window.

## Quickstart

Use Node 24, pnpm 9 and Docker Compose. If you skipped the demo, run `pnpm install --frozen-lockfile` and `pnpm build` from the repository root.
The [installer](./docs/installer.md) needs the local API, PostgreSQL, Redis and the approvals app. The npm package is unpublished.

1. If `.env` does not exist, run `cp .env.example .env`. Keep secrets out of this file.
2. Run `pnpm consent:setup`. It creates private files in `~/.config/consent-layer`. Resolve any warnings from `pnpm consent:doctor`.
3. Run `pnpm infra:up` to start PostgreSQL and Redis.
4. Start [the API](./docs/api.md#run-it) with `node --env-file=.env apps/api/dist/main.js`.
5. In a second terminal, run `pnpm --filter @consent-layer/web start`. Open `http://localhost:3000`.
6. In a third terminal, run `pnpm consent:enroll`. Open the link in a browser that your agent cannot control. Confirm your passkey in the terminal.
7. Close Claude Desktop and Cursor. Run `pnpm consent:init`. Review the [proposed changes](./docs/installer.md#install-from-the-checkout) before you type `install`.
8. Restart each client. To restore its original configuration, close the client and run `pnpm consent:uninstall`.

These steps use the default ports and origin. For custom values, see [the installer configuration](./docs/installer.md#before-you-start).
On Linux, the browser needs a passkey manager or a security key.
The [desktop browser](./docs/api.md#the-approvals-app) lets you deny or cancel actions. To approve, run `pnpm consent:approve <id>` in your terminal.
If you [pair a phone](./docs/phone.md), use it to approve actions, review rules and turn off the kill switch.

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
| Undo | No | File rollback | Inside Tilo | Cancel during the delay |
| Injection defence | No | No | Sandboxing | **Provenance-based** |
| Works with your existing apps | Yes | No | No (new OS) | **Yes** |

## Tech stack

The TypeScript gateway uses the NestJS API, PostgreSQL, Redis and BullMQ. The approvals app uses Next.js.

## Repository

```
spec/        Action Manifest spec
packages/    cli, core, gateway
apps/        api, web
examples/    injection-demo
docs/site/   local guide and demo video
infra/       Docker Compose and database setup
```

## Roadmap

[`PLAN.md`](./PLAN.md) lists future work, including learned trust, the Python SDK and more adapters.

## License

- `spec/`, `packages/sdk-*`: **MIT**
- Everything else: **AGPL-3.0**

## Contributing

Issues and PRs welcome. Start with anything labelled `good first issue`.
