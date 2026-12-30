# Get started

This page starts Consent Layer on your computer and connects your agents to it. To see first what it does, [run the demo](../README.md#quick-start).

You need Linux, Node.js 24, and Docker 28.3.3 or Podman 4.9 (or newer). [What is supported](./up.md).

## Install

1. Start Consent Layer from your home directory. In a project, `npx` can take another package with this name.

   > **Version 0.2.0 is not on npm yet.** Do not run this command until it is. To try Consent Layer now, [run it from a checkout](../CONTRIBUTING.md#run-it-from-a-checkout).

   ```sh
   cd ~
   npx consent-layer up
   ```

   It makes your keys in `~/.config/consent-layer`, and starts PostgreSQL, Redis, the API and the approvals app in containers. Only this machine can reach them.

2. Make your passkey. Open the link in a browser that your agent cannot control, then answer in the terminal. On Linux, the browser needs a passkey manager or a security key.

   ```sh
   ~/.config/consent-layer/bin/consent-layer enroll
   ```

3. Connect your agents. Read your [server commands](./THREAT_MODEL.md#recommended-setup) first: they run with your rights.

   For Claude Desktop and Cursor, close them, then put Consent Layer in front of their MCP servers. The command shows every change, and waits until you type `install`. For servers in a project's `.cursor/mcp.json`, run it again [in that project](./installer.md).

   ```sh
   ~/.config/consent-layer/bin/consent-layer init
   ```

   For Claude Code 2.1.295 or later, install [the hook](./claude-code.md#2-install-the-hook). It also checks Claude Code's own tools, such as its terminal.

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

If you used v0.1.0, `up` [takes over its data](./up.md#upgrade-from-v010).

## Every day

The commands here are short. `consent-layer` means `~/.config/consent-layer/bin/consent-layer`: always type that full path.

| You want to                      | Do this                                                                                                                                                                                                            |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| See what waits for you           | Open the app, or run `consent-layer approve`                                                                                                                                                                       |
| Approve an action                | Use your [paired phone](./phone.md). Without one, run `consent-layer approve <id>`. The desktop browser can deny and cancel, but never approve                                                                     |
| Stop everything                  | Press "Stop everything" in the app, or run `consent-layer kill-switch on`. It blocks reads too. To go on, use your paired phone, or `kill-switch off` in the terminal                                              |
| Show an auditor who decided what | `consent-layer report <new folder>`. [What it can show](./compliance.md)                                                                                                                                           |
| Stop or start the services       | `consent-layer down`, then `up`. Your data stays. `down` cancels nothing: a delayed action whose time is over runs after the next `up`                                                                             |
| Get or erase your data           | `consent-layer export <new file>`, or `erase`. [What Consent Layer keeps](./privacy.md)                                                                                                                            |
| Remove it                        | `consent-layer uninstall` restores your MCP settings, and `hook uninstall` removes the Claude Code hook. Then stop the services with `down`, or delete the database with [`delete-data`](./up.md#delete-your-data) |

These parts are **experimental**. Nobody has tested them on real devices or services yet.

| You want to                                | Do this                                                                                                   |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| Hear about it in a chat                    | [Make a bot](./chat.md) in Telegram, Slack or Discord. It can deny and stop everything, but never approve |
| Decide together with other people          | [Start a team](./teams.md). Some calls can need the approval of two people                                |
| Approve with a fingerprint in a native app | [Build the mobile app](./mobile.md) for Android or iOS                                                    |
| Run the gateway without Node.js            | [Build the Rust daemon](./daemon.md). It needs less memory, but it does less than the default gateway     |

## Update

> **Version 0.2.0 is not on npm yet.** Do not run this command until it is.

```sh
cd ~
npx consent-layer@latest up
```

It makes a [checked backup](./up.md#backups) before it changes the database. Then [update the clients](./up.md#update).

## What happens to a tool call

The API applies your [rules and limits](./policies.md#how-a-decision-is-made) to each call.

| Decision | What happens                                   | Example                                                |
| -------- | ---------------------------------------------- | ------------------------------------------------------ |
| ALLOW    | The tool can run now                           | Read the inbox                                         |
| DELAY    | A matching delay rule gives you time to cancel | Send a message after a 120-second undo window          |
| ASK      | The action waits for your approval             | Send to an address that the agent copied from an email |
| DENY     | The tool cannot run                            | Read a protected `.env` file                           |

- [Provenance tracking](./provenance.md) finds calls that use information from tool results. A [red-team test](./provenance.md#the-red-team-test) attacks it in CI.
- A [new or changed tool description](./policies.md#tool-definitions) waits for your review. Until then, your agent does not see it.
- If you always approve one kind of call, you can [confirm that it asks no more](./policies.md#learned-trust). It then waits for its undo window. The text of the call can be different each time.
- Write a rule [by hand](./policies.md#where-the-rules-live), or [draft it from a sentence](./policies.md#draft-a-policy-from-a-sentence) in a checkout.
- To refuse tool servers that somebody revoked, add a [registry](./registry.md).
- Claude Code runs its tools itself. There, a delayed call needs one identical retry after the undo window.

If the API is down, only reads can run. Read the [threat model](./THREAT_MODEL.md) for what Consent Layer does not stop. Most important: run your tool servers as [another user or in a container](./THREAT_MODEL.md#recommended-setup).
