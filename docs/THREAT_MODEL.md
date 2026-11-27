# Threat model

Scope: Phase 1 and P2.1 (the approvals app's sign-in). One user, one machine: the gateway (started by the MCP client, e.g. Claude Desktop), the API (loopback only), Postgres, Redis, and the approvals app in a browser on the same machine. Updated with each security change.

## Who is trusted

| Party                                                        | Trust                                                                                   |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| The user                                                     | Trusted. The only one who may approve, deny, cancel or turn the kill switch off.        |
| The agent (the model)                                        | **Untrusted.** It may be prompt-injected, mistaken, or try to get around Consent Layer. |
| Content the agent reads (emails, pages, files, tool results) | **Untrusted.**                                                                          |
| Upstream MCP servers                                         | Partly trusted: they run the tools. Their own manifests and hints may only raise risk.  |
| The gateway, the API, their config and state                 | Trusted code, as long as the agent cannot change or read them (see the gaps).           |

## What we defend against

**Prompt injection.** Every tool result is untrusted content. Calls that follow it, or copy addresses, hosts or long text from it, are tagged `untrusted_content`: at risk 2 they are asked about, at risk 3 denied ([provenance](./provenance.md)). Copy detection is a heuristic; its limits are documented there.

**An agent doing more than the user wants.** Risk tiers from Action Manifests or name inference, deny and delay policies, blast-radius limits (counted in Postgres, held actions included), the undo window and the kill switch ([policies](./policies.md)). Tools whose names say they run commands or code (`exec`, `run_command`, `shell`, `bash`, `terminal`, `eval`) are risk 3 unless a user-local manifest says otherwise, so they are always asked about, and denied when prompted by content the agent read.

**Self-approval.** Approving, denying, cancelling, reading actions and turning the kill switch off need an approver-scope token, or the approvals app's passkey session (below). Its secret is read only by the API, from a `chmod 600` file outside the workspace (`~/.config/consent-layer/approver.key`). The gateway never holds it and refuses to start if `CONSENT_APPROVER_SECRET` is in its environment. Gateway-scope tokens get 403 on those routes, and the scope is bound into every token's MAC ([API](./api.md#three-keys-kept-apart)).

**An agent driving your browser, or reaching the API.** The approvals app signs in with a passkey; its session is the approver on approver routes only, never the gateway. Defences, each tested:

- **Adding a credential takes the approver key and your yes in the terminal.** Every new passkey needs a one-time code (`pnpm consent:enroll`, which signs with the approver key; 256 bits, 10 minutes, one use), even from a browser that is already signed in, so an agent on `localhost` cannot enrol. The code is a bearer secret, though, and the link is opened in a browser: whoever drives that browser can read it from the address bar and use it first, or answer the page's `navigator.credentials.create()` with a CDP virtual authenticator. So a new passkey is **inactive** until the terminal that issued the code activates it: `consent:enroll` waits, shows when the passkey was added and what it says it is (AAGUID, provider name for a few well-known ones), and asks `Activate this passkey? [y/N]`. An unknown authenticator (no AAGUID, or one not in the table) gets a loud warning and must be activated by typing `activate`; the terminal always reminds you that you should have just approved with your own device. Unanswered, it is deleted after ten minutes. The AAGUID is reported by the authenticator itself (no attestation), so it proves nothing: the check is that you just made exactly this passkey. Enrol (and approve) in a browser profile no agent controls. `pnpm consent:passkeys list | revoke <id>` shows and removes passkeys with the approver key. Only the Better Auth endpoints the app uses exist; credential changes and deletions are not among them.
- **Loosening takes a fresh passkey tap.** Approving, turning the kill switch off, confirming a policy revision or a gateway, rejecting a pending revision (that drops the denies and limits it added) or revoking a gateway (that gives it limit counters of its own) with a session needs a step-up proof: a challenge bound to the session, the operation, the target and (for revisions) the content hash you reviewed, answered with user verification (biometric or PIN), valid two minutes, used up by its first attempt. Without one, a session can only read, deny, cancel or stop things, which is no worse than the gateway scope. Every approver route is classified by effect, an unclassified one is refused to sessions, and a test runs every session-only route and checks that the rules in force never loosen.
- **Not defended yet: a step-up proves you tapped, not what you meant to approve.** The passkey prompt names no action; only the browser shows it. **An agent that controls the browser you approve in (CDP, Playwright, an extension such as Claude in Chrome) can redirect your step-up to a different action:** you click Approve on action A, it asks for a challenge for action B and sends your tap's proof with B; or it shows a fake "sign in again" page whose passkey prompt is really a step-up for B. The proof is valid, and the audit log says `via: "passkey"`. A CSP does not stop this (it does not apply to the browser's own automation). The fix is a trusted display outside the browser (milestone P2.1b2: approvals of risk 3 or untrusted provenance confirmed in the terminal or on a phone). Until then browser approvals are off by default (`CONSENT_BROWSER_APPROVALS=off`): every session, however it was opened, can only read, deny, cancel and stop, even with a valid proof, and you approve with the approver key from your own terminal. `CONSENT_BROWSER_APPROVALS=on` turns them on, with a warning at startup and a `settings.browser_approvals` audit event each time; do it only if no agent can drive the browser profile you approve in.
- **CSRF:** `SameSite=Lax`, `HttpOnly`, `Secure` cookies; anything that changes state needs the app's own `Origin`, `Sec-Fetch-Site: same-origin` when sent, and a custom header a cross-site page cannot send.
- **DNS rebinding:** the API serves only loopback names and the app's own hostname.
- **Phishing:** passkeys are bound to the app's hostname; a look-alike site gets nothing it can use.
- **Lock-out floods:** nothing counts requests. Only failed proofs are counted, per passkey or per session, and a correct proof always works, so a local flood (from any process, with any `X-Forwarded-For`) cannot stop you signing in or confirming. Failed step-ups past ten a minute get 429 and a summary instead of a record each. A session keeps at most five unanswered challenges (the oldest are dropped), so an agent in the same session can make you tap again, but not stop you.
- **Session theft:** a stolen cookie can read and stop, not loosen (step-up), and it dies seven days after its sign-in however much it is used. `pnpm consent:enroll --reset` ends every session and removes every passkey. Cookies are not separated by port, so the browser also sends the session cookie to any other server on `localhost` (`localhost:8080`, a dev server, one an agent started): that is one way to steal it.
- **Enrolment codes in logs:** the code is traded for a five-minute handle before the passkey ceremony, so it never appears in Better Auth's query strings or tables, and codes, handles and tokens are redacted from the API's logs.

**Rules loosened in the API.** The API decides with its effective rules, which an approver can change. The gateway therefore also applies its own file deny policies (with protected paths and the file kill switch) to every call, whatever the API answered: a call the file denies never runs, an allowed one is reported failed and a held one is withdrawn (`reason: local_deny`).

**Forged proposals.** Whoever holds the gateway's secret can send proposals. They can no longer bring their own policies (P1.4b), but defence in depth still applies: the real gateway runs a due action only if all of these hold:

- it proposed that action itself (recorded in `state_dir`, params hashed);
- the claimed params are exactly the ones it recorded;
- its own rules, evaluated again just before running, do not deny it (kill switch, protected paths, deny policies);
- a staged action matches a confirmed delay policy, and the full undo window has passed by the gateway's own clock;
- a held action was approved through the approver scope.

Anything else is refused and logged at level `error` as `forged or unknown action`. The API hands an action only to the gateway that proposed it.

**Path tricks.** Path parameters are resolved as the OS would (`../`, `~`, `file://`, symlinks including dangling ones, case, Unicode look-alikes, invisible characters, `\`, trailing dots) and denied when they reach `.env*`, `consent.config.json`, `state_dir`, `manifests_dir` or the key files. Writes to a directory holding one of those paths are denied too, and held actions are checked again just before they run ([protected paths](./policies.md#protected-paths)).

**Secrets in reach of the agent.** The gateway secret and the approver secret live in `chmod 600` files outside the workspace, not in `.env`. Their paths are protected from tools. Environment use of the gateway secret needs `CONSENT_DEV_SECRETS_IN_ENV=1` and logs a warning. Tokens live one minute. Held params are encrypted at rest (AES-256-GCM, the action id as associated data) and deleted when the action ends. Logs carry redacted params only.

**Races and replays.** Every transition happens under a Postgres row lock. Cancel vs. timer, approve vs. expiry, the kill switch vs. approvals, and double execution are tested against real Postgres. Each action runs at most once (idempotency key, one claim).

**Silent changes to history.** The audit log is one hash chain (RFC 8785 JSON, sha256) written in the same transaction as each change. The runtime role can only append to it, and triggers stop edits and deletions even by the owner. Signed checkpoints use a key that lives outside the database. Every checkpoint is also appended to a local anchor file outside the database. `GET /audit/verify` finds edits, deletions, truncation (including the newest events deleted along with their checkpoints) and whole-chain rewrites by anyone without the audit key. Rate-limited proposals are summarised per gateway per minute, so a flood cannot flood the log.

**Outages.** API down: only reads run, and a read runs only if its record fits the bounded offline log. Database down: 503, which the gateway treats as down. Never ALLOW by default.

## What we do not defend against yet

**An agent with shell access as the same OS user.** `chmod 600` protects against other users, not against the user's own processes. An approved shell command, or any tool that runs code, can do the following:

- read the key files, `state_dir` and the gateway's memory or environment (`/proc/<pid>/environ`, a debugger);
- act as the gateway: steal due actions so they never run, report false results for them, replay invented offline history into the audit trail, or turn the kill switch on;
- edit the gateway's code or config, or talk to Postgres directly;
- run `pnpm consent:enroll` itself (the approver key is readable by that user) and add its own passkey to the approvals app, then approve anything with it.

Shell tools are risk 3 and asked about every time, but whatever command you approve runs with your full rights: read it first. The fix is Phase 5's OS-user isolation (below).

**A malicious upstream MCP server.** It runs the tool, so it sees the params and can lie about the result. It can name a destructive tool like a read (`get_item` inferred risk 0) unless a user-local manifest pins it. It can change its tools or put instructions in their descriptions (tool poisoning, rug pulls; see the PLAN.md backlog), and it can ignore the idempotency key. Its output is untrusted content, which helps against injection, not against the server itself.

**What a holder of the gateway's secret can still do (after P1.4b).** The API now decides with its own confirmed rules, never with rules sent in a proposal. A gateway-scope caller can only upload a pending revision, and a pending revision only tightens. Even so, such a caller can:

- **Create proposals** that are never executed. Under a made-up gateway id they are counted on their own and rate-limited (20 a minute per id, 60 for all unconfirmed ids). Under your real gateway's id, which it can only read from `state_dir` (a protected path), they would count against your limits; revoking that gateway (`POST /gateways/<id>/revoke`) cancels what it holds and stops that.
- **Upload a stricter pending revision**, for example one denying everything. That is a denial of service until you reject it (`POST /policies/revisions/<id>/reject`). It is no worse than turning the kill switch on, which gateway scope may also do. It cannot undo your own gateway's pending tightening: each gateway has its own pending revision, and every one of them tightens.

**Other gaps:**

- the approvals app's screens arrive in P2.1b–f; until then a passkey session works against the API, and scripts use a hand-minted approver token. The password + TOTP fallback is P2.1a2;
- the browser is not a trusted display: whatever controls it (an agent driving it, an extension, an XSS in the app) can show you one action and get your passkey proof for another (above). The CSP (P2.1b) covers XSS only; the trusted-display milestone (P2.1b2) is the fix, and `CONSENT_BROWSER_APPROVALS=off` (the default) the stopgap;
- audit checkpoints are anchored in a local file, not remotely yet: someone with a shell as the user could delete the newest events and edit both the database and that file. The log is also append-only, so a GDPR erasure request needs crypto-shredding (backlog);
- one key version (no rotation yet);
- two gateway processes sharing one `state_dir` can overwrite each other's records (fail closed: actions are refused, never run twice);
- a compromised MCP client, a compromised API host, and network attackers against a non-loopback deployment.

## Planned fixes

| Fix                                                                                                                                                                                                                 | Closes                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| **P1.4b** (done): policies and limits stored in the API, approver-only confirmation; the gateway config is a sync source                                                                                            | Policies sent per request; forged proposals using up limits                                       |
| **P1.5** (done): hash-chained, append-only audit log with signed checkpoints                                                                                                                                        | Silent edits to history                                                                           |
| **P2.1a** (done): passkey sign-in in the API, enrolment with the approver key, step-up on loosening operations, CSRF and DNS-rebinding checks                                                                       | `curl` approvals; an agent driving a signed-in browser                                            |
| **P2.1b2**: trusted display. Approvals of risk 3 or untrusted provenance are confirmed outside the browser (`pnpm consent:approve <id>` with the full preview in the terminal, or a phone push with action buttons) | An agent driving your browser redirecting a step-up to another action                             |
| **P2.1b–e**: the approvals app's screens, CSP, web push (moved into P2.1b2); P2.1a2 the password + TOTP fallback                                                                                                    | No UI yet                                                                                         |
| Backlog: tool definition pinning and description scanning                                                                                                                                                           | Rug pulls, tool poisoning                                                                         |
| **Phase 5**: Rust daemon running as its own OS user, which owns the secrets, state and API, with an encrypted token vault; the agent and its tools run as another user                                              | Shell access as the same user: reading keys, state or process memory, or running `consent:enroll` |
