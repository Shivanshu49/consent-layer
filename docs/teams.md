# Teams

A team uses one Consent Layer together. Everybody sees the same inbox and the same timeline. Each person signs in as themselves, and the audit log says who decided what. For some calls you can ask for the approval of more than one person.

All of this is off until you start a team. Without a team, nothing changes for you.

The commands below are for an installed Consent Layer. In a checkout, use `pnpm consent:team` and `pnpm consent:enroll`.

## Who can do what

| Role       | Sees                                            | Stops: deny, cancel, "Stop everything" | Approves actions | Changes the rules, tools, gateways and trust, and turns the kill switch off |
| ---------- | ----------------------------------------------- | -------------------------------------- | ---------------- | --------------------------------------------------------------------------- |
| `owner`    | everything                                      | yes                                    | yes              | yes                                                                         |
| `admin`    | everything                                      | yes                                    | yes              | yes                                                                         |
| `approver` | everything                                      | yes                                    | yes              | no                                                                          |
| `auditor`  | the inbox, the timeline, the rules and the team | no                                     | no               | no                                                                          |

- **You are the owner,** because you have `approver.key`. There is exactly one owner. Only the owner adds, changes and removes people, and only in the terminal.
- An auditor sees the preview of an action, not all of its parameters.
- Approving works as it does for one person: only on a [paired phone](./phone.md), or in the owner's terminal. A desktop browser shows and stops, for every role.
- A team is not a wall between people. Everybody in it sees the addresses and subjects of all actions. If two groups must not see each other's actions, make two installations.

## Start a team

1. In a terminal on the computer with Consent Layer:

   ```bash
   ~/.config/consent-layer/bin/consent-layer team start "Example Ltd"
   ~/.config/consent-layer/bin/consent-layer team add asha@example.com approver "Asha Rao"
   ```

   Each command shows what it will do and asks you to type one word.

