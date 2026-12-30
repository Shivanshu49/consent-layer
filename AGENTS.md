# AGENTS.md

## Rules for every session

```
You are building Consent Layer, described in README.md and PLAN.md. Read both before starting.
- TypeScript strict mode, pnpm workspaces, Turborepo. Python 3.12 with uv for Python packages.
- Every new module gets unit tests (Vitest / Pytest). Run lint, typecheck and tests before finishing.
- Validate all external input with Zod (TS) or Pydantic (Python).
- Never log secrets, tokens or full email bodies. Fail closed: on any error in decision logic, return ASK.
- Show me a diff summary before committing. Do not push or merge without my explicit approval.
- Keep changes scoped to the task. If something in PLAN.md is ambiguous, ask before guessing.
```

## Workflow

- **On the branch `next`, [another workflow](#agreed-decisions-2026-12-27-everything-that-is-open-on-next) replaces the three lines about approval below.**
- Work through PROMPTS.md in order; each prompt is one milestone.
- Per milestone: plan the files, implement with tests, run `pnpm lint && pnpm typecheck && pnpm test && pnpm build` until green, then stop and report (what was built, diff summary, test results, deferrals and own decisions).
- Wait for approval before committing and before starting the next milestone.
- Never push, merge, publish packages or open PRs without explicit approval.
- Never commit secrets; only `.env.example`.
- Update CHANGELOG.md and tick the matching PLAN.md checkboxes when a milestone finishes.

## Agreed decisions (2026-11-25)

- **DELAY source (Phase 1):** policies have `effect: "deny" | "delay"`. Deny rules run at step 2. Delay rules run after step 4, only for risk <= 2 and provenance != `untrusted_content`.
- **Injected send:** untrusted + risk 2 stays ASK (rules as written). The demo reports "Held: ... came from an email, not from you. Not sent." Param-copy taint does not escalate to DENY (it would break normal replies).
- **Executor:** the gateway executes tool calls (it owns upstream connections). DELAY returns to the agent immediately ("scheduled, action id X"). When the timer fires the API moves `staged -> executing` under a row lock; the gateway long-polls, executes with the idempotency key and reports `done`/`failed`. A lease timeout marks abandoned executions `failed`. Approved ASKs use the same path.
- **State machine:** add `pending_approval -> cancelled` (kill switch). `decided` is a column, not a stored status. Approve is refused while the kill switch is on.
- **Provenance (P1.3):** every upstream tool result is untrusted. Session taint (key: MCP session id, `default` for stdio) lasts for `provenance.taint_calls` calls, default until `_meta["consent-layer/user_turn"]` changes (Claude Desktop never sends it). Copy detection (email addresses, URL hosts, 21+ char runs via rolling hash) persists across turns. Untainted calls are `agent`; `unknown` is only used before tracking exists. `provenance_detail` explains the tag and never quotes copied text.
- **Manifests (two trust levels, spec section 4):** user-local `manifests/` files are authoritative and MAY lower risk below inference. Server-embedded `_meta["consent-layer/manifest"]` and MCP hints may only RAISE risk above inference; an embedded `action` outside `<server>.` is replaced with `<server>.<tool>`. Embedded manifests are rebuilt field by field, never spread: `params_preview` is dropped, `undo_window_sec` may only lengthen the 120 s default, `description` is labelled unverified. Unsupported `manifest_version`: local file -> reject the whole directory; embedded -> ignore it, still apply hints. Alias map in `consent.config.json` maps `(server, tool)` to a local manifest action.
- **Name inference (P1.1/P1.2, spec section 5):** tokenize snake/camel/kebab-case, match whole tokens (`*` entries prefix-match), never raw substrings. Ship with a test table.
- **LLM provider:** Anthropic via the official SDKs (`@anthropic-ai/sdk` in TS, `anthropic` in Python), behind a small `LLMProvider` interface so OpenAI can be added later. Read `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL` from env; never hardcode either; fail with a clear error if `ANTHROPIC_MODEL` is unset. First used in P2.2 (plain-English policies): use structured outputs (`output_config.format` / `messages.parse()`), not forced tool use, and check `stop_reason` (`refusal`) before reading content.
- **Gateway:** exposes tools as `server__tool`. Logs JSON to stderr (stdout is the stdio JSON-RPC channel). Params not in `params_preview` are `[redacted]`; no manifest means all params redacted. DENY = `CallToolResult` with `isError: true` and the reason.
- **Limits:** blast-radius limits are defined in policy config with explicit param paths. ALLOW, ASK and DELAY actions all count (an agent must not queue past a limit); DENY does not; identical retries count once. In-memory until P1.4, then Postgres. P1.4 must release the count when a held action is cancelled, denied by the user or expires.
- **Policy matching (fail closed):** deny conditions hold if ANY value matches, delay conditions only if EVERY value matches; a missing param never matches. Text is NFKC-normalised, zero-width-stripped, trimmed, lowercased, with `Name <addr>`/quoted/`mailto:` reduced to the address; lists split on `,`/`;`/line breaks outside quotes, and run-together addresses split apart. Numbers parse `1,500`, `$1500`, `1500 USD`; recipient objects give their address leaves (any key, incl. Graph `{ emailAddress: { address } }`). A value a rule cannot read never ALLOWs and never silently DENYs: it escalates to ASK (`needs_review`, "couldn't read <param>, needs your review"), skips delays, and lets earlier rules (kill switch, readable deny match, limits) win; untrusted provenance at risk >= 2 with an unreadable value is DENY.
- **Name inference:** read-only (risk 0) only if the first word is a read verb and no other word is a write or dangerous verb.
- **Kill switch hot reload:** the gateway polls `consent.config.json` and applies `kill_switch` live, and uploads `policies`/`limits` changes as a revision (P1.4b); other changes need a restart. An invalid or missing file forces the kill switch ON until the file is valid again.
- **Held actions (P1.2 -> P1.4):** ASK and DELAY return a non-error "Not run yet" result and never run until P1.4 adds approval and the delay queue. The gateway drops upstream `outputSchema` from `tools/list` so held results stay valid.
- **Timings:** ASK expires after 1h (configurable). DELAY uses `undo_window_sec`, default 120s.
- **Storage:** Drizzle ORM. Audit log is one global chain under a Postgres advisory lock; a trigger blocks UPDATE/DELETE. Payloads are redacted.
- **Auth:** gateway -> API uses a short-lived HMAC-signed token; secret from env.
- **Toolchain:** Node 24, pnpm 9 (`packageManager`), TypeScript 6.0 (typescript-eslint does not support 7 yet), Python 3.12 via uv. Package scope `@consent-layer/*`. MCP: the v2 TypeScript SDK (`@modelcontextprotocol/server` + `@modelcontextprotocol/client`), the stable successor to the `@modelcontextprotocol/sdk` package PLAN.md names; it serves both the 2025 and 2026-07-28 protocol eras. Telemetry off when running tools locally (`DO_NOT_TRACK=1`, `NEXT_TELEMETRY_DISABLED=1`).
- **Licensing:** MIT for `spec/` and `packages/sdk-*`, AGPL-3.0 elsewhere. `sdk-ts` must never import `core` or `gateway`.

## Agreed decisions (2026-11-26, P1.4)

- **Kill switch:** ON if the config file or the API says so. Turning it ON (either scope) cancels all staged and pending actions and fails due actions not yet started; turning it OFF (approver scope only) never revives them (they stay `cancelled`, reason "kill switch").
- **Held params:** in Postgres, AES-256-GCM, random 96-bit nonce per record, key from `CONSENT_DATA_KEY` (32 bytes, validated at startup; refuse to start if missing or weak), a `key_version` column, the action id as AAD. Ciphertext deleted on reaching a terminal state, plus a periodic sweep. Never log params or ciphertext.
- **Decisions in the API:** the gateway sends each call with its policies, limits and protected paths; the API counts limits, decides and records in one transaction (one global advisory lock until multi-user). Allowed calls are recorded too. The idempotency key is the action id.
- **Tokens:** two scopes, two secrets, each in its own `chmod 600` file outside the workspace. Gateway scope (`~/.config/consent-layer/service.key`, env only with `CONSENT_DEV_SECRETS_IN_ENV=1` and a warning): propose, claim, result, withdraw a lost proposal, cancel-held, replay, the status of its own action in one word (2026-12-30), kill switch ON. Approver scope (`~/.config/consent-layer/approver.key`, never from the environment): approve, deny, cancel, read, kill switch OFF. The gateway never loads the approver secret and refuses to start if `CONSENT_APPROVER_SECRET` is in its environment.
- **The gateway runs only its own proposals:** it records each held proposal in `state_dir` (params hashed) and runs a claimed action only if it proposed it with exactly those params, its own rules re-evaluated now do not deny it, and it came due properly: staged through one of its own delay policies after the full undo window (its own clock), or held and approved via the approver scope. Otherwise: refused, logged at error level as "forged or unknown action". Gateway ids persist in `state_dir`; the API hands an action only to the gateway that proposed it.
- **Command execution:** tools whose tool, server or embedded-manifest action names say they run commands or code (`exec*`, `shell*`, `bash`, `terminal*`, `eval*`, `run_command`, `run_script`, ...) default to risk 3; only a user-local manifest may lower it.
- **Threat model:** `docs/THREAT_MODEL.md`, updated with each security change. Next: P1.4b (policies and limits stored in the API, approver-only writes).
- **Protected paths (core rule 1b, after the kill switch):** deny path-like params resolving (normalised, symlinks followed, case-insensitive) to `.env*`, `consent.config.json`, the config file, `state_dir`, `manifests_dir`, the approver secret file. Re-checked before a held action runs.
- **Execution:** a due action no gateway picks up is marked failed after the lease (10 min), never run late. A proposal whose reply was lost is withdrawn and never run. Cancel works on staged and pending actions.
- **API unreachable:** risk-0 calls may run; everything else returns "Not run: Consent Layer API unreachable". The file kill switch, the API's switch as last seen, and local deny policies still apply; a read a limit applies to is refused. Offline events are buffered on disk (bounded) and replayed; health check with backoff. A full buffer stops offline reads (fail closed) instead of dropping records.
- **API:** listens on 127.0.0.1; `/health` checks Postgres only. DELAY tells the agent "Scheduled (action X) … at <time>".
- **Integration tests:** Testcontainers in a separate `test:integration` task; plain `pnpm test` needs no services. Podman setup in CONTRIBUTING.md; CI uses GitHub's Docker.

## Agreed decisions (2026-11-27, P1.4b)

- **Policies and limits live in the API**, versioned as revisions. Gateway scope may upload a revision (from `consent.config.json`, at startup and on change) and read the effective rules; only the approver may confirm a revision or a gateway. Proposals carry no policies or limits (rejected if they do).
- **Tighten now, loosen on confirm:** the effective rules are the confirmed revision plus whatever any pending revision makes stricter. Each gateway has at most one pending revision and an upload replaces only its own, so no upload can undo another's tightening. Deny policies and limits from all of them apply at once (union); a delay applies only if the confirmed revision and every pending one have it. The approver can reject a pending revision. Removing a deny or a limit, raising a limit, or adding a delay waits for the approver. Before any confirmation, the uploaded file counts as stricter-only.
- **Confirming:** `POST /policies/revisions/:id/confirm` with an approver token and the revision's `content_hash` (sha256 of its canonical JSON), so you confirm exactly the content you reviewed. Since M14 also with `against`, the confirmed revision that you compared it with.
- **Limit accounting:** limits are shared across confirmed gateways. A gateway is confirmed when the approver confirms a revision it uploaded, or confirms it directly. Any other gateway id is counted on its own, separately, and is rate-limited tightly, so forged ids cannot use up the user's limits. Proposals over a rate limit get 429, are not recorded, and are logged.
- **Gateway re-check before execution** uses the API's effective rules (fetched fresh, cached as fallback, refused if neither) plus the gateway's own file deny policies; delay policies come only from the effective rules.

## Agreed decisions (2026-11-27, P1.5)

- **Audit log:** one global chain in `audit_events`: `hash = sha256(prev_hash + JCS(event))` with RFC 8785 canonical JSON, `seq` contiguous from 1, appends serialised by a Postgres advisory lock, written in the same transaction as the change. Actors: `agent`, `user`, `system` (timers). Payloads are redacted summaries only; offline replays keep their original timestamp with `source: "offline_replay"`.
- **Checkpoints:** every 100 events or 5 minutes, `HMAC(audit key, seq + head hash)` in `audit_checkpoints`. The audit key lives in a `chmod 600` file (`~/.config/consent-layer/audit.key`), differs from the other keys and is never stored in the DB. `/audit/verify` checks the chain and the checkpoints (truncation, whole-chain rewrites, missing checkpoints).
- **Two DB roles:** a migration role (owner, DDL) and a runtime role with only INSERT/SELECT on the audit tables, not the owner, so it cannot disable the append-only triggers. Without `MIGRATION_DATABASE_URL` one role does both (dev only, warned).
- **Access:** `GET /audit` and `/audit/verify` are approver-only.
- **Anchor file:** every checkpoint is also appended (after commit, append-only open, `chmod 600`, protected path) to `~/.config/consent-layer/audit-checkpoints.log`; `verify` reports a checkpoint in the file but missing from the DB as truncation. A remote anchor is the backlog's real fix.
- **Rate-limited proposals:** one `proposal.rate_limited` summary per gateway id per minute (count, first/last time), at most 20 ids a minute plus one `.others` summary; no per-request events. Duplicates stay unrecorded.

## Agreed decisions (2026-11-27, P2.1)

Design: `docs/design/specs/2026-11-27-approvals-pwa-design.md`.

- **Auth lives in the API**, not in Next.js: Better Auth with passkeys, mounted on the API's Express instance under `/auth`. Next.js only serves the UI and forwards `/api/*`; it holds no secrets. One user (`owner`), no sign-up.
- **Enrolment uses the approver key:** `pnpm consent:enroll` signs an approver token and gets a one-time link (`POST /enrollments`, Bearer only, never a session). Every new credential needs a code, even from a signed-in session. `--reset` removes every passkey and session.
- **A session is the approver** on approver routes (never gateway routes, never `@BearerOnly` ones), with CSRF checks (app `Origin`, `Sec-Fetch-Site: same-origin` if sent, `x-consent-csrf: 1`). 7-day sessions.
- **Step-up (option A):** approve, kill switch off, confirm revision and confirm gateway need a single-use passkey proof bound to the session, operation, target and (revisions) content hash; 2 minutes; used up by its first attempt; TOTP code for the fallback (P2.1a2). Bearer approver tokens are exempt. Audit records `via`.
- **Approve/Deny keep fixed positions on every card** (Deny left, Approve right); only the emphasis (filled vs outline) follows risk and provenance.
- **Keys:** `session.key` (`CONSENT_SESSION_SECRET_FILE`) like the others: `chmod 600`, distinct, protected path, never from the environment. `vapid.key` the same way in P2.1f.
- **Origins:** `CONSENT_WEB_ORIGINS` (default `http://localhost:3000`) drives RP ID, CSRF, Host allowlist and CSP. One hostname for all origins (Better Auth takes one RP ID), never an IP; http only for localhost.
- **Phone access later** via a private tunnel (Tailscale Serve); relay for Phase 4; never a public tunnel.
- **Milestones:** P2.1a passkey auth (API), P2.1a2 password + TOTP fallback, P2.1b web shell, P2.1b2 trusted display for approvals and enrolment (added after review; web push, formerly P2.1f, moves into it), P2.1c inbox, P2.1d timeline, P2.1e revisions and gateways.
- **Dependencies are pinned to exact versions**, each listed below with its maintenance status when added.

### Dependencies (P2.1)

| Package                  | Pinned | Licence | Maintenance (checked 2026-11-27)                                                                                                                                                                                                                 |
| ------------------------ | ------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `better-auth`            | 1.7.28 | MIT     | Active: company-backed team, frequent releases (1.7.28 on 2026-11-24), first published 2024-04. Upgrade with `@better-auth/passkey` in lockstep; re-run `auth.int.test.ts` and `step-up.int.test.ts`.                                            |
| `@better-auth/passkey`   | 1.7.28 | MIT     | Same team and release train as `better-auth`.                                                                                                                                                                                                    |
| `@simplewebauthn/server` | 13.3.3 | MIT     | Active, widely used, mostly one maintainer. 14.x exists (14.1.0, 2026-11-06), but `@better-auth/passkey` 1.7.28 depends on `^13.3.2`: pinned to 13.3.3 so the plugin and our step-up verify with one copy. Move to 14 only when the plugin does. |

## Agreed decisions (2026-11-27, P2.1a review fixes)

An independent review of P2.1a found 3 high, 1 medium and 5 low issues. Fixes, one commit per group:

- **Routes are classified by effect (H1).** Anything whose result can loosen (fewer denies, higher or removed limits, added delays, separated limit counters, a held action released, kill switch off) needs step-up with a session: approve, kill switch off, confirm revision, confirm gateway, reject revision, revoke gateway. Session-only routes are marked `@Effect("none")` or `@Effect("tightens")`; an approver route marked neither is refused to sessions. `session-routes.int.test.ts` runs every session-only route and checks nothing loosens; a new route must be added there.
- **The gateway applies its file deny policies to every call** (with protected paths and the file kill switch), after the API's answer: allowed → reported failed, held → withdrawn with `reason: local_deny`.
- **Audit `via` on every approver action (L3):** `"token"`, `"session"` or `"passkey"`.
- **No lock-outs (M1, L1):** Better Auth's IP limiter is off and `X-Forwarded-For` is never read (no trusted forwarder exists yet; on loopback one cannot be identified by address, so P2.1b's forwarder must authenticate itself). Only verified failures count, per passkey (sign-in, summarised per minute) or per session (step-up: 10 recorded a minute, then 429 and a summary). A correct proof is never refused. (Second review: asking for challenges is now budgeted at 10 a minute per session, a bound on database rows only. An agent sharing your session can keep you from confirming there (availability only; it can never forge a confirmation). Use a session or browser profile it doesn't control, the approver key, or (P2.1b2) the trusted display.)
- **Sessions are absolute (L2):** 7 days from sign-in, never extended by use. Docs say cookies are shared by every `localhost` port.
- **Enrolment codes never reach Better Auth (L4):** the page trades the code (once) for a five-minute handle at `POST /enrollments/redeem`; the ceremony's `context` is the handle. Codes, handles and tokens are redacted from logs; Better Auth logs through the API's logger.
- **Audit failures never block sign-out (L5)** (logged at error); a registration that creates a session records `auth.sign_in` with `via: "enrollment"`.
- **Enrolment finishes in the terminal (H2):** a new passkey is inactive (no sign-in, no step-up, no session) until `consent:enroll` shows its creation time, AAGUID and provider and the user answers `y`; anything else deletes it; unanswered after ten minutes, the sweep deletes it. `pnpm consent:passkeys list | revoke <id>` (approver key; revoke ends every session). AAGUID audited. Provider names come from a small built-in table: the community AAGUID list has no licence and is being retired, FIDO MDS is the backlog item. Enrol and approve in a browser profile no agent controls.
- **The browser is not a trusted display (H3).** A step-up proves presence, not intent: an agent controlling the same browser can redirect it to another action. Stated plainly in the threat model. P2.1b2 (before P2.1c): approvals of risk 3 or untrusted provenance confirmed outside the browser (`consent:approve <id>` with the full preview, or phone push with action buttons). Shipped now: `CONSENT_BROWSER_APPROVALS=off` (API env) refuses every step-up operation to sessions.
- **Before the second review:** an unknown authenticator (no AAGUID, or not in the table) must be activated by typing `activate`, after a loud warning; every enrol prompt reminds the user to have just approved with their own device. At most five unanswered step-up challenges per session (oldest dropped). P2.1b's first task: the Next.js forwarder authenticates to the API with a shared secret from a key file, never the environment.

## Agreed decisions (2026-11-27, P2.1a second review)

The second review confirmed H1, M1 and L1-L5 fixed, found H2 bypassable and H3 still open. One commit per group:

- **Browser approvals are off by default** (`CONSENT_BROWSER_APPROVALS=off`, fail closed): every session, however it was opened, is refused every step-up operation and `POST /step-up`, proof or not. `on` is opt-in, logged as a loud warning and audited (`settings.browser_approvals`) at every start.
- **Enrolment swap is not defended yet (H2 bypass):** an agent controlling the enrolment browser can rewrite `verify-registration` with its own key and the user's AAGUID, flags and transports; the terminal cannot tell. Listed under "not defended yet" in the threat model. P2.1b2 moves enrolment to a trusted display too: QR code to the phone (private tunnel), or a libfido2 ceremony in the terminal for security keys.
- **The terminal is the trusted display, so it prints nothing raw:** core `forTerminal()` strips escape sequences (CSI, OSC, 7- and 8-bit), C0/C1 controls and DEL, and bidi controls, and caps a field at 200 characters. Every CLI print of stored or attacker-influenced data uses it (`consent:enroll`, `consent:passkeys`, API error messages, `consent:approve` when it comes).
- **Step-up challenges are budgeted:** ten a minute per session (counted before validation; past that 429, nothing created or evicted); the five-newest eviction happens only within the budget. Documented honestly: whoever holds the session cookie can still use up that session's budget (a denial of service, never a confirmation).
- **Sign-in challenges are bounded:** `generate-authenticate-options` is refused (403) unless `Sec-Fetch-Site: same-origin` or the app's `Origin` (one must be present, neither may be foreign); `auth_verification` keeps at most 100 rows, oldest dropped whenever a ceremony starts. The P2.1b forwarder must pass both headers through.
- **The gateway holds what its own rules cannot read:** a file deny policy that cannot read a value (`needs_review`, or `fail_closed`) makes the proposal carry `hold_for_review`; the API turns ALLOW/DELAY into ASK (`gateway_review`), never loosens; the gateway refuses an ALLOW of such a call (fail closed). A risk-tier ASK is not a hold.
- **Nits:** an enrolment's credential id must be new (no passkey has it; unique across enrolments, migration `0008`), so "Activated" is only ever said of the passkey that enrolment inserted. `0008` ends every session (opened before activation existed).
- **Passkey transports are WebAuthn's only** (`ble`, `cable`, `hybrid`, `internal`, `nfc`, `smart-card`, `usb`; at most seven): refused at registration otherwise, before the passkey exists. The terminal sanitiser still applies to everything printed.

## Agreed decisions (2026-11-28, P2.1 re-plan)

Design: section 11 of `docs/design/specs/2026-11-27-approvals-pwa-design.md`.

- **The desktop browser views and tightens** (inbox, timeline, audit verify, deny, cancel, kill switch on). **Approving and every other loosening operation happen on a trusted display only:** the terminal (approver key) now, a paired phone next.
- **Order:** P2.1b2a CLI approvals, P2.1b web shell, P2.1c inbox and timeline, P2.1b2b phone. Each gets an independent read-only review before push. Backlog: P2.1a2 (password + TOTP), revisions and gateways screens, libfido2 terminal enrolment.
- **CLI approvals (P2.1b2a):** `consent:approve [<id>]`, `consent:deny <id>`, `consent:kill-switch [status|on|off]`, `consent:revisions [<id> [confirm|reject]]`, `consent:gateways [<id> confirm|revoke]`. Full preview through `forTerminal()`; cut and hidden values called out; non-ASCII values also shown as code points. Confirm by typing the operation's word; anything else, or a non-TTY stdin, sends nothing. Ctrl-C or EOF at any prompt (also `consent:enroll`): nothing sent, exit 130. Every printed line and question goes through `forTerminal()`, no exceptions. No API changes.
- **Protected commands (P2.1b2a):** core rule 1c, `protected_command`, DENY for command-running tool calls that reference the Consent Layer CLIs (`consent:*` and their entry files), core's key helpers or a protected path (a bare `consent-layer` mention is ASK, `needs_review`, the reason naming it), after normalising (NFKC, invisible characters, case, escapes, quotes, `$HOME`/`~`, globs). Base64-looking blobs are decoded and checked, and count as unreadable (`needs_review`). Best-effort; same-user shell access is still Phase 5.
- **Forwarder (P2.1b):** `forwarder.key`, a sixth key like the others; one-minute HMAC token from Next 16's `proxy.ts`; the API ignores `x-forwarded-*` unless it verifies, and answers 401 to a bad token.
- **Phone (P2.1b2b):** Tailscale Serve; one origin (the `ts.net` one, desktop included; desktop passkeys re-enrolled once). Passkeys and enrolments carry a `channel`. A phone approval needs the passkey step-up **and** a signature from a non-extractable WebCrypto device key created at phone enrolment, over challenge + operation + target + content hash. A missing or invalid device key means "Re-pair this phone" and a refusal, never passkey-only; re-pair with `consent:enroll --phone`. `consent:passkeys list` shows channel and device-key fingerprint; revoke removes both. The phone's approval page fetches the action itself, never data from the desktop. Desktop passkeys never get step-up; `CONSENT_BROWSER_APPROVALS` is removed. Push text has no parameter values; tapping opens the approval on the phone.

## Agreed decisions (2026-11-28, P2.1b2a review)

- **Rule 1c is a net for literal mentions, not a sandbox.** It fails closed: any cap (strings, depth, path words, brace expansions) gives `needs_review`, never a skip. A path holding a key (outside the workspace) is `needs_review` naming it; simple braces are expanded (a hit is DENY). Obfuscation tools (`base64 -d`, `xxd -r`, `rev`, `tr` ranges, `eval`, `printf %b`, `${!var}`) are `needs_review`.
- **Writes** (risk >= 1, a path param): text that would reach Consent Layer, and files that run later (`.git/hooks/*`, `package.json`, `Makefile`, shell rc/profile files, executable `.sh`; also shell `>`/`>>`/`tee`), are `needs_review`, never DENY. Bundled write manifests preview the content (clipped).
- **CLI entry files** by resolved path against the installed ones (`protected_paths.cli_files`, from the gateway); bare `approve`/`enroll`/`passkeys` only as an argument to `node`/`tsx`/`bun`/`deno`. A search or log segment (`grep`, `rg`, `git log`, ...) that only mentions a CLI name or key helper is `needs_review`; key paths stay DENY. Generic key names need their `consent-layer/` directory; `approver.key` and `audit-checkpoints.log` match alone.
- **CLIs:** Ctrl-C anywhere exits 130 (says if a request may have gone through); 30 s request timeout; a revision is shown and confirmed only if `policySetHash({policies, limits}) === content_hash`.
- **Docs are honest:** literal mentions only; a fake pty plus the typed word is not a barrier against code running as you; P2.1b2a closes the step-up redirect only with browser approvals off. Recommended setup: agents as another OS user or in a container.
- **P2.1b2b adds:** once a phone is paired, approve, kill switch off and confirm need the phone by default; the approver key is kept for enrolment and recovery only.
- **Backlog:** H1b (check the files a command names), L3 (manifest `runs_commands`), L6 (async, time-boxed path resolution), rule 1b's caps failing open.

## Agreed decisions (2026-11-28, P2.1b2a third review)

- **Written content is never stored or logged:** content keys (`content`, `edits`, `oldText`/`newText`, `patch`, `files[].content`, any depth) are `[content: N bytes, sha256 …]` in every preview, log, actions row and audit event, whatever a manifest lists; denied writes carry none. Only held params (encrypted) have it. `GET /actions/:id/content` (approver token only) decrypts it for the approval view, secrets redacted, secrets files never shown.
- **Rule 1b fails closed:** more than 1,000 values or nesting deeper than 32 is DENY. Any value that looks like a path counts whatever its param (`/`, `~/`, `./`, `../`, `file:`, drive letter, `.env*`, `consent.config.json`, a protected name); written content never does. A bare distinctive name names its file.
- **Rule 1c is linear:** obfuscation tools by tokenised words in command position (quote-aware reader); strings over 64 KB `needs_review` unread; braces only up to 8 KB; 2 MB per call. `cd` is tracked across segments; `node -e/--eval/-p` imports of entry files are DENY; `--pager` like `--pre`; object keys checked.
- **CLIs:** errors through `forTerminal()`; ids in API replies validated; the list pages with `--after` (`GET /actions?after=`).
- **Recommended setup:** you own the MCP client, gateway, API, keys and `state_dir`; only upstream tool servers run as another user or in a container.

## Agreed decisions (2026-11-28, P2.1b2a fourth review)

- **Rule 1c is frozen.** Only fail-open, crash and performance bugs get fixed; new bypass tricks go to THREAT_MODEL's accepted gaps.
- **Rules 1b and 1c run in a pool of 3 worker threads** (`protected-checks.ts`), at most 50 ms per call once a worker has it (`CHECK_BUDGET_MS`); `decide()` is async. At most 32 calls wait, each at most 100 ms once the pool has loaded; a full queue turns a call away at once, without queueing it ("checks are busy"). A call whose checks did not finish for any reason (out of time, a crash, a worker that would not start, params it could not hand over, busy): a read (risk 0) whose rule 1b had not finished is DENY, anything else `needs_review`. An overrunning worker is replaced at once; a new worker runs both rules once before it says it is ready. The kill switch skips the pool. The API works the checks out before its transaction and passes them as `checks`.
- **Rule 1b:** a path-like value over 4,096 bytes is never resolved (DENY for reads, review for writes; a readable hit still wins); more than 1,000 values is DENY before any is resolved. Symlinks are followed by bisecting for the deepest existing part (the 40-hop cap now counts links, not segments).
- **Rule 1c:** each segment's script is built once and re-reads count against the 2 MB scan budget; `globRegex` never throws (brackets handled, a regex error is a review note, the other words are still checked); a path word over 4,096 bytes is a review note.
- **Credentials:** `database.url`, `migration-database.url`, `redis.password` and `data.key` are `chmod 600` files in `~/.config/consent-layer` (`CONSENT_*_FILE` to move them), refused from the environment unless `CONSENT_DEV_SECRETS_IN_ENV=1` (warned); Redis without a password is refused. Compose reads `postgres.password`, `postgres-app.password` and `redis.password` from `CONSENT_CONFIG_DIR`. All are protected paths. Preferred: Postgres over a unix socket with peer auth. Recommended setup: your home directory and `~/.config/consent-layer` closed to the agent user.
- **Write previews:** on a write (risk >= 1, a path param), every text param but its paths and `message`, `branch`, `owner`, `repo`, `encoding`, `mode` is only its size and sha256, whatever the manifest lists; a write to a secrets file previews nothing.
- **`consent:enroll`** shows the link only if it is exactly `<a CONSENT_WEB_ORIGINS origin>/enroll#<code>`, through `forTerminal()`.
- **Backlog:** L3, an HMAC (not a plain sha256) for the params hash in `proposals.json`.

## Agreed decisions (2026-11-28, P2.1b2a fifth review)

- **Rule 1b, directories:** a directory that holds a secret protected path (keys, credentials, `~/.config/consent-layer`, which is protected itself) is DENY at any risk. One that holds only the config file, `state_dir` or `manifests_dir` (the project, where the docs put the config) stays readable, or the project could not be listed; writes to it stay DENY except through context params (`repo_path`, `cwd`, `workspace`, `project`). Protected paths carry `secret`, set by the gateway.
- **Rule 1b, resolution:** both `path.resolve()` and kernel-style (symlink before `..`) forms; `~name`; `file:` only as `file:///` or `file:/`, no host, no `%2F`/`%5C`, else DENY; `/proc/<pid>/cwd|root|fd|map_files` and link loops unresolvable (read DENY, write ASK).
- **Rule 1c:** line continuations joined; loading Consent Layer's code from a runtime is DENY (instead of naming helpers); reading a CLI entry file is allowed only for plain readers with nothing in the command that runs or keeps it.
- **Trusted display:** `GET /actions/:id/params` (Bearer, approver) returns every held param; only known credential formats are masked; secrets files are shown with a warning; `--full` for no clipping. Logs, preview and audit keep their redaction.
- **provenance_detail:** values only as fingerprints (first 3 chars, length, sha256 prefix). **Denied calls:** no content summary.
- **Re-check before running:** unfinished checks never run an action and never call it forged; retried within the lease.
- **`pnpm consent:doctor`** checks the recommended setup; read-only, prints names and modes, never values.
- **No secrets in `consent.config.json`:** server tokens are credential files in the key directory, named as `"env": { "NAME": { "file": "<name>" } }` (plain names, no paths), read at startup with `readSecretFile`. A literal secret-looking value (core `secretsInConfig`: env by name or format, args, URLs) stops the gateway; with `CONSENT_DEV_SECRETS_IN_ENV=1` it starts with an `error`-level warning. Doctor runs the same check.

| Package | Pinned              | Licence | Maintenance (checked 2026-11-28)                                                                                                                                       |
| ------- | ------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tsx`   | 4.23.15 (dev, core) | MIT     | Latest release (2026-09-20), first published 2015; already in the lockfile as a vite peer. Only loads the worker's TypeScript in core's own tests; dist never uses it. |

## Agreed decisions (2026-11-29, P2.1b2a sixth review)

- **`XDG_CONFIG_HOME`** counts only as a non-empty absolute path (XDG spec), in core and in `infra/check-secrets.sh`; compose's default is `${CONSENT_CONFIG_DIR:-${XDG_CONFIG_HOME:-${HOME}/.config}/consent-layer}` (it cannot ignore a relative one; the check script reports the mismatch).
- **Credential file names:** `CredentialFileName` refuses `RESERVED_FILE_NAMES` (core) case-insensitively, also with a suffix; `serverEnv` refuses one of Consent Layer's own files by device and inode. A new key file name goes into `RESERVED_FILE_NAMES`.
- **`infra/check-secrets.sh`** takes compose's arguments and reads the mounts from `docker compose config --format json`, never from `.env`.
- **`readSecretFile`** refuses a file not owned by you (like ssh), everywhere. Setup checks existing files with it.
- **Setup writes** via a hidden temp file (`.<name>.<pid>.<hex>.tmp`, `wx`, fsync), then `link` (new) or `rename` (rotation). Stale temp files matching its own names, and yours, are removed at start.
- **Remote (`url`) servers take no credentials** until the backlog item: the schema says so plainly.

## Agreed decisions (2026-12-10, P2.1b)

Plan: `docs/design/plans/2026-12-10-p2.1b-web-shell.md`.

- **Forwarder:** `forwarder.key` is the sixth key (`CONSENT_FORWARDER_SECRET_FILE`, `chmod 600`, distinct, protected, never from the environment; the API and the app refuse to start without it: "forwarder.key is missing. Run pnpm consent:setup."). The app signs each forwarded request with a one-minute HMAC token (`x-consent-forwarder`); the API answers `401` to a bad one, reads `x-forwarded-host` only after it verifies (checked against `CONSENT_WEB_ORIGINS`) and strips every other forwarded header. Nothing is keyed by address. Session cookies do not require the forwarder.
- **`proxy.ts`:** Host allowlist (`421`); a fresh nonce CSP per request (`'self'`, nonce + `'strict-dynamic'`, no `unsafe-*` in production), incoming `x-nonce`/`content-security-policy` dropped first; `Cache-Control: no-store`, `X-Frame-Options: DENY` and the other headers on every response (every path but `/_next/static` and `/_next/image`, which skip it); `/api/*` forwarded to the API's own address only (path and query set on a copy, else `400`), with a header allowlist (never `Authorization`), bodies at most 128 KB with a `Content-Length` (`413`, `411`); `503` when not configured. The app listens on `127.0.0.1`; `CONSENT_API_URL` must be `http://127.0.0.1:<port>`.
- **Client:** system fonts, inline SVG icons, no CDN, no third-party script. The browser's own WebAuthn JSON methods; `zod/mini` with `z.config({ jitless: true })` (Zod's eval probe breaks the CSP); no other client library. About 150 KB gzip first-load JS per page, almost all Next and React.
- **Copy:** every error says what happened and what to do next; the API's messages are plain text, cut at 300 characters. The enrolment code is redeemed on the press and the hash cleared once the page has loaded (the browser's history can keep the full link; the code is single-use and lasts 10 minutes); success says to go back to the terminal and type `activate`.
- **Kill switch bar:** on in one tap ("Stop everything"), pending until the API answers, never optimistic; off is never a button, only `pnpm consent:kill-switch off` with a copy button. Polls every 5 s while visible. At least 44 px, icon plus text in every state. A skip link is the first Tab stop, "Stop everything" the second.
- **Session gate in the client:** the API is the boundary; the gate only routes.
- **No service worker** until web push (P2.1b2b); no offline cache. **No `channel` column** until P2.1b2b: every passkey is a desktop one.
- **`pnpm test:e2e`:** Playwright (Chromium, CDP virtual authenticator) against the real API, Postgres, Redis (Testcontainers) and `next start`; axe (WCAG 2.2 AA) in light and dark; any CSP violation fails a test. Its own tier, in CI after `test:integration`; `pnpm test` still needs no services. `SCREENSHOT_DIR=<dir>` takes every state's screenshots (light and dark, phone and desktop, reduced motion); never committed.

| Package                | Pinned                       | Licence    | Maintenance (checked 2026-12-10)                                                                                                       |
| ---------------------- | ---------------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `@playwright/test`     | 1.65.2 (dev, web)            | Apache-2.0 | Microsoft, monthly releases (1.65.2 on 2026-12-01), first published 2020. Upgrade with its Chromium (`playwright install`).            |
| `@axe-core/playwright` | 4.14.1 (dev, web)            | MPL-2.0    | Deque Systems, the axe-core team (4.14.1 on 2026-11-24), first published 2021. Used unmodified, in tests only.                         |
| `testcontainers`       | 12.2.2 (dev, web, api, demo) | MIT        | The Testcontainers project (Docker, Inc.), one npm publisher; 12.2.2 on 2026-11-19, first published 2018. Now an exact pin everywhere. |

## Agreed decisions (2026-12-11, P2.1b review)

An independent review found no high or medium issues. Fixed before the push:

- **Kill switch bar:** a counter that each tap increments when it finishes; a status check sent before the last tap finished is ignored. "Stop everything" (icon and text) is there while the first check runs too, still the second Tab stop. A check that turns the bar on while "Stop everything" has focus moves focus to the status text. `stopEverything` returns at once while a tap is on its way. Each has an e2e test.
- **The app's `503`** says only "The approvals app is not configured. Run pnpm consent:doctor."; the reason (it can name a key file's path) goes to the log only.
- **`CONSENT_API_URL`** accepts only `http://127.0.0.1:<port>`.
- **`images: { unoptimized: true }`**: `/_next/image` skips `proxy.ts`, so it answers `404`. docs/api.md lists the exact headers the API receives through the app, the paths that skip the proxy, and what the forwarded host is used for (refusing a host that is not an app origin, nothing else).
- **Enrolment code:** removed from the address bar once the page has loaded; the browser's history can keep the full link (single-use, 10 minutes). Backlog: enrolment by pasted code instead of a link fragment.

## Agreed decisions (2026-12-11, P2.1c)

Plan: `docs/design/plans/2026-12-11-p2.1c-inbox-timeline.md`.

- **The browser views and tightens.** The app calls `GET /actions`, `GET /actions/:id` (an action that left the inbox; P2.1c review), `GET /agents`, `GET /audit/verify`, `POST /actions/:id/deny` and `POST /actions/:id/cancel`, plus P2.1b's sign-in, session and kill switch calls. Never approve, step-up, `GET /actions/:id/params` or `/content`.
- **`GET /agents`** returns `{ agents, truncated }`: the first 200, sorted, `truncated` when there are more; the filter then says "More agents exist. Showing the first 200." `GET /actions?agent=` is an exact match, with an `(agent, id)` index (migration `0009`).
- **Inbox:** the 200 newest waiting actions, oldest of them first; the oldest of those in focus, the rest queued (past 200, "More are waiting" and the CLI; see the P2.1c review). Deny always left; in Approve's place, the same size, "Copy approve command", with the full `pnpm consent:approve <id>` on the line above. The id goes into the command only if it is a ULID.
- **Emphasis:** one of the two is filled with the primary colour: Deny when the provenance is `untrusted_content` or the rule is `needs_review` or `gateway_review`, the copy button otherwise; the other is outlined and neutral. Red is kept for errors and the kill switch.
- **Text from the API:** `plain()` (line breaks as `⏎`, then core `forTerminal()`), rendered as a text node, never HTML or an attribute (filter options are valued by index; status lookups use Maps). Caps: names 200 (the filter 60), preview values 400, reasons 600, messages and audit problems 300 (20 problems listed, then "and N more").
- **Look-alikes:** a preview value with any character outside printable ASCII, as the API sent it, gets a warning icon and "Contains characters this page can't show. Check it in the terminal." (changed at the P2.1c review) The API's own cut markers (a trailing `…`, `…(+N more)`) do not count.
- **Countdowns** (inbox "Expires in", timeline "Runs in") tick every second, hidden from screen readers, which hear them only at 5 minutes, 1 minute and the end, through the page's polite live region (the kill switch bar has its own); a jump past several announces the last one.
- **No optimistic success:** "`<action>` denied. Nothing was sent." and "Cancelled before it ran." only from the API's 2xx reply; a denied id stays out of the inbox, and a cancel reply wins over an older read, until a read agrees. A refused deny or cancel shows the API's reason in `role="alert"`, which gets focus once rendered.
- **Polling:** 5 s while visible, on `visibilitychange`, and at once when the kill switch bar sees the switch change (a tap, or a check that found it changed): it fires `consent:kill-switch-changed` on `window`, so "Stop everything" clears the inbox without waiting for a poll. The timeline pages by 50 with `after`, re-reads the first page and keeps the older pages loaded; `GET /agents` is read on load and when the filter gets focus. Changing the agent starts over and drops replies for the previous one.
- **Words** for risk, provenance and status live in core (`action-words.ts`), shared by the CLI and the app; core exports the browser-safe subpaths `./terminal` and `./action-words`.
- **E2E:** `confirmDelayPolicy()` uploads and confirms a delay policy for `gmail.send`, which also confirms the run's gateway (lifting the 20-a-minute limit on unconfirmed ones); `proposeStaged()` stages an action behind it.

## Agreed decisions (2026-12-11, P2.1c review)

An independent review found 2 medium, 4 low and 4 info issues. All fixed before the push:

- **Timeline gap (M1):** `mergeFirstPage(first, loaded, pageSize)` keeps only the new page when it is full and its oldest id is newer than the newest loaded one; the page says "Newer actions arrived. Older rows were reloaded." (announced once), `end` is false, and "Show older" reads on from the new page. Focus that was on a dropped row goes to that notice.
- **`pnpm consent:cancel [<id> [--full] | --after <id>]`** (M1): the same rules as deny (full decrypted preview, the typed word `cancel`, TTY only, every line through `forTerminal()`); it acts on `staged` only and points a waiting action to `consent:deny`. Same entry file (`approve.js cancel`), so rule 1c needs nothing new.
- **Marker (M2):** the CLI's test, `/[^\x20-\x7e]/`, on the raw value (the API's trailing `…` and `…(+N more)` exempt): "Contains characters this page can't show. Check it in the terminal." `PreviewRow.unusual` replaces `nonAscii`.
- **The card stays (L3):** an action that leaves the list stays on the card with "No longer waiting." and what `GET /actions/:id` says, without Deny or the copy button, until you move on ("Next waiting action", "Close", or a pick from the queue). One that only dropped out of the 200 newest is still waiting and keeps Deny. While the kill switch is on (the change event now carries `detail: { on }`) nothing is kept, so "Stop everything" still clears the inbox.
- **Expiry (L4):** the browser's countdown ends in "Approval window closed." (spoken "The approval window for `<action>` closed."); "Expired. Nothing was run." only after a read shows `expired`.
- **Audit (L5):** a missing anchor file (with checkpoints in the database) and unreadable anchor lines are `problems` (`valid: false`). The app's heading for warnings is "Worth knowing:".
- **Announcements (L6):** each names its action ("`<action>` denied. Nothing was sent."); `LiveRegion` takes an `id`, and a new id replaces the text node, so the same words twice are read out twice.
- **Info:** API error messages go through `plain()` (now in `lib/api.ts`); the agent filter holds a list read while it has focus until blur (the first list applies at once) and resolves the option from the list it rendered; the inbox reads `&limit=1&after=<200th>` when exactly 200 come back (the API's `limit` stays at most 200) and says "More are waiting" only when more exist; an attachments row says "File names: check in the terminal."
- **Re-check (1 medium, 4 low):** keys get the values' test (`/[^\x20-\x7e]/` on the raw path): the app's marker on the row, `key as code points:` in the CLI (`describeParams`, `describeAction`). A "Show older" reply is dropped after a reload or when the last row changed. While a deny is on its way every Deny is `aria-disabled` (`Button`'s `blocked`, not busy); the inbox moves on after a deny only if the card still shows that action. A failed read of a vanished action says "Couldn't check this action. Reload to see it.". `cut` counts the page's own cuts. Backlog: timeline order by a server insert sequence.

## Agreed decisions (2026-12-11, P2.1b2b)

Plan: `docs/design/plans/2026-12-11-p2.1b2b-phone.md`; design section 11.4 (builder's calls there); setup in `docs/phone.md`.

- **The desktop browser views and stops** (deny, cancel, kill switch on; the audit says `via: "session"`), never approves: its inbox keeps Deny and "Copy approve command". **Approving happens on a paired phone or in the terminal**; the phone's screens for kill switch off, revisions and gateways, and the phone being required once paired, are P2.1b2c (after the agent-native adapters).
- **Pairing:** `pnpm consent:enroll --phone` prints a QR code (`uqr`, half blocks, quiet zone 4, `--light`) of `<origin>/pair#<code>`. `/pair` makes the device key first (ECDSA P-256, `extractable: false`, IndexedDB `consent-layer`/`device`/`"key"`, one per browser), sends its public key at redeem and gets a one-time pairing token (5 minutes). The pairing code is Crockford base32 of the first 40 bits of `sha256(canonicalJson({purpose: "consent-layer/pairing/v1", token, fingerprint}))`, shown `XXXX XXXX`, typed in the terminal, never printed there; the API keeps only its sha256 and counts: the third wrong code, or any after 5 minutes, cancels the pairing and deletes the passkey (each mismatch audited). On an iPhone only the Home Screen app pairs. `channel` (`desktop` | `phone`) on enrolments and passkeys; the device key moves to the passkey row at activation. `consent:passkeys remove` deletes a phone's passkey, device key and push subscriptions.
- **Device request proofs** (`x-consent-device: <fingerprint>.<at>.<sig>`): ECDSA SHA-256, P1363, over core `deviceRequestMessage` (domain tag, method, path with query, body or `null`, `at`); ±120 s; accepted once: after the signature verifies, `sha256(fingerprint + "\n" + message)` goes into Postgres `device_requests_seen` until its window ends. `at` strictly increases per browser (`max(now, last + 1)`, kept in IndexedDB). Needed from a session for `GET /actions/:id/params`, `POST /step-up` and the push routes; optional on deny (a proof that is sent must verify, never downgraded; `via: "device"`). `DEVICE_KEY` and `DEVICE_CLOCK` (only after the signature verifies).
- **Step-up only for active phone passkeys with a device key:** asking needs a device proof; the proof is the passkey assertion plus a device signature over core `stepUpMessage` (challenge, op, target, content hash, expiry). `CONSENT_BROWSER_APPROVALS` is ignored with a startup warning.
- **The phone shows the terminal's own lines** (core `describeHeader`, `describeParams`) from `GET /actions/:id/params`; never `/content`. Deny left, Approve right; never optimistic.
- **Web push:** `vapid.key`, the seventh key (a P-256 scalar; like the others; `CONSENT_VAPID_KEY` refused). Pushes are empty; VAPID is an ES256 JWT (`node:crypto`, P1363, `aud` the push origin, 12 h, `sub` `mailto:push@consent-layer.invalid`). Allowlist: `fcm.googleapis.com`, `updates.push.services.mozilla.com`, `web.push.apple.com` (https, 443, no userinfo, no redirects, 10 s). At most one push per subscription per 15 s (one `UPDATE … RETURNING` claim, API clock, leading edge). `404`/`410` deletes it; five newest per passkey; `push.subscribed` and `push.unsubscribed` (`gone`, `limit`, `moved`, `passkey_revoked`) carry the passkey reference, never the endpoint.
- **The notification:** the service worker (`/sw.js`, plain JS, no fetch handler, no cache) signs `GET /push/waiting` and shows one notification, tag `consent-layer-waiting`: "N actions waiting · <agent>" (the newest ask's agent, 60 characters), never the action or a value; "Nothing is waiting now."; any failure the generic text. Tapping opens `/approvals/<id>` when exactly one waits, else `/`. Notifications count as on only when the browser holds a subscription **and** `GET /push/subscriptions/mine?endpoint_sha256=` confirms it; then only a small "Notifications on" line below the inbox's list (a tap that turned them on moves the focus there). Otherwise a compact prompt at the top of the inbox (off, failed, blocked, iPhone outside the Home Screen); "Turn on" drops a stale browser subscription first; blocked at the tap moves the focus to the text. Turning off is the browser's setting (backlog: in the app, reason `user`).
- **Reach:** Tailscale Serve, one `https://<machine>.<tailnet>.ts.net` origin (the desktop opens it too; desktop passkeys enrolled again). `pnpm consent:phone check` (read-only): problems exit 1 (Funnel anywhere on the name is one); other Serve ports on the name are warnings. Never Funnel, never a public tunnel.
- **E2E:** `push.spec.ts` and `screenshots.spec.ts` run on Playwright's `chromium` channel (the headless shell denies notifications); pushes are delivered with CDP `ServiceWorker.deliverPushMessage`; `PushManager` is faked so nothing reaches a real push service.

| Package | Pinned      | Licence | Maintenance (checked 2026-12-11)                                                                                                                                                                                |
| ------- | ----------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `uqr`   | 0.1.3 (api) | MIT     | unjs (maintainers pi0 and antfu), no dependencies. 0.1.0–0.1.2 in 2023-08, 0.1.3 on 2026-04-03; small and finished rather than busy. Only `consent:enroll --phone` uses it, to draw the pairing link's QR code. |

## Agreed decisions (2026-12-12, P2.1b2b review)

An independent review found 1 medium, 6 low and 4 nits. All fixed before the push, one commit per group:

- **The phone approves only what it showed (M1):** Approve exists only when `GET /actions/:id/params` answered `held: true` and the params hashed; otherwise "Couldn't load the full action. Approve stays off until it loads." and Retry, never Approve over the preview. The approve step-up's `content_hash` is the sha256 of core `heldParamsMessage(params)`; `@StepUp({ shown: true })` requires the challenge to name one, and `approve()` refuses (`409`, "not the ones this phone showed") unless it is the held params' (credentials masked, as `/params` sends them). The approver key needs none.
- **Approver tokens are bound (L1):** `req` = core `requestBinding(method, path with query, body)` (canonical JSON; `null` for GET, `{}` for a POST without a body), required by the API for the approver scope (`401` otherwise). Gateway and forwarder tokens stay unbound. The CLIs take the API's address from the environment only (`CONSENT_API_URL`, else `API_PORT`, else 3001), never `.env`; `CONSENT_WEB_ORIGINS` may still come from `.env`.
- **`consent:phone check` (L2)** merges `Foreground` configs with the background one; a `TCPForward` to the API's port is a problem (fix for a foreground one: Ctrl-C in its terminal).
- **Pairing (L3):** only the code your own phone shows is safe to type; the used/expired screen says to type nothing and press Ctrl-C; `--phone` prints the QR code only (`--show-link` for the text).
- **Keys (L4)** use the values' clip and are counted. **`last-at` (L5)** more than `DEVICE_WINDOW_MS` ahead resets to now (warned). **Pending device key (L6):** `pending-key` until `GET /push/waiting` takes a proof signed with it (after sign-in, on `/pair` and when the app opens); a pending key refused for 15 minutes is dropped.
- **Nits:** core `PHONE_SHOW_ALL` replaces the `--full` hint on the phone; the inbox's Deny retries without the proof on `DEVICE_KEY`; `reset()` records `push.unsubscribed` (`reset`); `<Review key={id}>`.

## Agreed decisions (2026-12-12, P2.1b2b re-check)

- **Review limits (1).** Over 10,000 values, 32 levels or 1,000,000 characters, both displays count the omitted values and allow only denial. The API also refuses approval.
- **Terminal review (2).** Bind approvals to the same masked parameters as the phone. Bind revision confirmation and rejection to the verified rules. Bind gateway changes to the displayed id, confirmation state and first and last sightings. The API checks each hash in the transaction. Signed API replies remain in the backlog.
- **Single-use approver tokens (3).** Each token has a random UUID (`jti`). Record its id and expiry atomically in Postgres before the handler runs. The minute sweep removes expired ids. Gateway and forwarder tokens stay reusable.
- **Request binding (4).** The shared verifier refuses an approver token unless the caller supplies a matching request binding.
- **Missing approval hash (5).** The passkey guard refuses an approval without a hash. The action service checks the hash independently for every approval.
- **API examples (6).** Use `pnpm consent:approve` to sign the full approval request in the terminal.
- **Review limits after masking (1, follow-up).** Use the larger omitted count from the original and masked parameters. Send it as `omitted` when positive. Count empty containers even under an empty key. Both displays require a parameter object for a held action.

## Agreed decisions (2026-12-13, P2.1b2c)

[Implementation plan](docs/design/plans/2026-12-13-p2.1b2c-paired-phone.md)

- While at least one phone is active, the API refuses an approver token for approval, kill switch off, revision confirmation or rejection, and gateway confirmation or revocation (`403 PHONE_REQUIRED`). The transaction checks for an active phone under a shared lock. Activation takes the exclusive lock. Pending enrolments do not count.
- Reads, deny, cancel, kill switch on, enrolment and recovery stay available in the terminal. Removing the last phone restores terminal approval.
- The phone uses its passkey and device signature for all six changes. The Rules page verifies both policy sets and calculates the changes with core. Revision and gateway changes bind the challenge and the final request to the reviewed hash. A new gateway sighting invalidates the review.
- Session reads of `GET /kill-switch` include `phone_required`. The desktop points to the phone while paired. The phone reads 20 pending revisions or gateways at a time and loads the full rules on selection. The CLI keeps its original list responses.

## Agreed decisions (2026-12-13, P2.2)

[Implementation plan](docs/design/plans/2026-12-13-p2.2-plain-english-policies.md)

- `POST /policies/compile` requires an approver token bound to the request. It returns one draft and a description. It never writes a revision.
- Only the API process needs `ANTHROPIC_MODEL` and `ANTHROPIC_API_KEY`. Leave them unset to run without the compiler. Keep the key out of the project `.env`.
- The API accepts one line of up to 1,000 characters. It permits five attempts per minute per process. The provider gets 20 seconds and no retries.
- Use the core policy schema with explicit `when` and no model-supplied `reason`. Derive `read_back` from the rule. The terminal repeats this calculation before review.
- Drafts permit at most one `*` in the action. The pattern must match at least one possible manifest action ID. Reject condition values that change with NFKC or trimming. State that text comparisons ignore case.
- Rule 1b and Git cover the temporary configuration file `.consent.config.json.save`. Never replace an existing temporary file.
- `pnpm consent:compile` previews the draft. With `--config`, check the file before the request. Show the full JSON, description and file path before the user types `save`. Refuse to overwrite edits made during the request or review. The gateway uploads the revision as usual. Keep the paired phone requirement for confirmation.

| Package                                                                       | Pinned | Licence    | Maintenance (checked 2026-12-13)                                                                                                                           |
| ----------------------------------------------------------------------------- | ------ | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@anthropic-ai/sdk`](https://github.com/anthropics/anthropic-sdk-typescript) | 1.20.0 | Apache-2.0 | Anthropic maintains the official SDK. The npm release dates for 1.19.0 and 1.20.0 were 2026-12-09 and 2026-12-10. Run `anthropic.test.ts` on each upgrade. |

## Agreed decisions (2026-12-13, P2.3)

[Implementation plan](docs/design/plans/2026-12-13-p2.3-installer.md) and [installer guide](docs/installer.md).

- Shivanshu chose the existing API and approvals app first. Keep PostgreSQL and Redis. Defer the SQLite runtime from PROMPTS.md.
- `packages/cli` builds the local npm package `consent-layer`. Publication needs separate approval.
- Review each client file in a terminal before typing `install` or `uninstall`. Never display upstream arguments, URLs or environment values.
- Store private copies in the key directory. The gateway uses the API's effective rules at installation. Confirmation still follows the existing revision and phone rules.
- The client starts the installed gateway over stdio. Keep its working directory and protected path checks in agreement. Never start upstreams in the key directory.
- Restore the original bytes and Unix mode only after checking the backup and installed file hashes. Leave private archives for recovery.

| Package                                       | Pinned            | Licence | Maintenance (checked 2026-12-13)                                                                                                                                 |
| --------------------------------------------- | ----------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`esbuild`](https://github.com/evanw/esbuild) | 0.28.2 (dev, CLI) | MIT     | The workspace already uses this version through Vite. The CLI build uses it to bundle local workspace packages. Run the installed gateway tests on each upgrade. |

## Agreed decisions (2026-12-22, one-command install, v0.2.0)

[Implementation plan](docs/design/plans/2026-12-22-one-command-install.md)

- **Approver tokens are Ed25519 signatures.** The 32 bytes in `approver.key` are the seed, so existing keys stay. Only the terminal commands read it. The API reads `approver.pub` (`CONSENT_APPROVER_PUBLIC_KEY_FILE`; `chmod 600`, protected path, reserved name) and refuses to start without it. The scope picks the algorithm, never the token. No fallback: an HMAC approver token is always a `401`, and one shaped like v0.1.0's gets a message that says to update (core `isOldApproverToken`, for the message only). Request binding, single-use `jti`, expiry and `PHONE_REQUIRED` are unchanged. Gateway and forwarder tokens stay HMAC-SHA256.
- `consent:setup` derives `approver.pub`; `--rotate approver.key` replaces both files; on a mismatch it stops, explains and changes nothing (fix: `--rotate approver.pub`), and `consent:doctor` warns. The API refuses any of its own keys that is a copy of `approver.key` or `approver.pub`.
- **PR 1 review (fail-open fix to the frozen rule 1c):** setup's entry file is in `cli_files` (it can replace `approver.pub`) and `approver.pub` in `DISTINCTIVE_NAMES`. Rotating either approver file needs the typed `rotate`. With `approver.key` lost and `approver.pub` there, setup stops before it creates anything; `--rotate approver.key` makes a new pair. One file under both names (path or link) is refused by setup and the API (core `fileId`, never opened).
- The installer passes every `CONSENT_*_FILE` that is set to the gateway, only if it names an existing file (`CONSENT_AUDIT_ANCHOR_FILE` may not exist yet).
- The first `approver.pub` is created without a prompt only at the default paths (new installs and v0.1.0 upgrades need it); setup prints the key it was made from. With `CONSENT_APPROVER_SECRET_FILE` or `CONSENT_APPROVER_PUBLIC_KEY_FILE` set, setup shows both paths and needs a typed `create`; without a terminal it stops before it creates anything.
- **Second PR 1 review:** `setup.ts` is now `consent-setup.ts` and `consent-setup` is in `CLI_NAMES`: an installed gateway knows the CLIs by name only. `setup.js` stays in `CLI_FILES`, because a build leaves the old file in `dist`. `packages/core/test/cli-spellings.ts` is the shared table for every CLI that handles the approver's keys, run against a checkout's and an installed gateway: add a new CLI to it. Rule 1c reads quotes as the shell does when it looks for a CLI name (a checkout path with a space got past it).
- Setup stops before it writes anything if any file it manages is the same file as an approver file under another name (path, link, hard link), at its configured or default path.
- Setup copies a password out of a database URL only to `join(keyDir, <password file>)`: with another `HOME`, a password-file variable naming the owner's `approver.pub` got a key chosen by whoever wrote the URL.

**PR 2, separate migration step (2026-12-22):**

- `CONSENT_CONTAINER=1` is set by our two images only; any other value is refused, and without it the API behaves as before (`inContainer` in `env.ts`).
- `consent-migrate.ts` creates the role `database.url` names, so whoever picks that file and can run it gets a database login. It runs in container mode only, but that and the fixed hostname are **not a security boundary** (PR 2 review, reproduced: `unshare -rm` with a changed `/etc/hosts`, against a published Postgres). So rule 1c knows it: `consent-migrate` in `CLI_NAMES`, its built file in `CLI_FILES`, and the shared table. Never plain `migrate`: other projects use that name. The npm package must not contain it.
- In container mode the API uses `openRuntimeDb`: it never migrates, and refuses `migration-database.url` (file or environment), any role but the plain runtime one (a superuser or a member of one, the tables' owner or a member of it, or `current_user` not `session_user`: a masked superuser can `RESET ROLE`), and a database that is older or newer than its own migrations. `openDb` (host) is as before, but also refuses a newer database.
- Both URLs get `consent-layer-postgres:5432` by a text replacement in memory: a URL parser would rewrite passwords that pg accepts as written. `?host=` and `?port=` are refused, because pg prefers them over the address.
- The runtime role's password goes to Postgres as a SCRAM verifier: a failed statement is quoted in Postgres's log and in Drizzle's error, so the verifier can be there, the plaintext never. A password that SASLprep changes and NFKC does not is refused (`SASLPREP_ONLY`).
- The step holds `MIGRATION_LOCK` on its one connection; a second step stops. Accepted: if it dies after the migrations, a grant can be missing and the API cannot tell. `up` always runs the step again before it starts the API.

**PR 3a, rule 1c on an installed gateway (2026-12-23):**

- The command's file is `consent-layer.mjs` (source `consent-layer.ts`): `cli` is too common a name to deny. `packages/cli/build.ts` empties `dist` first, because the package ships all of it.
- A CLI is known by its place, `apps/api/dist/<name>.js` in any folder, and `consent-layer.mjs` anywhere. Another project with that exact path is denied too: accepted and documented. A pattern (`apps/api/dist/*.js` is any project's build) and `setup.js` count only by the package.
- Our other code is known by `package.json` (core `own-package.ts`): `@consent-layer/...` or `consent-layer`, in that package's `dist` or its folder. Bounded: 32 folders up, 1 MB a file, 2,000 folders a call, opened without blocking, never a pipe. One that is there but cannot be read or parsed, or a limit reached: ASK. No `package.json` at all is not ours.
- `npx consent-layer <command>` stays ASK; its file run by path is DENY.
- `protected-commands.installed.test.ts` runs the whole rule 1c test file again as an installed gateway. Put new rule 1c tests in `protected-commands.test.ts`, so both get them, and new spellings in `packages/core/test/cli-spellings.ts`. `packages/cli/test/installed.test.ts` runs that table through a real installed gateway, and the packed tarball from `node_modules`, a global install and the npx cache.
- `openRuntimeDb` also refuses a member of any superuser role, directly or through another role.
- **PR 3a review:** a file that a tool call can make us read goes through core `readBounded` or `readBoundedAsync` (opened once without blocking, a regular file, never more than its size plus one byte, 1 MB by default): the size `stat` gives is a bound, not a fact (`/proc` files say 0 and some never end). Never a plain `readFile` in rules 1b and 1c, the hook or the config. What is read once at gateway start (`proposals.json`, `offline-events.jsonl`, `gateway-id`) stays as it is.
- A nearer `package.json` with another name does not hide our code; one that cannot be read counts only where it could decide. `openRuntimeDb` also refuses `pg_execute_server_program`, `pg_write_server_files` and whoever can act as the owner of the `public` or `drizzle` schema.
- **PR 3c (2026-12-23), rule 1c is frozen again.** Relative paths and names are resolved from the workspace, every `cwd`/`workdir`/`working_directory` param at any depth (as text; `~` and `$HOME` expanded) and every `cd`. The whole call is judged from the workspace first, then again from each `cwd`, each time with fresh limits, so looking from a `cwd` takes nothing from the workspace's check. The text of the `cwd` counts like any other string: a very long one given before the command can use up the path words, and then the answer is ASK, not DENY. Each command param is also judged as one line with the args beside it (`"command" with its arguments` in reasons); each string is still judged on its own, so nothing that was denied passes. Only strings the walk visited are joined, lists under `commands`/`cmds`/`scripts` are not, and the joined line counts against the 64 KB and the 2 MB. In that line braces are expanded word by word (`expandWords`), and an argument is quoted as a shell would quote it (`quoted`), so a backtick, `$` or space in it is plain text; an operator on its own (`|`, `;`) stays bare, because a tool may hand the whole line to a shell. The check for a runtime followed by a CLI's name ignores quotes, as it does in one string, so `git commit -m "Drop bun" -m "Passkeys work again."` is denied (accepted, rare). The lines are joined only after every string on its own was judged from the workspace, so long arguments cannot use up the time first. **Every regular expression that reads a call's text in rules 1b and 1c takes linear time (`protected-commands.ts`, `protected-paths.ts`, `tokenize`), and a glob is matched by `globOf`, never by a regex built from it:** keep it so. `forms()` in `packages/core/test/cli-spellings.ts` runs the shared table in every form on both gateways. New gaps: THREAT_MODEL only.
- Core's test files that use the check pool wait for all three workers (`test/warm-checks.ts`) and run one at a time (`test:timed`); other packages' tests wait for core's (`^test`). For the same reason, `examples/injection-demo` runs alone at the end of `pnpm test:integration`. A new test file that calls `decide()` or `protectedChecks()` belongs there: `src/decide.test.ts` or `src/protected-*.test.ts`.

**PR 3b, the commands in the npm package (2026-12-23):**

- `packages/cli/src/commands.ts` is the dispatcher. All but `init` and `uninstall` run only if `isInstalled()`: the file's real path is `<key directory>/bin/consent-layer`, the path as typed (`process.argv[1]`) is that path and not a link to it (rule 1c does not know a shortcut's name), and it has one name (`nlink` 1). Else: not run, the path printed, exit 1. A new command goes into `INSTALLED_ONLY` unless you approve otherwise.
- API command files export `main(argv)` and start with `if (isEntry(import.meta.url))`; `apps/api/src/cli.ts` lists them for the package. In the bundle every file has the same `import.meta.url`, so `isEntry` is always false there (`CONSENT_LAYER_PACKAGE`, set by `packages/cli/build.ts`).
- A message never spells out `pnpm consent:…`: use core `consentCommand("approve")`, which prints the installed path in the package. `commands.test.ts` checks the tarball for leftovers.
- The package reads no project `.env` and takes no default config from the current folder (`projectDirectory()` is undefined there).
- `dist/package.json` ships beside the command: without it, a `"type": "commonjs"` in the user's home makes the file, which has no extension, do nothing.
- `hook install` writes absolute `--env NAME=VALUE` pairs into the hook's arguments, so a project's Claude Code settings cannot move the keys. It uses the installer's `stage` and `applyChanges`. "Already installed" needs, under all five events and with no matcher, exactly the handler it would write now (`process.execPath`, our script and config, `onFailure: "block"` on `PreToolUse`, no other key); only its `--env` values may differ. The preview compares lines without their last comma, so a line that only gets one (and may hold a secret) is not shown.
- `packages/cli/test/forms.test.ts` runs the packed file in every form of the PR 3a review. The tools are pinned in `packages/cli/test/tools` (its own `package-lock.json`, installed by `test:integration`, not part of the workspace). A missing tool fails the test.
- **After PRs 12 to 14:** a path from a `CONSENT_*_FILE` variable comes only from core's getters (`secrets.ts`). They refuse a value that is not a full path below an existing folder, by the variable's name, because it may be a pasted key. So a path may be printed, the variable's raw value never. `packages/cli/test/pasted-key.test.ts` runs every program that reads one: add a new one to its table.

| Package (tests only, `packages/cli/test/tools`) | Pinned  | Licence      | Maintenance (checked 2026-12-23)                                                                            |
| ----------------------------------------------- | ------- | ------------ | ----------------------------------------------------------------------------------------------------------- |
| `yarn`                                          | 1.22.22 | BSD-2-Clause | Yarn 1 is frozen; this is its last release. People still install packages with it, so its layout is tested. |
| `@yarnpkg/cli-dist`                             | 4.19.0  | BSD-2-Clause | The Yarn team's build of Yarn 4, for `yarn dlx`.                                                            |
| `bun`                                           | 1.4.5   | MIT          | Oven, frequent releases (1.4.5 on 2026-11-19). Its install script fetches the binary for the platform.      |
| `pnpm`                                          | 9.15.9  | MIT          | The workspace's own major version.                                                                          |

**PR 4, container images (2026-12-23):** [docs/images.md](docs/images.md).

- `apps/api/Dockerfile` and `apps/web/Dockerfile`, built from the repo root. `image.ts` in each app puts together what the image holds: the API is three esbuild bundles (no `node_modules`), the app is Next's standalone output. The build stage runs on the builder's own platform and the final stage has no `RUN`, so arm64 needs no emulator. Never add a `RUN` there, a build argument, or a package with a compiled add-on. `USER 0:0` stays before `WORKDIR`: Docker gives that folder to the user set before it (Podman gives it to root), and the image's user must not own its program files. Found by CI, the only place where the tests run with Docker.
- `.dockerignore` is an allowlist. A new folder that a build needs has to be added there.
- `CONSENT_CONTAINER` is read with core `inContainer` (`container.ts`, safe in the browser) and set only by the two Dockerfiles. It relaxes four rules: the listen address, `CONSENT_API_URL` (also exactly `http://consent-layer-api:3001`, its default there), `hostAllowed` (also exactly `consent-layer-api:3001`), and no migration by the API. Each has a test with and without it.
- Keys are mounted one by one in `/etc/consent-layer` (`XDG_CONFIG_HOME=/etc` in the images).
- **Messages in a container** name `~/.config/consent-layer/bin/consent-layer` (or `CONSENT_HOST_COMMAND`, accepted only in the form core's `shellPath` writes) and files by name only (core `shownPath`, `fileReason`). The app's texts use `command("...")` from `apps/web/lib/command.ts`: the page carries the prefix in `<html data-command-prefix>`, because the browser cannot read the app's environment.
- **Next's build keys are `false` in the image** (`apps/web/image.ts`). A request with the preview key skips `proxy.ts` (no Host check, no CSP), and with one more header it uses up the server's memory (reproduced). Zeros do not help: they are as public as the random key. After a Next upgrade, the test in `images.spec.ts` must still pass.
- `pnpm test:images` builds both images for both platforms from a copy with fake secrets in it, then runs the whole browser suite against them (`E2E_IMAGES=1`), and fails on any reply or log line with `pnpm` or a path inside the container. CI runs it on amd64 and on arm64.
- Podman's `--read-only` leaves `/tmp` writable: `up` must add `--read-only-tmpfs=false`.

| Base image (by digest)                        | Licence                             | Maintenance (checked 2026-12-23)                                                                                |
| --------------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `gcr.io/distroless/nodejs24-debian13:nonroot` | Apache-2.0 (Node MIT, Debian's own) | Google's distroless project: Node.js 24.24.0 on Debian 13, no shell or package manager. amd64 and arm64.        |
| `docker.io/library/node:24-bookworm-slim`     | MIT (Node), Debian's own            | Docker official image, build stage only: nothing of it is in our images. Node.js 24.24.0, published 2026-12-19. |

**PR 5a, `up`, `down` and `status` (2026-12-23):** [docs/up.md](docs/up.md). Files in `packages/cli/src`: `engine.ts` (Docker and Podman), `settings.ts`, `stack.ts` (shared), `up.ts`, `down.ts` (also `status`).

- **`packages/cli/stack.json`** holds the stack's name and the image digests. `build.ts` writes them into the package (`CONSENT_LAYER_STACK`); no flag, variable or `settings.json` entry changes them. `api` and `web` are `null` until the release, and `up` then says so. A test build (`node build.ts <stack.json> <folder>`) must be named `consent-layer-test…`; the real build must be named `consent-layer`.
- **Engines:** `DOCKER_HOST`, `CONTAINER_HOST` and the active Docker context must be `unix:///…`, both engines checked, whichever is used. The engine gets a list of variables (`PASSED`), not your environment. A `docker` that is Podman counts as Podman. Refused: Docker older than 28.3.3 or rootless, Podman older than 4.9, as root or remote.
- **`settings.json`** is read with `readSecretFile` and a strict schema. `applySettings` fills only variables that are not set, before every command. Bad settings stop every command but `down`, `uninstall` and `doctor`.
- **A first start that was cut off** leaves Postgres without its database. When the database answers for the first time, `up` writes `consent-layer.ready` into the volume, before the migration. It starts a volume over only if it made the volume (label `consent-layer.made-by=up`), that file is clearly not there, **and** the audit checkpoint log is empty. The proof is in the volume, never in `settings.json`: a restored copy of the key directory once deleted a used database (review of 5a). Never loosen this. If our own Postgres is still at work on its first start, or finished it alone, `up` waits for it and keeps it (`firstStartGoesOn`): a slow machine once started it over for ever.
- **One Postgres per volume:** `checkUnused` lets only a container with our label **and** the exact name `<stack>-postgres-1` or `<stack>-redis-1` use the data. A renamed one counts as another one. Volumes are looked at again after the download, and `checkUnused` runs again just before Postgres starts.
- **Ports and origins** are saved at once if nothing runs, else only when the containers change to them, so the other commands never point to a port that nothing uses.
- **Refused:** a `redisdata` without our label and without a `pgdata`, data in the other engine, a checkpoint log without a database, and missing key files next to a database. It never makes a new key for old data.
- **Containers** have the label `consent-layer.config`: a hash of their arguments and of each mounted file's inode and time. Another hash means that the container is made again.
- **Readiness:** `up` asks `/health` and the app's `/api/health` itself. Never use the engine's health check: Podman can leave it out.
- **Ctrl-C** reaches only the CLI (`execute` starts engine commands in their own session). Only downloads and waits are cut off; the migration runs to its end. A second Ctrl-C stops at once.
- **`down`** stops the API first, then asks Postgres for calls without a result (`executing`), then stops Redis and Postgres (30 s). It finds containers by their label, in both engines, without `settings.json`.
- **Tests:** `pnpm test:up` (`packages/cli/test/up`). Each file has a package and a stack name of its own, so they run at the same time: `flow` is the owner's list, `interrupt` and `kill` stop `up` after every step, `trouble` has the failures. `guard()` checks the names first. CI builds in one job and runs in another one without a checkout; `flow` restarts Docker there, so it runs alone. Not tested: Docker with SELinux (`chcon`), and macOS.

| Image (by digest, `packages/cli/stack.json`) | Licence                            | Maintenance (checked 2026-12-23)                                                                                                        |
| -------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `docker.io/library/postgres` (16.16)         | PostgreSQL License (Alpine base)   | Docker official image (Alpine), the major version of v0.1.0. A new major version cannot read the old files: never change it on its own. |
| `docker.io/library/redis` (7.4.12)           | RSALv2 or SSPLv1 (not open source) | Docker official image, the version line of v0.1.0. We download it unchanged and do not distribute it.                                   |

**PR 5b, the upgrade from v0.1.0 (2026-12-23):** [docs/up.md](docs/up.md#upgrade-from-v010). `packages/cli/src/backup.ts` is new.

- **Order for v0.1.0's volumes** (no label of ours, and no `consent-layer.ready` inside): typed `take over <both names>` → disk space → `cp -a` of the closed volume, mounted read-only, into a throwaway volume → Postgres on the copy → `consent-migrate --check` there (both passwords) → `pg_dump`, `pg_restore` into a second throwaway server without a network, rows and a hash of every table compared → only then our Postgres on the real volume → migration → `consent-layer.ready`. The file comes last: until then the next `up` asks again and makes a new backup. These volumes never get the label `made-by`, so they are never started over.
- `global/pg_control` changes whenever a server used the volume. `up` compares it with the one from before the copy just before it starts Postgres.
- **No checked backup, no migration,** also for our own later versions: `--check` says how many migrations are pending as the runtime role sees them, and whether the database is empty. All of them are pending for v0.1.0's, because that role may not look. That backup comes from the running Postgres, with the API stopped.
- **Going back** (`goBack` in `up.ts`): the old API and app are stopped, not removed, until the migration is done. If a step before that fails, they start again. After a take-over that fails, our containers are removed, so `pnpm infra:up` works.
- **Never rename Postgres and Redis:** `<stack>-postgres-1` and `<stack>-redis-1` are compose's names. While ours exist, v0.1.0's `infra:up` fails and cannot start a second server on the volume. Its checkout has no check of its own. `podman-compose` and `COMPOSE_COMPATIBILITY=true` write the names with `_`, so every `up` also makes two containers with those names that never start (`reservedNames`), also if all runs: a prune removes them. They go last. The restore block looks for other containers on the volume itself.
- **Whose server was last?** Ours starts with `-c cluster_name=consent-layer`, and Postgres writes its options into `postmaster.opts` in the volume. If that option is not there, v0.1.0 used the volume after us, and `up` asks again and starts with a new cold copy.
- **The checkpoint log belongs to the database:** `--check` also gives the seq of the newest checkpoint. An empty log next to it stops `up` (you moved it, or a restore stopped halfway) until you type `no checkpoint log`. At a take-over the log must have that very checkpoint, because an old log can still be at the usual place. `/audit/verify` reports an empty anchor file like a missing one.
- **After a failed migration** `up` asks `--check` again before it says that v0.1.0 can go on: the engine can lose the answer of a step that is done. If nobody can tell, it says that too. Also if an `up` was killed before (our server was the last one, and there is no `consent-layer.ready`): only `--check` knows. If v0.1.0 used the volume last, it can go on.
- **Backups:** `<keys>/backups/<time>/` with `database.dump`, `audit-checkpoints.log` (always restored together) and `about.txt` (image, owner, database, rows). Written as `.unfinished` and renamed only after the comparison. The three newest stay. The whole key directory is a protected path.
- **A restore must not revive anything** (review of 5b: a cancelled email was sent). The backup has actions as waiting that you denied or cancelled since, so the block cancels all of them, ends the sessions and turns the kill switch on, before the restored database gets its name.
- **docs/up.md, "Restore a backup"** has one shell block, and `test/up/upgrade.ts` runs it as it is. Change the docs, and you change the test. No `#` lines in it: an interactive zsh does not take them. It can be pasted again after any stop.
- **Tests:** `V010` names a built checkout of the tag `v0.1.0`; the parts `upgrade…` use its own compose file, API, app, `init` and gateway, with a paired phone in Chromium. `upgrade-kill1` to `4` kill `up` at 19 points; at each one v0.1.0 must work, the next `up` must finish, and every row must be there. `upgrade-full` needs `TMPDIR` on a small disk, which CI mounts. **Never limit an engine command itself** (`ulimit`): Podman writes to the database of all your containers.

**PR 5c, `setup --rotate` and `delete-data` (2026-12-24):** [change a password](docs/up.md#change-a-password), [delete your data](docs/up.md#delete-your-data). New in `packages/cli/src`: `rotate.ts`, `delete-data.ts`; in `apps/api/src`: `scram.ts`.

- **One lock for each user and stack:** `<home>/.local/state/consent-layer/<stack>.lock`, with the home directory from the system's user database (`userInfo()`), so no variable gives a second one. Never delete that file in the program: that would let two in. `up`, `down`, `setup --rotate` and `delete-data` take it.
- **`setup --rotate <password>` is an `up`** with one more step, so it has every check of `up`. `<name>.next` in the key directory means that you confirmed a rotation: the role, the URL file and the password file can each have the old password or this one. Every `up` finishes it, in the order role, URL file, password file, `.next`. Only `begin()` writes that file, after the typed `rotate`. Not later: with v0.1.0's data and both passwords wrong, the second `--rotate` can only pass its check if it also finishes the first. Only 64 hex characters are accepted in it.
- Before the question, the same SQL runs with `rollback`: a rotation that Postgres will refuse must never begin. The SQL goes in on stdin with a SCRAM hash (`VERBOSITY=terse`, or psql prints the statement).
- **The API of before never starts again** once `ALTER ROLE` may have run (`paused = []`).
- **v0.1.0's volume** gets a new password only after the checked backup. On the copy, each role gets the password that its URL file has now, so the check can log in.
- **The files are compared after the rotation,** not before it, so two wrong passwords can be repaired one after the other.
- **`delete-data` refuses what it cannot see:** an engine that is stopped or refuses the user, any other container on the volumes (also stopped, by name or by path), data in another engine than `settings.json` names. There is no option to skip this. It never uses `--force`.
- **"Not listed" is not "deleted".** Podman forgets a volume and then removes its files. Killed in between, a new volume with that name has the old database again (review of 5c, reproduced). So whoever finishes a deletion makes each volume that is gone once more (label `made-by=delete-data`) and deletes it, with Podman also the two copies of a backup. `up` can use a volume with that label later, and an old `delete-data.json` can come back, so neither the label nor the marker is ever a reason not to ask: whenever a database volume is listed, the words are asked before it goes (re-review of 5c, and the owner's review of #19; both reproduced). One question too many is fine, a missing one is not. Never say that data is deleted, or unchanged, on less than the engine's word: Docker removes the files first and can fail in the middle.
- **`delete-data.json`** is there from just before the first `volume rm` until the log is archived. It also has the engine's address (for Podman the directory of its volumes): another one on the same machine does not list these volumes. The log is archived only if there was a database. It has each volume's creation time, so a volume that was made later is never taken for the old one. While a database is listed, `up`, `setup --rotate` and `delete-data` ask for the words again, and delete nothing without a terminal. The database goes first.
- **Rule 1c was not changed.** Both commands run from the installed path only, so the gateway and the hook deny them (tests in `protected-commands.test.ts`, `installed.test.ts` and `commands.test.ts`). `npx consent-layer …` stays ASK, and the command refuses to run there.
- **Tests:** `test/up/cut.ts` is loaded into the command with `NODE_OPTIONS`: it numbers everything that the command changes and kills it after number N, so no kill depends on time. `rotate-kill1` to `4` and `delete-data1` and `2` do this for every N and both ways to finish. It also writes down the arguments and environment of every program that the command starts, for the search for secrets.

**PR 6, the release (2026-12-24):** [docs/releasing.md](docs/releasing.md) has the owner's steps. `.github/workflows/release.yml`, `packages/cli/release.ts` (our steps, Node's own modules only), `apps/web/e2e/export-images.ts`.

- **You never tag, publish, push an image, or approve a deployment.** Only the owner does, step by step in that file.
- **npm only by staging** (`npm stage publish`), with a token (rc.1) and with trusted publishing (from v0.2.0). The owner approves on npmjs.com with a second factor. Never add `npm publish`, and never give the trusted publisher more rights. A direct first publish to `next` would also set `latest`.
- **Two jobs can write:** `release-images` (`packages: write`) and `release-npm` (`id-token: write`, and `NPM_TOKEN` in its last step only). No dependency, no pnpm and no third-party action in them. `src/release.test.ts` reads all workflows and fails if another job gets such a right, a secret, an environment or an action without a full SHA.
- **Digests go as job outputs, never in an artifact:** every job of a run can replace an artifact, only a job itself sets its outputs. Artifacts are put outside the checkout, so a file in one never becomes our script.
- **CI exports the images before `pnpm install` runs on that machine.** They are built once. A release pushes those files, byte for byte, with a manifest list of its own.
- **`package.json` decides the version, the version decides the npm tag.** Only `x.y.z` (`latest`) and `x.y.z-rc.n` (`next`). `check` looks for the commit in the first-parent history of `main`: a commit of a merged branch does not count. A version lower than the one that has its npm tag is refused, also a lower `rc` number.
- **Failed jobs can run again for 30 days,** so every file that a release uploads is kept that long, in `ci.yml` too.
- **To withdraw a version, first move its npm tag, then unpublish.** If you unpublish the version that has `latest`, npm gives `latest` to the highest version that is left, also to a release candidate.
- **`check` reads the rules of both environments** from GitHub's API and refuses open ones, because GitHub makes a missing environment by itself without rules.
- **The dry run** (`packages/cli/test/release.ts`, CI job "Release, dry run"): `RELEASE_DRY_RUN` takes two ports, so it can only go to `localhost`. `test/fake-npm.ts` follows npm's documented rules. A changed rule of npm needs a change there.
- **The packed file of a release has the real stack name.** `test/up/harness.ts` runs it only with `GITHUB_ACTIONS=true` and only if nothing with that name is there. Never set that variable on a computer that somebody uses.
- **An action's update** needs the full SHA and `# vX.Y.Z` beside it. Look the tag up yourself (`git ls-remote`), never take a SHA from a pull request's text.
- **Next:** PR 7, after v0.2.0 is public.

| Image (tests only)             | Licence    | Maintenance (checked 2026-12-24)                                                                                                          |
| ------------------------------ | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `docker.io/library/registry:3` | Apache-2.0 | CNCF Distribution 3.1.5, Docker official image, built 2026-12-22. Pinned by digest in `ci.yml`. Only the dry run uses it, on `127.0.0.1`. |

`@playwright/test` (the pin above) is a dev dependency of `packages/cli` too, for its types.

## Agreed decisions (2026-12-27, everything that is open, on `next`)

Shivanshu asked for all open items of PLAN.md in one go, as milestones M0 to M15 ([PLAN.md, section 11](PLAN.md#11-now-the-milestones-on-next)). **For work on `next` only,** this replaces "wait for approval", "stop and report", "show me a diff summary before committing", "do not push or merge without my explicit approval" and the backlog's "do not build yet". All other rules stay.

- **Each milestone:** a short plan in `docs/design/plans/`, small feature branches from `next`, failing tests first, all checks that apply, one independent read-only review in a fresh clone, fixes for high and medium findings, one re-review, docs in the same PR. Then a PR into `next`. Merge it only if CI is green and no high or medium finding is open.
- **Never:** push to or merge into `main`, tag, publish, push images, or change GitHub's settings, secrets or environments. Never touch the real key directory, containers, volumes, MCP configurations or accounts. Never sign in anywhere, accept terms, spend money, send a message, or open a PR or an issue in another repository.
- **If something is blocked,** or fails after three different tries, its PR stays a draft and the next milestone goes on. Never weaken or skip a test.
- **Rules that no milestone may change:**
  - Any error gives ASK, never ALLOW. Where an error gives DENY today (an unfinished rule 1b check on a read, or everything but a read while the API is unreachable), it stays DENY.
  - Approving and every other loosening happens only on the paired phone or in the terminal. The desktop browser, chat bots, SDKs and adapters can only show and tighten.
  - Learned trust can only change ASK to DELAY, only for risk 2. Never for risk 3, never for untrusted content, never to ALLOW. The user confirms each promotion on the phone or in the terminal, and can reset it.
  - Rule 1c is frozen: only fail-open, crash and performance fixes. H1b and L3 of rule 1c stay in the backlog. So does the standalone SQLite runtime.
  - No container gets `approver.key`.

**M0, docs match the code:** `packages/cli/src/docs.test.ts` compares the docs with the code: relative links and headings, `pnpm` scripts, `CONSENT_*` variables and the API's routes. If you add a route, a variable or a `consent:` script, name it in the docs. A box in section 8 of PLAN.md is ticked only with its code and its tests beside it.

**M2, manifests and the summary line:** [plan](docs/design/plans/2026-12-27-m2-manifests-and-summary.md).

- A bundled manifest is found by the server's name alone, so the server's own claims can raise its risk (`resolveManifest(…, bundled)`). Only the user's own manifests are authoritative. Its risk must not be below the name inference (without the server's name in front), except for the tools listed in `packages/gateway/src/config.test.ts`. Drafts and labels stay at risk 2.
- Core `summarize()` writes only counts, fixed words, file types from a fixed list and the tool's name. Never put a param's text into it. A recipient that it cannot read is counted or called "more recipients", never left out.
- The API makes the line in `propose()`, before the transaction. It never decides, and no reply to the gateway has it, because the agent could read it there.
- An address is known only after an ASK or a DELAY that can reach it ran (`external`, not a saved draft). `recipients` holds HMACs, at most 100 an action. The preview and the audit log show addresses in clear if the manifest lists them.
- Text from a call or a tool server goes through core `nfkc()`, never plain `normalize("NFKC")`: that one takes quadratic time on a long run of accents. Rules 1b and 1c run in workers with a time limit and keep it.
- Every regular expression or loop that reads a call's params must take linear time, also in `policy.ts` and `summary.ts`: the API reads them under its global lock.

**M3, tool definitions:** [plan](docs/design/plans/2026-12-27-m3-tool-safety.md).

- The API decides which definitions are known (`tool_pins`), scans by itself, and holds a call whose `tool_hash` it does not know (`tool_review`). The gateway only hides texts and keeps the last answer for offline reads.
- First use is trusted, except what the scan finds. It is the first list that a server ever sends, also an empty one (`tool_servers`, no DELETE for the runtime role). Nothing else ever becomes known without the user: `confirm_tools` is the seventh loosening operation (typed word or phone step-up, bound to `toolReviewHash`).
- `packages/core/src/tool-review.ts` has no Node modules and no Zod: the phone uses it. Its patterns must take linear time, because a tool server writes the text.
- A definition's text goes to a display only through `describeToolReview()`, never to a log or the audit log. Those get names, counts and the hash.
- A record in `proposals.json` has the `tool_hash` that the agent saw. If the tool has another one when the action comes due, it does not run.
- An agent sees no word of a server about a tool that waits: a new tool is not listed, and a changed one is only `heldDefinition(name)`. Never add a name of a parameter or a value there, also not in an error message.
- One server must not stop the others: `toolMessage()` refuses what is too long or too deep, the gateway cuts a list at the API's limits (`MAX_TOOLS`, `MAX_TOOLS_BYTES`), and a list that the API does not take holds only that server's tools.
- `state_dir/tools/<server>.json` is one file for each server, because two gateways can share a `state_dir`.

**M5, the rest of the backlog:** [plan](docs/design/plans/2026-12-28-m5-backlog.md). This changes four older decisions above.

- **A user's own manifest counts only after the user confirmed it.** `settleManifest()` (core `settle-manifest.ts`) makes the manifest of a call from the one that the gateway sent, and what the API knows without it (confirmed, bundled or inferred). Where they differ, the stricter one wins, field by field. Never decide with `req.manifest` itself.
- The bundled manifests are in `packages/core/src/manifests`, because the API, the gateway and the hook all need them. Nothing copies them any more.
- `actionId(server, tool)` makes an action's name from a tool's name. Never build one by hand: our schema refuses capitals and slashes. Two tools can get the same action, so `manifestOf()` takes a manifest as it is only for the exact name (or an alias), and `toolAction()` gives deny policies the full name. Never cut a name that a rule reads.
- A deny policy or a limit counts for any name of a tool (`also_named`, `own_name`). A delay counts only if it also matches the exact name (`exact_name`), or if the action is the tool's alias. A server's claim never makes a delay count.
- A text from a tool server goes through `scrub()` or `errorMessage()` in the gateway, which remove the tokens that we gave to the servers.
- A tool server's token comes only from `tools/` in the key directory (`toolToken()` in the gateway's config).
- `fetchProven()` (core `reply.ts`) is the only way for the gateway, the hook and the terminal commands to talk to the API. An answer without the proof counts as no answer. A test with a fake API uses `packages/gateway/test/proves.ts`.
- A hash of something that a person could guess has a key: `derivedKey(secret, purpose)`.
- An acknowledgement of the audit log is bound to the exact line of the anchor file, never to a text or a kind of problem. A broken chain can never be acknowledged.
- `GET /audit/head` answers with a hash, never with "intact". The device compares.
- **A password session is a desktop session.** `POST /password` is `@BearerOnly`, and the counter and the last code are changed under a row lock. Only wrong codes with the right password count, so a stranger cannot lock you out. Its row has the id `password` in the list of passkeys, and `reset()` and `revoke()` take it away.
- `security-key.ts` activates a passkey only if the API has exactly the credential that the key made.
- `terminal.int.test.ts` runs the built commands in a real pty (Python). A new command that asks something gets a case there: the typed word, another word, Ctrl-C, Ctrl-D and piped input.
- `actions.seq` is the order of the lists. Never page by id.
- The gateway sends only numbers of a progress notification on: a server's text there would reach the model without a taint.
- `taint_minutes` stays off by default. It is a guess, not a signal.
- `action_status` is the gateway's only tool of its own (2026-12-30), in the daemon too. It reads one word (core `actionOutcome()`) through `GET /actions/:id/status`. The API picks the word, so the gateway never learns more. Never add a reason, a result, a time or "approved" to it, and never let it change anything. Another gateway's action must look exactly like one that does not exist.
- A tool of our own has no `__` in its name: then no tool server can have one of the same name.

**M6, Revert:** [plan](docs/design/plans/2026-12-28-m6-revert.md) and the [spec, version 0.2](spec/action-manifest-v0.2.md).

- `POST /actions/:id/revert` only notes a wish, so a browser session can call it. The gateway proposes the call, the API compares it with the stored one (`askedRevert()`), and `asRevert()` turns ALLOW and DELAY into ASK. Never let a revert run without its own approval.
- The displays must not say that the user asked if only a session did. `reversal()` in the API sets the provenance (`user` only with a device proof or the approver key) and the detail (the browser, and each value from the server's answer). What the gateway sends as provenance does not count.
- A stored reverse call belongs to the `undo` that made it (`undoHash()`). If the user corrects the manifest, it is over.
- Only a confirmed or bundled manifest can name an undo (`manifestOf()` without the server's claims). Both the gateway and the API check that.
- The reverse call has the parameters in clear: `undo_calls` holds it encrypted, and the gateway never writes it to a disk or a log.
- A bundled `undo` names a tool that has a bundled manifest too.
- A new kind of undo (more steps, or a copy of the old state) needs a new version of the spec.

**M7, learned trust:** [plan](docs/design/plans/2026-12-28-m7-trust.md).

- `decide()` takes `trusted` only at the last step, where the risk tier would ask, for risk 2, and it gives DELAY. Every other reason to ask comes before it or is applied after it. Never move it up.
- A kind of call (core `trustSubject()`) is bound to the agent, the tool's definition, all targets, and every parameter with its value. Only the names in `TEXT` can have another value. Never add a name there that can say who gets it, where it goes or what is done. What nobody can read, or what the preview does not show, has no kind. Neither has a call without a definition (the Claude Code hook, the SDKs), one with two parameters for people, or a header text with a line break (`LINE`). If you teach `trustSubject()` a new kind of target, the display must show it.
- The API and the gateway each work out the key (`trustKey()`), and the gateway compares it again before it runs a staged call. A reset must stop calls that wait already.
- Only approvals of a confirmed gateway count, only those that were asked because of the risk tier, and never those of a revert.
- `confirm_trust` is the eighth loosening operation, bound to `trustHash()`. A reset only tightens.
- Whatever ends a trust (deny, cancel, reset) takes the kill switch row `for update` first (`lockTrust()`), so no timer, claim or withdrawal runs beside it. It locks more actions after the audit log, which nothing else does. So whatever locks a `staged` or `executing` action and then writes to the audit log takes that row `for share` first.
- A restore of a backup deletes the table `trust` (docs/up.md): the user can have ended some of it since.
- **The trust model** ([docs](docs/trust-model.md), `apps/trust-ml`) counts only for a second, wider kind, "anybody at example.com" (`anybodySubject()`), that the user confirmed too, and only above `TRUST_MODEL_SURE` and below `TRUST_MODEL_UNCERTAINTY`. It has its own rule, `trust_model`.
- The API asks the model before the transaction of the proposal, because a lock is global there, and then looks again in the transaction if the user still trusts the kind. Any trouble with the model means `undefined`, and so ASK.
- The model gets numbers and flags only. Never send it an address, a name or a text.
- `evaluate.py` has the rules of learned trust a second time, in short. If you change them in core, change them there. Zero unsafe calls for the careful user is required. Always say that the dataset is synthetic.
- `pnpm test:python` runs Ruff, mypy and Pytest. `trust-model.int.test.ts` starts the real model with uv, so `pnpm test:integration` needs uv.

| Package (Python, `apps/trust-ml`)       | Pinned                       | Licence           | Maintenance (checked 2026-12-28)                                                                     |
| --------------------------------------- | ---------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------- |
| `fastapi` (with `pydantic`)             | 0.169.1                      | MIT               | Active, frequent releases (0.169.1 on 2026-12-27). Pydantic 2.14.4 comes with it, pinned in uv.lock. |
| `numpy`                                 | 2.5.5                        | BSD-3-Clause      | Active (2.5.5 on 2026-11-15). Instead of scikit-learn: the model is 40 lines, with a prior.          |
| `uvicorn`                               | 0.58.0                       | BSD-3-Clause      | Active (0.58.0 on 2026-12-16). Serves the Unix socket.                                               |
| `pytest`, `httpx`, `ruff`, `mypy` (dev) | 9.2.0, 0.29.0, 0.17.8, 2.5.0 | MIT, BSD-3-Clause | All active, newest releases of 2026-10 to 2026-12.                                                   |

**M4, production:** [plan](docs/design/plans/2026-12-27-m4-production.md).

- A tool call is never sent twice. A call without an answer is `failed`, and the agent is told that it may have run. Every error counts as "may have run", except the ones in `neverRan()`.
- A database connection that is silent for 12 seconds is closed, never given back to the pool (`connect` in `db.ts`). Never use pg's `query_timeout`: it gives a connection back with its transaction open, and the next request then commits it.
- Text from a tool server or an agent goes through core `storable()` before it is stored, or Postgres refuses it. Text that the API still cannot store is a 400, never a 503: the gateway sends again after a 503.
- What a web address is stands in core `web-address.ts`, for the risk rule and for copy detection. Test a change there with the red-team suite.
- `paramsProblem()` follows the params, never the server's schema. It must not run on a held tool, because its text names the server's params.
- Private text goes into `AuditEntry.details`, never into `payload`: the chain has only its salted hash. A new event with an address, a preview, a reason or an error needs `details`.
- `POST /data/erase` is `@BearerOnly`. It is no loosening, but nobody can undo it.
- `red-team.test.ts` must stay at zero runs and zero delays, except its list of known gaps. If a change adds a gap, fix it or ask. Do not add it to the list on your own.
- What a check on untrusted text cannot read is untrusted, never "not found". Every limit in `provenance.ts` has to say so.
- `manifestForCall()` gives the risk of one call. Use it, not `resolveManifest()` alone, where a decision is made.
- If a change breaks the interface between the gateway, the CLI or the app and the API, raise `API_VERSION`. The API still takes older gateways (`OLDEST_GATEWAY`), because an upgrade does not change the copies that MCP clients have. Their schemas refuse a field that they do not know: leave a new one out of a reply if `consentOlder` is set.
- A log line is an object with `event`. If it is about an action, it has `id`.

**M8, SDKs and adapters:** [plan](docs/design/plans/2026-12-28-m8-sdks.md).

- An SDK starts `consent-layer guard` and gets JSON. It never reads a key, never talks to the API and never decides. Only `{"decision":"run"}` lets a function run.
- `guard.ts` is shared by the Claude Code hook and the command. A new check goes there, not into one of the two.
- The command puts `sdk:` in front of the agent's name. Never let a program choose the name of another client: the user decides by that name.
- `waiting_for` names an earlier action of the same gateway and tool. It must never match an action that is allowed and runs: that one can have other parameters.
- Without `--config`, the command uploads no rules. An empty set would ask the user to remove theirs.
- `packages/sdk-python` and `packages/sdk-ts` have the same behaviour. If you change one, change the other, with the same test. `sdk.int.test.ts` runs the example of each against the real API.
- What the user sees must be all that the function gets. The SDKs copy the parameters by an allowlist of types, and refuse everything else. A new type there needs a test that nothing of it stays hidden, and that two values never look the same.
- A prompt in Claude Code is not always the user's: subagents, other sessions and planned prompts use the same event. The hook takes one as the user's only if nothing speaks against it.
- The check before a held call runs uses the mark from when the user was asked (`untrusted` in the record).
- `provenance` and `risk` in a call can only make it stricter. The SDK remembers a tool's result by itself, so a lost report cannot make a later call look trusted.

| Package (Python SDK)    | Pinned                | Licence | Maintenance (checked 2026-12-28)                                                           |
| ----------------------- | --------------------- | ------- | ------------------------------------------------------------------------------------------ |
| `pydantic`              | 2.10 to 2 (a library) | MIT     | Active. The only dependency of the SDK, the same as in `apps/trust-ml`. Pinned in uv.lock. |
| `uv_build` (build only) | 0.12                  | MIT     | Astral, comes with uv. Pure Python packages only.                                          |

**Adapters** (`packages/adapters`, [docs](docs/adapters.md)):

- An adapter wraps the one place where its framework runs a tool, and uses `consent.run()` or `run_async()` there. If a framework has a second way to call a tool, it needs a test.
- The user sees the arguments as the tool's own code gets them, after the framework's validation. Never let a framework validate them again after the question: a validator can change a value twice.
- No adapter ends the untrusted mark. Only the program calls `user_turn()`.
- What cannot ask is refused with an error, never passed on: a tool that runs elsewhere, or a function without a tool around it.
- A saved agent that is restored must fail, not run without the question.
- `test.sh` has an environment of its own for CrewAI, because CrewAI and the OpenAI Agents SDK need different versions of `openai`. After an update of a framework, read again how it runs its tools.
- The tests need no key and call no server but `localhost`.

| Package (tests of the adapters)    | Pinned  | Licence | Maintenance (checked 2026-12-28)                                                                        |
| ---------------------------------- | ------- | ------- | ------------------------------------------------------------------------------------------------------- |
| `langgraph`                        | 1.3.6   | MIT     | Active (2026-12-22).                                                                                    |
| `crewai`                           | 1.15.56 | MIT     | Active, very frequent releases (2026-12-27).                                                            |
| `openai-agents`                    | 0.30.0  | MIT     | Active (2026-12-24).                                                                                    |
| `claude-agent-sdk`                 | 0.2.205 | MIT     | Active (2026-12-24). Comes with the Claude Code program, which has its own terms.                       |
| `autogen-agentchat`, `autogen-ext` | 0.7.5   | MIT     | In maintenance mode: the last release is from 2025-09-30. Microsoft continues with the Agent Framework. |

**M9, AIOS and Tilo:** [plan](docs/design/plans/2026-12-28-m9-aios-tilo.md).

- `GuardedToolManager` asks before `load_tool_instance`, never after it: AIOS imports the code of a tool there.
- It never waits (`wait=0`), because AIOS has one thread for all tools. `wait_ms` in a call of `consent-layer guard` says how long the command itself waits.
- An AIOS action starts with `aios.tool/`, so the author's name can never be the word that makes it a read.
- `packages/adapters/upstream` is our fix for AIOS. `test.sh` gets AIOS and Cerebrum at fixed commits into `.venv-aios`, and runs our tests before and after the fix. Never copy their code into this repository: the license file of AIOS is empty. Never open the pull request.
- The manifests of a pending revision count at once where they are stricter, for every caller (`pendingManifests()`): an SDK has no file that could say so.
- Without a configuration file, `guard` takes the user's manifests from the API, only the confirmed ones, and only while the API answers: a stored copy can be old. A claim from the name alone would win where it is stricter, and no confirmed manifest could count for an SDK.
- After a tool of AIOS ran, no error may reach the kernel: its agent then waits forever.
- Tilo reads the name of an action loosely (labels, short forms, spaces, backslashes). Never call a policy on `path` a barrier.
- Tilo has no adapter code. A server named `tilo` gets the bundled manifests. `packages/gateway/src/tilo.test.ts` starts the gateway with the configuration that docs/tilo.md shows.

| Package (test of AIOS) | Pinned | Licence    | Maintenance (checked 2026-12-28)                           |
| ---------------------- | ------ | ---------- | ---------------------------------------------------------- |
| `platformdirs`         | 4.16.0 | MIT        | Active (2026-12-18). AIOS and Cerebrum import these three. |
| `pyyaml`               | 6.0.5  | MIT        | Active (2026-12-15).                                       |
| `requests`             | 2.34.2 | Apache-2.0 | Active (2026-05-14).                                       |

**M10, chat bots:** [plan](docs/design/plans/2026-12-28-m10-chat-bots.md), [docs](docs/chat.md).

- An `Order` is `status`, `stop` or `deny`. Never add one that approves, turns the kill switch off or confirms anything. `requireTrustedDisplay()` refuses `via: "chat"` for all of these too.
- `Chat.answer()` compares the user's ID first. A new way to give an order goes through it.
- A message never has a parameter, the summary line or the agent's name: an agent with a chat tool can read it.
- Outgoing connections only. The hosts are in `CHAT_HOSTS`, and no setting changes them: whoever picks the host gets the tokens.
- An order never waits for the answer to an earlier one: it can be your "stop". The text after a stop says that a call that runs already goes on.
- A `ChatError` is the only error whose text goes to the log. The URL of a Telegram call has the token in it.
- The tests use `apps/api/test/fake-chat.ts`. Never connect to the real services.

**M11, the mobile app:** [plan](docs/design/plans/2026-12-29-m11-mobile.md), [docs](docs/mobile.md).

- `apps/mobile` is not in the pnpm workspace, on purpose: Expo doubled the shared lockfile and changed versions of packages that the API and the app use. It has its own lockfile, and `pnpm test:mobile` checks it. `pnpm test` does not.
- It holds only screens and what is native. All code for the protocol is in `apps/web/lib` and `apps/web/lib/mobile`, where Vitest and the browser suite test it. Never write a second copy of a request proof, a step-up or a text from the API.
- The passkey opens only with `requireAuthentication`. Never add a way with the PIN, and never keep the passkey in memory between two uses.
- Pass `store` to each function of `phone-actions.ts`. Without it, they use the browser's store.
- Approve exists only while the full parameters are on the screen, for the hash of exactly those, as in the web app.
- Set `authenticator.prompt` in the same step as `run()`, and only if the screen is still there. The review found that a finger given for action B approved action A, because the answer for A came late. In the web app, `useWhileShown()` does the same for the passkey.
- A notification has no name, no number and no button. The app loads no code from a server: never add `expo-updates`.
- `build-android.sh` signs with the user's own key and checks that. Expo's template signs with a public one. `EXPO_PUBLIC_TEST_BUILD` is only for the emulator.
- `.github/workflows/mobile.yml` runs only if files change that the app uses. If an import leaves these folders, add the folder there. A green iOS job once showed only an error on the screen, so the job reads the screen. Look at its picture after a change.
- Better Auth has only the real clock. Compare what it stores with `new Date()`, never with the API's `now()`.

| Package                                                                                      | Pinned                                   | Licence | Maintenance (checked 2026-12-29)                                                                                           |
| -------------------------------------------------------------------------------------------- | ---------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------- |
| `@noble/curves`, `@noble/hashes` (web, only the mobile app uses them)                        | 2.5.2, 2.5.1                             | MIT     | Active (2026-12-22 and 2026-12-18), one maintainer, audited, no other dependencies. React Native has no WebCrypto.         |
| `expo` with `expo-camera`, `expo-crypto`, `expo-notifications`, `expo-secure-store` (mobile) | 58.1.5; 58.0.15, 58.0.9, 58.1.12, 58.0.4 | MIT     | Active, one release of the SDK every few months (58.1.5 on 2026-12-22). Update all of them together, and the template too. |
| `react-native`, `react-native-safe-area-context` (mobile)                                    | 0.88.2, 5.11.1                           | MIT     | Active (2026-12-07 and 2026-11-03). The versions that Expo 58 wants.                                                       |
| `jest`, `jest-expo`, `@testing-library/react-native`, `test-renderer` (mobile, tests)        | 30.5.2, 58.0.18, 14.2.0, 1.3.4           | MIT     | Active (2026-09-18 to 2026-12-28). Vitest cannot run React Native's own files.                                             |

**M12, the Rust daemon:** [plan](docs/design/plans/2026-12-29-m12-daemon.md), [docs](docs/daemon.md).

- The TypeScript code is the model. If you change a rule in `packages/core` (or `provenance.ts`, `config.ts` or `gateway.ts` in `packages/gateway`), change it in `daemon/src` too. Each file there starts with the name of the file that it follows. `pnpm test:daemon` compares them, and `.github/workflows/daemon.yml` runs it.
- Never make the daemon looser to fit a test. Where it does less, it must run less. Put each new difference into the table in `docs/daemon.md`, and the exact test name with a reason into `NOT_HERE` in `packages/gateway/test/daemon.gateway.ts`.
- `packages/core/test/second-opinion.ts` asks the daemon each question that a test asks our own code. A new exported rule that the daemon has too needs a line in `second-opinion.core.ts` or `second-opinion.gateway.ts`, or nobody compares it.
- After a change of a rule, run `pnpm --filter @consent-layer/core export:decisions`. It writes `daemon/tests/decisions.jsonl` again.
- `js.rs` does what JavaScript does with texts, numbers and paths (UTF-16 lengths, `Number()`, `toLowerCase()`, `path.resolve()`). Never use Rust's own function for one of these in a rule.
- What must never stop (rules, kill switch, due actions) runs in `must_go_on()`: a panic there ends the program. The `pattern!` macro makes a test for each regular expression, because the library compiles it only at its first use.
- `packages/gateway/test/config.conformance.ts` compares what both take as a configuration, the user's manifests, and the protected paths. A new field of the configuration needs a line there.
- An error text of a tool server goes to the agent and the API, never into a log, in both gateways (`logged`).
- Only the requests of an agent wait for each other (`Api::queued()`). Never put a request of the daemon itself there.
- Rules 1b and 1c have the same time limit as ours, by `tick()` in each loop. No time left means "not checked", never "found nothing".
- No parameter goes into its log, and no token goes anywhere but to its tool server. No command shows a token of the vault. Without a keychain there is no vault: never write its key into a file.
- `infra/test-vault.sh` uses a home and a keyring of its own. Never run the ignored test of `daemon/tests/vault.rs` with your own keychain.
- `cargo audit` on 2026-12-29: no known vulnerability. It calls `zvariant`, `zvariant_derive` and `zbus_names` unmaintained, because zbus 6 contains them. `keyring` 4.2.0 still needs zbus 5.

| Crate (`daemon`)                           | Pinned                           | Licence                                         | Maintenance (checked 2026-12-29)                                                             |
| ------------------------------------------ | -------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `rmcp`                                     | 3.17.1                           | Apache-2.0                                      | The official Rust SDK of the Model Context Protocol, frequent releases (2026-12-28).         |
| `tokio`, `nix`                             | 1.55.1, 0.32.0                   | MIT                                             | Active (2026-12-27 and 2026-11-14). `nix` reads owners and modes of files, and the terminal. |
| `serde`, `serde_json`, `indexmap`, `regex` | 1.0.230, 1.0.157, 2.15.0, 1.13.2 | MIT or Apache-2.0                               | Active (2026-11-18 to 2026-12-12).                                                           |
| `url`, `unicode-normalization`             | 2.5.9, 0.1.26                    | MIT or Apache-2.0 (the second also Unicode-3.0) | Active (2026-11-20 and 2026-10-16).                                                          |
| `ryu-js`                                   | 1.0.4                            | Apache-2.0 or BSL-1.0                           | From the Boa project (2026-11-22). Writes a number as JavaScript does.                       |
| `aes-gcm`, `hmac`, `sha2`                  | 0.11.1, 0.13.0, 0.11.3           | MIT or Apache-2.0                               | The RustCrypto project (2026-03-29 to 2026-11-30).                                           |
| `getrandom`                                | 0.4.4                            | MIT or Apache-2.0                               | The rust-random project. `aes-gcm` needed it already. It takes no open file.                 |
| `keyring`                                  | 4.2.0                            | MIT or Apache-2.0                               | Open Source Cooperative, first published 2016 (2026-08-29). Only the vault uses it.          |

**M13, the registry:** [plan](docs/design/plans/2026-12-29-m13-registry.md), [docs](docs/registry.md), [extension proposal](spec/mcp-extension-proposal.md).

- A registry can warn, raise a risk, and refuse a server. Never let it lower or allow anything. Its manifests go through core `stricter()`, as a claim of the gateway. Only the user's own confirmed manifest says less.
- `serverVersion()` says which package a command starts, and only if it is plain. If you teach it a new launcher or option, test that no other program can run under a reviewed name. For a revocation and for the reviewers' risks, any word counts (`mentioned()`), but only as a package of the indexes that the command can use (`indexes()`): people copy the name of a good package to another index. A new launcher belongs into `USES`.
- No list that counts means that every call asks (`unclear`), also a read, and that no delayed action runs. A revocation of the last accepted list counts also after its last day.
- The gateway accepts no list with an older `issued_at`. The text of a list goes to displays only as printable ASCII.
- A name and a version in a list have one spelling, the one that `serverVersion()` and `mentioned()` give a config. The schema refuses any other one. Else somebody signs a revocation that never counts.
- `openRegistry()` checks the signature before anything reads the index, and its errors never quote a file that nobody signed. Why a list does not count goes to the log only. An approval and the agent get fixed words.
- A new list counts before it is saved. If that fails, the gateway tries again with the next read.
- `mentioned()` reads a whole command, also a script, so it must take linear time.
- The API knows no registry: `registry_warning` is only words. The hook and the SDKs do not read one. The Rust gateway refuses to start with one, and must until it can refuse a revoked server.
- `examples/registry` signs with a key that the user makes. Never commit a key, and never host a registry from here.
- Never submit the extension proposal. Only the owner does.

**M14, teams:** [plan](docs/design/plans/2026-12-29-m14-teams.md), [docs](docs/teams.md).

- One installation is one organisation. Never add a second one to a database: no query filters by one.
- `roleAllows()` is the only place that says what a role may do, and `TokenGuard` calls it for every request of a session. A new route needs nothing, if its `@StepUp`, `@DeviceProof` and method are right. A `GET` that an auditor must not read needs `@DeviceProof` or `@BearerOnly`.
- A decision reads the role again in its transaction (`requireTrustedDisplay()`, `agree()`), with the members locked. `agree()` never counts a person who may not decide any more. The `target` of a vote names all that the person agreed to. For a change of the rules, that is the revision and the confirmed one that it replaces. The display sends the one that it showed (`against`), and the API refuses another one (`agreed()`).
- `ask` policies only tighten: they come after deny, limits, provenance, delay and `needs_review`, and they never turn an ASK or a DENY into something else. `people` is stored with the action, and a later change of the rules does not lower it. A gateway never says how many people must approve (`ownRules()`).
- A gateway from before `ask` does not get these policies (`forGateway()`), because its schema refuses them. The API decides with them.
- A change of the rules needs as many people as the strictest confirmed policy, never more than there are owners and admins. Only confirmed policies count there, or an upload could block you.
- Only the terminal changes who is in the team. People are found by their id. An address is a label, never a way to sign in without the owner.
- Without a team, no reply has a new field and no decision reads a new table, but for one lookup of the role that is `owner` without a query.
- **SSO** (`apps/api/src/sso.ts`): the session is a desktop one. Never let it approve, never let the owner use it, and never create a person at a sign-in. `enableNonRepudiationChecks` stays: without it, `openid-client` does not check the signature of an ID token. The state is in a sealed cookie, so there is no table to fill.
- The address of a person counts for the first SSO sign-in only. After that it is `sso_issuer` and `sso_subject`. `erasePeople()` clears both.
- `sso.json` and `chat.json` are read with `loadKeyFile()`: an error names a field, never its value. A new file of this kind goes into `YOURS` in `packages/cli/src/stack.ts` and into `RESERVED_FILE_NAMES`.
- `report` follows the chain by itself (`eventHash()` in `audit-hash.ts`). It never says "complete" about a log with an acknowledged problem. It never writes `details` or an address. The table in docs/compliance.md is the one in `compliance.ts` (`docs.test.ts`). Never write there that Consent Layer makes anybody compliant.
- The page "Team" only shows. Numbers of a person come from the audit log, those of the calls from `digest()`.
- `export:decisions` leaves out the random cases of `fuzz.conformance.ts`.
- The upgrade test compares every row before and after. If a migration adds a column whose default is not `null`, say so in `STAYS` (`packages/cli/test/up/old.ts`).

| Package (M14)                     | Pinned             | Licence    | Maintenance (checked 2026-12-30)                                                                                                                                                 |
| --------------------------------- | ------------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openid-client`                   | 6.9.1              | MIT        | Active (2026-11-20), one maintainer, certified by the OpenID Foundation. It brings `oauth4webapi`, and `jose`, which Better Auth has too. Run `sso.int.test.ts` on each upgrade. |
| `ghcr.io/dexidp/dex` (tests only) | v2.46.1, by digest | Apache-2.0 | A CNCF project, active (2026-10-21).                                                                                                                                             |
