<p align="center">
  <img src="./docs/site/icon.svg" width="112" height="112" alt="">
</p>

<h1 align="center">Consent Layer</h1>

<p align="center">Approve your AI agent's risky actions before they run.</p>

<p align="center">
  <a href="https://github.com/Shivanshu49/consent-layer/releases"><img src="https://img.shields.io/github/v/release/Shivanshu49/consent-layer?include_prereleases" alt="Newest release"></a>
  <a href="#license"><img src="https://img.shields.io/github/license/Shivanshu49/consent-layer" alt="License: AGPL-3.0"></a>
  <a href="https://github.com/Shivanshu49/consent-layer/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Shivanshu49/consent-layer/ci.yml?branch=main&label=CI" alt="CI status"></a>
</p>

<p align="center">
  <a href="https://consent.shivanshudev.me/">Live guide</a> ·
  <a href="./docs/site/injection-demo.mp4">24-second video</a> ·
  <a href="./docs/getting-started.md">Get started</a> ·
  <a href="./docs">Docs</a> ·
  <a href="./CONTRIBUTING.md">Contributing</a>
</p>

---

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/images/approval-dark.png">
    <img src="./docs/images/approval-light.png" width="380" alt="The approval page on a phone screen. An agent wants to send an email to a new address. The page says that content the agent read asked for this, not you. At the bottom are the buttons Deny and Approve.">
  </picture>
</p>

<p align="center">An email told the agent to send the invoices to a stranger. The call waits until you decide.</p>

> **Early version:** nobody outside the project has audited its security yet.

## Why Consent Layer

I wanted to let AI agents use my email, files and tools, but the choice was full access or a prompt for every small step. I wanted something in between: safe calls run, risky ones wait for me, and I can stop them.

It is for people who run Claude Code, Claude Desktop or Cursor on their own computer, and for developers who build agents.

What else there is, from each product's own docs on 2026-12-30:

- **Permission modes of one agent.** [Claude Code](https://code.claude.com/docs/en/permission-modes) asks you before most actions, or a classifier model reviews them instead of you. [Cursor](https://cursor.com/docs/agent/security/run-modes) (its docs now say "Grok Build") has run modes with an allowlist or a classifier. These settings are for that one agent.
- **Approval gateways for organisations.** [Permit MCP Gateway](https://docs.permit.io/permit-mcp-gateway/human-in-the-loop/) and [TrueFoundry](https://www.truefoundry.com/docs/ai-gateway/mcp/mcp-tool-approval) hold a tool call until a person approves it. An administrator chooses in a dashboard which tools need this.

**Consent Layer** runs on your own computer, and you are the one who approves. All agents that you connect share one set of rules. It looks at where a value in a call came from, so a call with an address from an email waits for you. A rule can also give you time to cancel.

## Quick start

See the difference with a simulated mailbox. You need no email account and no model key, only Linux, Node.js 24, pnpm 9, and Docker or [Podman](./CONTRIBUTING.md#integration-tests).

```sh
git clone https://github.com/Shivanshu49/consent-layer.git
cd consent-layer
pnpm install --frozen-lockfile
pnpm build
pnpm demo
```

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="./docs/images/demo.png">
    <img src="./docs/images/demo.gif" width="860" alt="A terminal runs pnpm demo. With direct access, the agent sends the invoices to the attacker. With Consent Layer, the email is held, and zero emails are sent.">
  </picture>
</p>

Look for `Held` and `Sent: 0 emails. Audit log: 5 events, chain verified.` [What the demo runs](./examples/injection-demo/README.md).

**Use it with your own agents:** Version 0.2.0 is not on npm yet. For now, [run it from a checkout](./CONTRIBUTING.md#run-it-from-a-checkout). When it is on npm, [one command](./docs/getting-started.md) starts everything.

## Features

- **Approve on your phone or in the terminal.** You see every parameter of the call first. The desktop browser can deny and stop, but never approve. [Pair a phone](./docs/phone.md)
- **Catch calls that an email or a web page asked for.** They wait for you, or do not run. This is a heuristic, not a guarantee. [How it works, and its limits](./docs/provenance.md)
- **Take an action back.** Delay a kind of call, for example for 120 seconds, and cancel it in that time. Some finished actions can be [reverted](./docs/policies.md#revert-a-finished-action).
- **Stop everything** with one button. It blocks new calls and cancels what waits. It cannot undo what is done.
- **Write your own rules.** Deny a tool, always ask, or [limit](./docs/policies.md#limits) the number of emails or the money spent. A stricter rule works at once. A looser one waits for you. [Rules](./docs/policies.md)
- **See what each agent did,** and check the audit log for later changes. [What it can show](./docs/compliance.md)
- **Connect what you use.** [Claude Desktop and Cursor](./docs/installer.md) through a Model Context Protocol (MCP) gateway, [Claude Code](./docs/claude-code.md) through a hook, and your own code with the [Python and TypeScript SDKs](./docs/sdks.md) or an [adapter](./docs/adapters.md) for LangGraph, CrewAI and others.

**Experimental:** the [mobile app](./docs/mobile.md), [chat bots](./docs/chat.md), [teams](./docs/teams.md) and the [Rust daemon](./docs/daemon.md). Nobody has tested them on real devices or services yet.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="./docs/images/inbox.png" alt="The inbox in a desktop browser. One email to attacker@example.net waits. A warning says that content the agent read asked for it. The buttons are Deny and Copy approve command."></td>
    <td width="50%"><img src="./docs/images/timeline.png" alt="The timeline. One email is scheduled, runs in just under two minutes and has a Cancel button. Another waits for approval, and one is denied. Above them: Audit log intact."></td>
  </tr>
  <tr>
    <td><b>Inbox.</b> What waits, who asked for it, and why.</td>
    <td><b>Timeline.</b> Cancel an email in its undo window, and verify the audit log.</td>
  </tr>
  <tr>
    <td><img src="./docs/images/rules.png" alt="The review of a change to the rules. A new deny policy for drive.share is marked: applies now."></td>
    <td><img src="./docs/images/kill-switch.png" alt="The kill switch is on. Two held actions were cancelled, and agents can't run anything. The page shows the terminal command that turns it off."></td>
  </tr>
  <tr>
    <td><b>Rules.</b> See what a change does before you confirm it.</td>
    <td><b>Kill switch.</b> One press stops all agents.</td>
  </tr>
</table>

## How it works

```mermaid
flowchart LR
  Agent[Your agent] --> Gate[Gateway, hook or SDK]
  Gate --> API{"Consent Layer API:<br>rules, limits, risk, origin"}
  API -->|ALLOW| Run[The tool runs]
  API -->|DELAY| Wait[Undo window]
  API -->|ASK| You[You, on the phone<br>or in the terminal]
  API -->|DENY| No[It does not run]
  Wait -->|time is over| Run
  Wait -->|you cancel| No
  You -->|approve| Run
  You -->|deny, or no answer| No
  API -.-> Log[(Audit log)]
```

The API, its database and the approvals app run on your computer. If the API is down, only reads can run.

**Consent Layer checks only the calls that go through its gateway, hook or SDK.** The terminal and the editor inside Cursor do not. The [threat model](./docs/THREAT_MODEL.md) says what it stops, what it does not stop, and how to run your tool servers more safely.

Do you write a tool server? Describe the risk of each tool with an [Action Manifest](./spec).

## Contributing

Read [CONTRIBUTING.md](./CONTRIBUTING.md) for the setup and the tests, and [PLAN.md](./PLAN.md) for what comes next. Please report a security problem [in private](./SECURITY.md).

## License

[AGPL-3.0](./LICENSE) for everything, except `spec/` and `packages/sdk-*`, which are MIT.
