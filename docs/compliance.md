# Evidence for an audit

Consent Layer writes down each call that your agents ask for, what was decided, and who decided it. This page says how to get that as a report, how somebody else can check it, and which rules it helps with.

**This is not legal advice, and Consent Layer does not make you compliant.** It gives you evidence for a part of the work. Ask a lawyer or your auditor which rules apply to you.

## Write a report

```bash
~/.config/consent-layer/bin/consent-layer report audit-2026-q4 2026-10-01 2026-12-31
```

The two days are the first and the last one, in UTC. Without them, the report has everything. In a checkout, use `pnpm consent:report`. It works with a [team](./teams.md) and without one.

The command makes a new folder that only you can read:

| File           | What is in it                                                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `report.md`    | Whether the log is complete, the calls in numbers, each person with their role and decisions, and each change of the rules, the people and the settings |
| `events.jsonl` | The events behind it, one JSON object on each line, with their hash chain                                                                               |

It reads the whole log, follows the chain from the first event, and compares it with the signed checkpoints of the API. If something is wrong, the report says so at the top, and the command ends with exit code 1.

The report leaves out what an auditor does not need: the addresses, subjects and paths in your actions, and the email addresses of your people. It has their names. Events that v0.2 or an older version wrote still have previews in them, because they are a part of the chain there. Look at `events.jsonl` before you give it to somebody. For everything that Consent Layer has, use [`export`](./privacy.md#export).

## Check it without Consent Layer

An auditor needs only `events.jsonl` and a program that can make a SHA-256 hash:

1. Take one line, and remove `hash` and `prev_hash` from the object.
2. Write the rest as canonical JSON ([RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)): keys sorted, no spaces.
3. Put the text of `prev_hash` in front, and make the SHA-256 hash of all of it as UTF-8.
4. The result must be `hash`. The next line must have it as its `prev_hash`, if its `seq` is one higher.

The first event of all has 64 zeros as `prev_hash`. A payload with `details_hash` had private details beside it, which are not in the report.

If you name days, `seq` can have gaps: a call that ran while the API was down keeps its own time, so it can belong to another day than the events around it.

This proves that the events in the file belong together, and that none between them is missing. It does not prove two things:

- **That the newest events are there.** Consent Layer signs the log after 100 events or 5 minutes. Whoever can write to the database can cut off events before they are signed, and nobody can see that. `report.md` says up to which event the log is signed.
- **That it is the only log.** The person who runs the computer has the key of the checkpoints, so they can make a new log from the start. If that matters, give the last hash of each report to somebody else. The next report must have an event with that `seq` and that hash.

If the check of the log finds a problem that you [acknowledged](./api.md), the report does not say that the log is complete. It says "Events can be missing", with your answer and its date, and the command ends with exit code 1.

## What the log can show

| Rule                                                                            | What the log shows                                                                                                      | Events                                                                                           | What it does not show                                                                                                |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| EU AI Act, Article 12 (record-keeping)                                          | Every tool call that an agent asked for, with its time, its risk, where the instruction came from and what was decided. | `action.*`                                                                                       | What the model was asked and what it answered. Your AI system must log that itself.                                  |
| EU AI Act, Article 14 and Article 26(2) (human oversight)                       | Which person approved, denied or stopped a call, and each use of the kill switch.                                       | `action.approved, action.approval_added, action.denied, action.cancelled, kill_switch.*, team.*` | That the person had the training, the time and the authority to judge the call.                                      |
| EU AI Act, Article 19 and Article 26(6) (keep the logs for at least six months) | The age of the oldest event, and that no event is missing since then.                                                   | `all of them`                                                                                    | That you keep the database and its backups. You have to do that. An erasure of details stays visible as data.erased. |
| SOC 2, CC6.1 to CC6.3 (access)                                                  | Who was added with which role, each change of a role, who left, and each sign-in and passkey.                           | `team.*, auth.*`                                                                                 | Access to the computer, the database and the tools themselves.                                                       |
| SOC 2, CC7.2 and CC7.3 (monitoring and evaluation)                              | Blocked calls, calls that content asked for, changed tool definitions and failed sign-ins.                              | `action.proposed, tools.*, auth.*failures, proposal.rate_limited`                                | That somebody looked at them in time.                                                                                |
| SOC 2, CC8.1 (change management)                                                | Each change of the rules, with the hash of its content and who confirmed or rejected it.                                | `policies.*, tools.confirmed, gateway.*, trust.*`                                                | Changes of the software and of the computer.                                                                         |

**The EU AI Act.** Most agents that send emails or change files are not high-risk systems, so most of these duties are not yours. For the high-risk systems in Annex III, they apply from 2 December 2027, and for those in products under Annex I from 2 August 2028. [Regulation (EU) 2026/1744](https://eur-lex.europa.eu/eli/reg/2026/1744/oj) moved these dates. Article 12 is about the AI system itself. The log of Consent Layer covers the calls of its tools, which is only a part of that.

**SOC 2.** An auditor looks at how your organisation works over months. The report shows how one control worked. You still need the written rules, and somebody who looks at the results.

## Keep the log

- Consent Layer never deletes events. The log grows until you [delete everything](./up.md#delete-your-data).
- `erase` removes private details and keeps the events. If a rule tells you to keep logs for six months, do not erase the details of the last six months.
- Keep a [backup](./up.md#backups) on another computer. The last three stay on this one.
- `consent-layer audit` checks the chain at any time.
