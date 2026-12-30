# Privacy: what Consent Layer keeps, and how to get or erase it

You run Consent Layer on your own computer. We have no server that gets your data, and there is no account with us. This page is about the software in this repository. A hosted version would need a privacy policy and terms of its own.

## What it keeps, and where

| Data                                                                                                                                                                                                                          | Where                                      | How long                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Each tool call: the agent, the tool, the time, the decision and who approved it                                                                                                                                               | PostgreSQL: `actions` and the audit log    | Until you delete the database                                                                                   |
| Its details: a preview of the parameters that the manifest lists (addresses, subjects, paths), reasons and errors                                                                                                             | The same                                   | Until you [erase](#erase-details) them                                                                          |
| All parameters of a call that waits for you                                                                                                                                                                                   | PostgreSQL, encrypted with your `data.key` | Until the call ends                                                                                             |
| The call that reverses a finished one, for the **Revert** button                                                                                                                                                              | PostgreSQL, encrypted with your `data.key` | 30 days, or until you erase the details                                                                         |
| Keyed hashes of the addresses that a call reached, to know who is new                                                                                                                                                         | PostgreSQL                                 | Until you erase the details                                                                                     |
| Kinds of calls that you often approve: the agent, the tool, who gets it, the names of the parameters                                                                                                                          | PostgreSQL                                 | Until 30 days after your last approval, or until you erase the details. If you confirmed it: until you reset it |
| Your rules, gateways and known tool definitions                                                                                                                                                                               | PostgreSQL                                 | Until you delete the database                                                                                   |
| Public keys of your passkeys and phones, sessions, and the push address of a phone                                                                                                                                            | PostgreSQL                                 | Until you remove the passkey. A session ends after 7 days                                                       |
| The people of your [team](./teams.md): name, email address, role, which actions they approved, and a hash of their account if they [sign in with your organisation's login](./teams.md#sign-in-with-your-organisations-login) | PostgreSQL                                 | Until you remove them and [erase them](#erase-one-person)                                                       |
| Calls that ran while the API was down, with previews                                                                                                                                                                          | The gateway's `state_dir`                  | Until the API has them                                                                                          |
| What the gateway must know to run a call that waits: the tool, keyed hashes of the parameters and of the [kind of call](./policies.md#learned-trust), and why it is untrusted                                                 | The gateway's `state_dir`                  | Until the call ends                                                                                             |
| Backups of the database                                                                                                                                                                                                       | `backups` in your key directory            | The last three stay                                                                                             |
| Logs                                                                                                                                                                                                                          | [Several places](./operations.md#logs)     | As long as your MCP client or your container engine keeps them                                                  |

The text of files and emails is never kept in the database in clear: only its size and a hash. A result that a tool returns is never stored. The gateway compares it in memory with later calls.

## Who else gets data

- **Your tool servers** get the parameters of each call that runs.
- **Your AI provider** gets what your agent sends to it. Consent Layer has no part in that.
- **Anthropic** gets the sentence that you type into [`consent:compile`](./policies.md#draft-a-policy-from-a-sentence), if you set an API key for it. Nothing else in Consent Layer uses a language model.
- **The push service of your phone's browser** (Google, Mozilla or Apple) sees that a message goes to your phone, and when. The message is empty.
- **Telegram, Slack or Discord**, if you [make a bot there](./chat.md), get the name of each waiting action, its risk, its ID, who asked, and the address of your approvals app. They get no parameter and no recipient.
- **The login of your organisation**, if you [turn it on](./teams.md#sign-in-with-your-organisations-login), sees who signs in to the approvals app, and when. It gets nothing about your actions.
- **The web server of a [registry](./registry.md)**, if you set one, sees your IP address and when your gateway downloads the list. Everybody downloads the same file, so it does not see which tool servers you use.
- **Tailscale**, if you [use a phone](./phone.md), sees which of your devices connect. It cannot read the content.

## Export

```bash
~/.config/consent-layer/bin/consent-layer export my-data.jsonl
```

This writes all actions, the whole audit log, your rules, gateways and passkeys to a new file that only you can read. Each line is one JSON object, and `type` says what it is. It changes nothing. In a checkout, use `pnpm consent:export my-data.jsonl`.

The parameters of a call that still waits are not in the file. To see them, use `approve <id> --full`.

The file has private data in clear. Do not put it into a folder that your agents can read.

## Erase details

```bash
~/.config/consent-layer/bin/consent-layer erase 2026-06-01   # everything before this day
~/.config/consent-layer/bin/consent-layer erase all
```

This erases the details in the table above, for finished actions and for the audit log. It asks you to type `erase`. **You cannot undo it.** In a checkout, use `pnpm consent:erase`.

- What stays: which agent called which tool, when, what was decided and by which rule, and who approved it.
- The audit log stays whole, and its check still works. The log itself records that you erased details, up to where, and when. [How this works](./api.md#details-that-you-can-erase).
- An action that still waits keeps its details, so that you can decide. Its events in the audit log lose them. Run the command again after it ended.
- What you confirmed as [trusted](./policies.md#learned-trust) stays, with the address in it, because it is a rule of yours. To delete it, run `consent-layer trust <id> reset`.
- The optional [trust model](./trust-model.md) gets numbers and flags about your decisions, no address, name or text. It keeps nothing.
- You can no longer [revert](./policies.md#revert-a-finished-action) an action whose details you erased.
- After this, an address that you used before counts as new again in the [summary line](./policies.md#the-summary-line).

It does not reach:

- backups. Delete the folders in `~/.config/consent-layer/backups` that are older than the erasure. A restored backup brings the old details back;
- files that you exported, and logs;
- events that v0.2 or an older version wrote. Their details are a part of the chain, so they stay until you delete the whole database. The command says how many there are;
- what PostgreSQL has not written over yet. It reuses the space of deleted rows later, not at once.

## Erase one person

If you have a [team](./teams.md), you can erase one person of it after you removed them:

```bash
~/.config/consent-layer/bin/consent-layer team remove asha@example.com
~/.config/consent-layer/bin/consent-layer team erase asha@example.com
```

This erases the name, the address and the tie to the login of your organisation, also in the details of the audit log. What the person decided stays in the log, under an id. The details of the actions stay too: they are about whom your agents wrote to. The limits above (backups, exported files, logs) apply here as well.

There is no command that finds everything about one person outside your team, such as somebody who got an email from your agent. `erase` with a day erases that for everybody.

## Delete everything

[`consent-layer delete-data`](./up.md#delete-your-data) deletes the database with all of the above. Your keys and backups stay, and the command says where they are. `consent-layer uninstall` and `hook uninstall` restore the settings of your MCP clients.

## If you use it for other people

Then you decide what your agents do with their data, so the duties of the GDPR, the DPDP Act or another law are yours. The export works for the whole installation, and so does the erasure, but for [the people of your team](#erase-one-person). If you need your logs as evidence, read [which logs to keep, and for how long](./compliance.md#keep-the-log).