2. Sit down with the person, and pair their phone:

   ```bash
   ~/.config/consent-layer/bin/consent-layer enroll --phone --member asha@example.com
   ```

   It works like [your own phone](./phone.md#6-pair-the-phone). Whoever finishes this decides in the name of that person. So do it together, on that person's phone, and compare the code yourself.

3. For a desktop browser, leave out `--phone`. An auditor needs only this.

The people reach the approvals app over your [private network](./phone.md). Consent Layer sends no invitation, and it never uses the address that you typed. The address only names the person.

| You want to                         | Do this                                                                                             |
| ----------------------------------- | --------------------------------------------------------------------------------------------------- |
| See who is in the team              | `consent-layer team`                                                                                |
| Give a person another role          | `consent-layer team role asha@example.com admin`. It counts for the next thing that the person does |
| Remove a person                     | `consent-layer team remove asha@example.com`                                                        |
| Erase the name of a person who left | `consent-layer team erase asha@example.com`                                                         |
| Remove a lost phone of a person     | `consent-layer passkeys list`, then `consent-layer passkeys remove <id>`                            |

When you remove a person, their passkeys, phones and sessions stop working at once. Their approvals of actions that still wait do not count any more. What they decided before stays in the audit log. After that you can [erase their name](./privacy.md#erase-one-person).

## See how it goes

The approvals app has a page **Team**, for everybody in the team. It shows the last 30 days:

- how many actions wait now, how many were approved, denied, blocked by your rules or failed, and how many came from untrusted content;
- how often your agents asked a person, for each day;
- each person with their role, whether they have a phone, and what they decided.

The page changes nothing. The numbers come from `GET /team/overview`. For an audit, [write a report](./compliance.md).

## Sign in with your organisation's login

People can sign in to the approvals app on a computer with the login that your organisation already has. It works with every provider that supports OpenID Connect and says that it checked the email address, such as Google Workspace, Okta, Auth0, Keycloak or Dex.

This sign-in does what a desktop passkey does: it shows and stops. **It is never enough to approve.** Each approval needs the passkey and the device key of the person's own [paired phone](./phone.md), also if they signed in this way there.

1. At your provider, make an application of the type "web", with the authorization code flow. Give it this redirect address, with the address of your approvals app:

   ```text
   https://<your machine>.<your tailnet>.ts.net/api/auth/sso/callback
   ```

   If you have several addresses in `CONSENT_WEB_ORIGINS`, use the first one. People must open the app at that address too.

2. Write `~/.config/consent-layer/sso.json` with an editor:

   ```json
   {
     "issuer": "https://login.example.com",
     "client_id": "consent-layer",
     "client_secret": "<from your provider>",
     "name": "Example Login"
   }
   ```

   `issuer` is the address that your provider calls "issuer". It must begin with `https://`. `name` is for the button.

3. Make it private, and start again:

   ```bash
   chmod 600 ~/.config/consent-layer/sso.json
   ~/.config/consent-layer/bin/consent-layer up
   ```

   In a checkout, restart the API.

If the file is wrong, the API does not start. `consent-layer doctor` says which field is wrong, and never what is in it. To turn it off, delete the file and run `up` again.

**Who can sign in.** Only a person whom you added with `team add`, with the same email address. Nobody can sign up, and the owner cannot use it. The first sign-in ties the person to that account of your provider. After that, another account with the same address gets nothing, for example when your organisation gives an old address to a new person. To let a person use another account, remove them and add them again.

**What to know before you turn it on:**

- Whoever runs your provider can sign in as each person of the team. They see all previews, and they can deny and stop. They cannot approve.
- Your provider must say `email_verified: true`. Microsoft Entra ID does not do that by default, so it does not work without a change there.
- A person who loses their account at the provider keeps an open session for up to 7 days, and their phone still approves. So remove them from the team too.

## Ask for more than one person

Add a policy with `"effect": "ask"` to your `consent.config.json`:

```json
{
  "id": "two-for-payments",
  "effect": "ask",
  "action": "stripe.*",
  "when": [{ "param": "amount", "op": "gte", "value": 100000 }],
  "people": 2
}
```

- `ask` always asks, also for a call that would run without a question. It never lets anything run.
- `people` says how many different people must approve. Without it, one is enough. The most is 10.
- If several policies fit, the highest number counts. If Consent Layer cannot evaluate your rules, the highest number of all your policies counts.
- The number is fixed when the agent asks. A later change of the rules does not change an action that waits, and the same call again gets that same action. If it must have the new number, deny it, and let the agent ask again.
- A person counts once, also with two phones. A vote counts only while this person may still approve.
- One person can deny. That ends the action.
- An approval that does not arrive in time expires like every other one, after an hour. If your people need longer, set [`ASK_EXPIRY_SEC`](./policies.md#how-a-decision-is-made) on the API.

Update your gateways too: run `uninstall`, then `init`. An older one cannot know these policies. The API still counts them, but while the API cannot be reached, an older gateway runs a read that such a policy asks about.

Such a policy only makes things stricter. So it counts as soon as your gateway sends it, and removing it waits for your confirmation, like a [deny policy](./policies.md#where-the-rules-live).

**The rules themselves need as many people.** If a policy in force asks for two people, one person cannot remove it: confirming or rejecting a change of the rules then needs two people as well. If there are fewer owners and admins than that, all of them must agree. So with only an owner, one is enough.

- Each yes is for one change of the rules that are in force at that time. When other rules are confirmed, the people have to agree again. A phone or a terminal that still shows the older comparison gets an error, and nothing changes.
- Only confirmed rules count. If a new policy with `ask` is not confirmed yet, one owner or admin can still reject it alone.

If you ask for more people than your team has, the calls wait until they expire. Nothing runs.

## What a team does not protect you from

- **The owner.** Whoever has `approver.key` can add people and pair phones in their names. So can a program that runs as the owner. Two people protect you from a mistake or a lost phone of one of them, not from the person who runs the computer.
- **An admin changes the rules alone** as long as no policy in force asks for more than one person. If that is too much, give the role `approver`.
- **Turning the kill switch off, confirming tools, gateways and [learned trust](./policies.md#learned-trust)** need one owner or admin, also if your policies ask for more people. A policy with `ask` still counts after that: trust never skips it.
- **The deciders are not hidden from each other.** The app shows who approved already.
