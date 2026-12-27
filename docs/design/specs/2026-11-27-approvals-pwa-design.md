# P2.1 Approvals PWA: design

Status: built (P2.1a to P2.1c, P2.1b2a to P2.1b2c, done 2026-12-13). Approved 2026-11-27 (proposal plus four changes). Section 9 lists what reading Better Auth 1.7.28 changed; those are the builder's calls, flagged for review. **Re-planned 2026-11-28 (section 11): the desktop browser views and tightens; approving and every other loosening operation happens on a trusted display (the terminal, then a paired phone).** Section 11 overrides sections 5.2, 5.4, 5.5 and 7 where they differ.

## 1. Intent

Today the user approves, denies and cancels with `curl` and a hand-minted approver token. P2.1 replaces that with an installable web app, so a person can answer an agent's request in seconds, see exactly what it would do and why they are asked, undo a staged action, review policy and gateway changes, and stop everything at once.

The app must not become the weak point. An agent (possibly prompt-injected) can reach `localhost` over HTTP and may drive the user's own logged-in browser (Claude in Chrome, Playwright MCP, computer use). Neither may let it approve anything.

## 2. Goals, non-goals, anti-goals

**Goals**

- Real user authentication with a proven library: passkeys first, password + TOTP as the fallback.
- The API decides scope from its own session store; the frontend never asserts scope and holds no secrets.
- Every loosening operation needs a fresh, single-use proof of user presence bound to that operation and target.
- Screens: approvals inbox, timeline, policy revisions, gateways, an always-visible kill switch.
- Web push for new ASK actions.
- Desktop browser now, with nothing that blocks phone access later.

**Non-goals (P2.1)**

- Revert after execution (needs a manifest undo spec first; PLAN.md backlog).
- Showing full held params: the app shows `params_preview` only, as today.
- Phone access itself (documented, not built), "always allow" / learned trust (Phase 3), multi-user.

**Anti-goals** (failures even if everything "works")

- An agent approving its own action by any route: HTTP to the API, a stolen-looking request, or clicking in the user's browser. **Not met yet** (found in review, H3): an agent controlling the same browser can redirect the user's step-up to another action (section 6). The trusted-display milestone (P2.1b2) closes it; `CONSENT_BROWSER_APPROVALS=off`, the default, is the stopgap.
- An approval prompt the user cannot read (no preview, no reason): it trains rubber-stamping.
- The UI showing "Approved" before the API has actually approved.

## 3. Constraints

- AGENTS.md rules: strict TS, Zod on all external input, fail closed, no secrets or bodies in logs, audit every change, pinned dependencies with maintenance status noted.
- The API stays on loopback. The approver key stays the root of trust; the gateway never holds it.
- Existing approver-token (CLI) flows keep working unchanged.
- WebAuthn RP IDs must be domain names, never IP addresses: the app is served as `localhost`.

## 4. Approaches considered

| Approach                                                                                                      | Trade-off                                                                | Verdict    |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------- |
| **Auth in the API** (Better Auth on the API's Express instance); Next.js only serves UI and forwards `/api/*` | API checks the session itself; Next.js holds nothing                     | **Chosen** |
| Auth in Next.js (backend-for-frontend) minting approver tokens                                                | Next.js would hold the approver key and the API would trust it for scope | Rejected   |
| Hand-rolled WebAuthn + sessions                                                                               | Full control, but PLAN.md says no hand-rolled auth                       | Rejected   |
| Auth.js WebAuthn provider                                                                                     | Passkey support still experimental                                       | Rejected   |
| Ory Kratos / Keycloak                                                                                         | Proven, but another service and database for one user                    | Rejected   |

Phone access (later): **private tunnel (Tailscale Serve)** for the developer launch; an end-to-end encrypted **relay** for Phase 4 consumers; **hosted** only with Phase 4's hosted cloud. Never a public tunnel (login page on the internet, provider terminates TLS).

Step-up: **A. per-action passkey (or TOTP) proof** chosen over B (5-minute unlock window) and C (session alone).

## 5. Decisions

### 5.1 Auth

- **Library:** `better-auth` + `@better-auth/passkey` (built on SimpleWebAuthn), exact versions pinned. Sessions stored in Postgres through our Drizzle schema and migrations. Mounted on the API's Express instance before Nest's JSON body parser; no community NestJS wrapper.
- **One user, the owner.** A single `user` row (`id = "owner"`), created by the API. No sign-up.
- **Enrolment uses the approver key.** `pnpm consent:enroll` (run from the user's own shell) signs an approver token and calls `POST /auth/enrollments`, which returns a single-use code (256 random bits, stored as a SHA-256 hash, 10-minute expiry). It prints `<web origin>/enroll#<code>`; the fragment keeps the code out of server logs and `Referer`. The page trades the code for a five-minute handle (`POST /enrollments/redeem`, spending the code) and the ceremony carries the handle, never the code (Better Auth puts `context` in a query string and stores it in plain text). Codes and handles are redacted from logs. (Changed after review, L4.)
- **Every new credential needs a code**, even from a signed-in session (see 9.2). The passkey ceremony passes the code as Better Auth's opaque `context`; `registration.resolveUser` checks it and returns the owner; `registration.afterVerification` burns it atomically, so a code adds exactly one credential.
- **Enrolment finishes in the trusted terminal** (changed after review, H2: whoever drives the browser the link is opened in could otherwise redeem the code first or answer with a virtual authenticator). A new passkey is stored inactive (`activated_at` null): it cannot sign in, confirm a step-up or open a session. `consent:enroll` polls `GET /enrollments/:id`, prints the passkey's creation time, AAGUID and provider name (a small built-in table; FIDO MDS later), and asks `Activate this passkey? [y/N]`; only yes activates it. An unknown authenticator (no AAGUID, or not in the table) gets a loud warning and must be activated by typing `activate`; every prompt reminds the user they should have just approved with their own device. Unconfirmed after ten minutes, the sweep deletes it. The AAGUID is unauthenticated (attestation "none"), so the prompt says so. `pnpm consent:passkeys list | revoke <id>` with the approver key; the AAGUID is audited on enrolment, activation, discard, expiry and revocation. Users are told to enrol and approve in a browser profile no agent controls. **Not enough (second review):** an agent driving that browser can let the user's real ceremony run and rewrite the verify-registration request with its own key and the user's AAGUID, flags and transports, so the terminal shows what the user expects. The fix is enrolment on a trusted display (P2.1b2).
- **Recovery:** a new enrolment link. `pnpm consent:enroll --reset` revokes every credential and session first.
- **Scope:** approver-only routes accept an approver Bearer token (CLI, unchanged) **or** a session cookie; routes open to the gateway never accept cookies. A session maps to `approver` and nothing else.
- **Sessions:** 7 days from sign-in, absolute: use never extends them (`disableSessionRefresh`). Safe because a session alone cannot loosen anything. (Changed after review, L2: they used to slide.)
- **Secrets:** Better Auth's secret is a new key file, `~/.config/consent-layer/session.key` (`CONSENT_SESSION_SECRET_FILE`): `chmod 600`, 32 random bytes, distinct from the other keys, a protected path, never read from the environment. VAPID gets `vapid.key` the same way in P2.1f.
- **Endpoint allowlist:** only the Better Auth endpoints we use are reachable (passkey register/authenticate options and verify, get-session, sign-out; the fallback's sign-in endpoints in P2.1a2). Everything else, including endpoints added by library upgrades, is a 404.
- **Telemetry** is off (`telemetry: { enabled: false }`); the API refuses to start if `BETTER_AUTH_TELEMETRY` is set to a truthy value.

### 5.2 Step-up (option A)

- **Routes are classified by effect.** Any route whose result can loosen something (fewer denies, higher or removed limits, added delays, separated limit counters, a held action released, the kill switch off) is a loosening operation: approve, kill switch off, confirm a policy revision, confirm a gateway, **reject a pending revision** (its denies and limits apply at once, so dismissing it drops them) and **revoke a gateway** (it then gets its own limit counters). Each needs a step-up proof when called with a session. Approver Bearer tokens (the key holder) are exempt. (Changed after review: reject and revoke were first listed as tightening.)
- **Tightening operations and reads** need only the session: deny, cancel, kill switch on, all reads, audit verify. Each route is marked `@Effect("none")`, `@Effect("tightens")` or `@StepUp`; an approver route marked neither is refused to sessions. A test runs every session-only route against a populated database and checks that nothing loosens.
- **Defence in depth:** the gateway also applies its own file deny policies to every call, after the API's answer, so even a loosened set of effective rules in the API cannot run what the local file denies.
- **Flow:** `POST /auth/step-up {op, target, content_hash?}` with the session returns WebAuthn request options (the owner's passkeys, `userVerification: "required"`) and a step-up id. The challenge is stored server-side, bound to the session, operation, target id and (for revisions) content hash. It expires in 2 minutes and is consumed once. The browser runs the ceremony and sends the assertion with the operation, e.g. `POST /actions/:id/approve {"step_up": {"id", "response"}}`.
- **Verification:** SimpleWebAuthn `verifyAuthenticationResponse` against the owner's stored passkeys, the configured origins and RP ID, user verification required; the signature counter is updated. The challenge row is consumed with a single `UPDATE ... WHERE consumed_at IS NULL`, so a proof can never be used twice or for anything else.
- **Fallback:** a TOTP code in place of the assertion (P2.1a2), single-use per time step.
- **Limit:** a step-up proves user presence, not intent. The WebAuthn prompt shows no operation; the binding to operation, target and hash is enforced by the API but only the browser shows it to the user. Whatever controls the browser can therefore get a valid proof for a different target (section 6). `CONSENT_BROWSER_APPROVALS=off`, the default, refuses every step-up operation to sessions (they keep reads and tightening); the approver key's token still works. `on` is opt-in, warned at startup and audited.

### 5.3 Reachability

- Desktop now: Next.js on `127.0.0.1:3000`, browsing at `http://localhost:3000`, forwarding `/api/*` to the API on `127.0.0.1:3001`. One origin: no CORS, first-party cookies, `connect-src 'self'`.
- P2.1 groundwork for phones: `CONSENT_WEB_ORIGINS` drives the RP ID, the CSRF origin check, the Host allowlist and the CSP; nothing hardcodes localhost. The browser only calls relative `/api/...` paths. `X-Forwarded-*` is never trusted: every caller, the agent included, comes from loopback, so the forwarder must authenticate itself (P2.1b) before a forwarded header means anything. The PWA manifest and service worker ship now (iOS push needs a home-screen install). Enrolment codes work on any configured origin.
- Push already works without reachability (outbound from the API to the browser's push service).

### 5.4 Screens

- **Inbox:** one focused card, the rest queued compactly. Preview from `params_preview` with a small label table (recipient, subject, attachment count, channel, path, amount; `key: value` otherwise); hidden fields counted, never shown. No manifest: "Consent Layer can't show this action's details". "Why am I asked?" shows `reason`, `provenance_detail`, the risk tier in words and the rule. Expiry countdown.
- **Approve and Deny keep fixed positions on every card** (Deny left, Approve right). Only the emphasis changes: Approve is filled normally; Deny is filled when provenance is `untrusted_content` or the decision is `needs_review`. Buttons never swap places.
- **Timeline:** per-agent filter, status as icon + text, staged actions with their undo countdown and Cancel, "Verify audit log". Needs `GET /actions` to gain an `agent` filter and a cursor.
- **Policy revisions:** the diff, each item "applies now" / "applies on confirm"; Confirm (step-up) or Reject.
- **Gateways:** Confirm (step-up) or Revoke (native `<dialog>`: it cancels that gateway's held actions).
- **Kill switch:** top bar, every screen, out of the thumb zone. On: one tap, no confirmation; the bar turns red and states how many held actions were cancelled. Off: confirmation plus step-up.

### 5.5 Web push

`web-push` in the API; subscriptions in `push_subscriptions`, deleted on 404/410. Sent after a new ASK commits, best effort, never affecting the decision. Text: "<agent> wants to run <action>", no parameter values (lock screens). Tap opens `/approvals/<id>`. Hand-written service worker for push and clicks only; no offline cache.

### 5.6 UI rules

- Approve/Deny 48 px in a sticky bottom bar; one filled button per screen; two decisions plus one disclosure per card.
- Skeletons on first load; a pending state on the pressed button within 100 ms; never optimistic success for state changes.
- Motion: transform and opacity only; entrances 200 ms, exits 140 ms, non-linear easing; list stagger 40 ms; press scale 0.96; hover styles only under `(hover: hover)`; `prefers-reduced-motion` removes movement; never blocks input; nothing over 320 ms. Approve/Deny only scale on press; the system passkey sheet is their feedback.
- End states: "Approved · running…" then "Sent ✓"; "Denied. Nothing was sent."; "Cancelled before it ran."; "Nothing needs you."
- WCAG 2.2 AA contrast, labels naming the target, an `aria-live` region, focus moves to the next card, status never by colour alone, axe in E2E.
- Stack: CSS Modules, native `<dialog>`, fetch with 5-second polling while visible. No UI, animation or data-fetching libraries.

### 5.7 Production hardening

- **CSRF:** cookies `SameSite=Lax`; every non-GET request authenticated by cookie needs an `Origin` in `CONSENT_WEB_ORIGINS` (and `Sec-Fetch-Site`, when sent, of `same-origin`) plus the header `x-consent-csrf: 1`. Better Auth checks origins on its own routes.
- **Cookies:** `__Secure-` prefix, `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, no `Domain` (see 9.3). Cookies are not separated by port, so every server on `localhost` receives the session cookie; documented for users.
- **Auth rate limits:** no lock-outs. Only verified failures count (a known passkey, or a session's step-up, whose proof failed), per passkey or session, after cheap parsing; a correct proof is never refused. Failed step-ups past 10 a minute get 429 and one summary. Step-up challenge requests are budgeted per session, 10 a minute (past that 429, nothing created or evicted; second review): whoever holds the session cookie can use that budget up, which keeps the user from confirming in that session but never confirms anything; failed sign-ins are summarised per passkey per minute. Better Auth's IP-keyed limiter is off (one shared bucket on loopback, or a forgeable `X-Forwarded-For`). The fallback's password/TOTP: 5 per 15 minutes (P2.1a2). (Changed after review, M1 and L1.)
- **DNS rebinding:** the API and Next.js refuse requests whose `Host` is not a loopback name or a configured origin's host.
- **CSP** (P2.1b): per-request nonce, `strict-dynamic`, `frame-ancestors 'none'`, `base-uri 'none'`, `object-src 'none'`, `worker-src 'self'`; plus `nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, COOP; HSTS only over HTTPS. `Cache-Control: no-store` on authenticated API responses.

### 5.8 Audit

Enrolment code issued, credential added, sign-in, sign-out, failed sign-ins (summarised per minute like rate-limited proposals), step-up success and failure, reset. Every approver action records how it was authorised: `via: "passkey"` (with a hash of the credential id), `"session"` (no proof: reads and tightening) or `"token"` (the approver key). (Changed after review, L3.) No codes, challenges, assertions or cookies in payloads.

## 6. Threat model additions

Session theft, an agent driving the user's browser (step-up; code-gated credentials activated in the terminal), CSRF, XSS (CSP), DNS rebinding, phishing (passkeys are origin-bound).

**An agent controlling the browser you enrol in can swap in its own passkey** (second review): it intercepts `verify-registration` and replaces the credential id and public key, copying the user's AAGUID, flags and transports; with attestation "none" nothing ties the key to the user's device, and the terminal shows what the user expects. **An agent controlling the same browser can redirect a step-up to a different action.** The user clicks Approve on A; the agent (CDP, Playwright, an extension) requests the challenge for B, and the user's tap produces a valid proof for B. Or it shows a fake sign-in whose passkey prompt is a step-up. CSP does not apply to browser automation. Step-up binding is correct on the server and still does not tell the user what they are confirming. So the browser is not a trusted display for high-stakes approvals: see P2.1b2. **Same-OS-user shell access:** an agent with a shell as the user can read `approver.key` and run `consent:enroll` to add its own passkey; the mitigation is Phase 5 OS-user isolation.

## 7. Milestones

Each one: green checks, diff, approval, commit.

1. **P2.1a, passkey auth in the API:** owner user and Better Auth tables (migration), enrolment codes and `consent:enroll`, endpoint allowlist, session-to-approver in `TokenGuard`, CSRF and Host checks, step-up on the four loosening routes, rate limits, audit events, `session.key`, docs and threat model.
   Items 2 to 7 below are superseded by section 11 (order: P2.1b2a, P2.1b, P2.1c, P2.1b2b; P2.1a2 and P2.1e moved to the backlog). Kept for the record.

2. **P2.1a2, fallback:** password + TOTP sign-in and TOTP step-up, code-gated (see 9.4).
3. **P2.1b, web shell:** **first task:** the Next.js forwarder authenticates to the API with a shared secret read from a `chmod 600` key file (like the other keys: distinct, a protected path, never the environment), so the API can tell its forwarded headers from anyone else's on loopback; until then the API trusts no forwarded header. Then forwarding, CSP and headers, login/enrol/step-up client, kill switch bar, tokens and motion, PWA manifest, Playwright (virtual authenticator) and axe.
4. **P2.1b2, trusted display** (added after review, H3; before the inbox). Enrolment moves off the browser an agent may drive (second review, H2 bypass): the terminal shows a QR code and the user enrols in their phone's browser over the private tunnel, or, for security keys, the terminal runs the ceremony itself through libfido2. Approvals of risk 3 or `untrusted_content` provenance must be confirmed outside the browser; the API refuses them from a session. Two ways, to be designed: `pnpm consent:approve <id>` (approver key; prints the full preview, reason, provenance detail and risk in the terminal, then asks), and web push to a phone with Approve/Deny action buttons (web push, formerly P2.1f, moves here). Open questions for the design: the phone has to reach the API to act (the private tunnel, so phone access moves ahead), and a notification that shows the preview conflicts with "no parameter values on lock screens" (5.5). `CONSENT_BROWSER_APPROVALS=off` (already shipped, and the default) turns browser approvals off entirely; `on` opts in.
5. **P2.1c, inbox.**
6. **P2.1d, timeline and audit verify,** with the `GET /actions` filter and cursor.
7. **P2.1e, revisions and gateways.**

## 8. Dependencies

Exact versions, recorded with their maintenance status in AGENTS.md as each is added. P2.1a: `better-auth` 1.7.28, `@better-auth/passkey` 1.7.28, `@simplewebauthn/server` 13.3.3 (the major `@better-auth/passkey` uses, so the API and the plugin verify with the same code).

## 9. What reading Better Auth 1.7.28 changed (builder's calls)

1. **One RP ID per instance.** The passkey plugin takes a single `rpID`, so all of `CONSENT_WEB_ORIGINS` must share one hostname (validated at startup). A phone on a second domain later means switching the origin and enrolling there, or a per-request RP ID; that is a later change, not a schema change. (The proposal said credentials would be stored per domain; that is not how the library works.)
2. **A signed-in session can add passkeys without any code.** With `requireSession: false`, the plugin skips `resolveUser` when a session exists. An agent driving the user's browser could then register its own credential (for example a CDP virtual authenticator) and pass every step-up. So `afterVerification` always requires and burns an enrolment code, and the endpoint allowlist closes passkey delete/update and everything else unused.
3. **`__Secure-`, not `__Host-`.** Better Auth only supports the `__Secure-` prefix. It sets no `Domain` and uses `Path=/`, which gives the same protection on a single host.
4. **The fallback is its own milestone (P2.1a2).** Better Auth's password and two-factor flows assume self-service sign-up and issue sessions on their own. Gating them on enrolment codes and making TOTP step-up single-use needs more care than the passkey path, so it follows it instead of slowing it down.
5. **No per-code attempt counter.** Codes are 256-bit; the redemption endpoint is rate-limited instead.
6. **Failed passkey sign-ins are not audited in P2.1a.** They cannot be guessed and are rate-limited; per-minute summaries arrive with the password + TOTP fallback (P2.1a2), where failures matter. Failed step-ups are audited (they need a session and are rate-limited per session).
7. **A step-up challenge is used up by any attempt** with its id in its session, even one for the wrong operation or target (found by a test).

## 10. Left to the builder

Table and column names beyond Better Auth's required schema, exact rate-limit numbers within the ranges above, error texts, file layout inside `apps/api`.

## 11. Re-plan (approved 2026-11-28): the desktop browser views and tightens

The P2.1a reviews showed the desktop browser is not a trusted display (H3: an agent driving it can redirect a step-up to another action; H2 bypass: it can swap its own passkey in at enrolment). So:

- **Desktop browser:** view and tighten only: inbox, timeline, audit verify, deny, cancel, kill switch on. Where Approve would go, it says `Approve in your terminal: pnpm consent:approve <id>` (or "on your phone" once paired).
- **Approving and every other loosening operation** (kill switch off, confirm or reject a revision, confirm or revoke a gateway) happen on a trusted display only: the terminal with the approver key now, a paired phone next.

This replaces "approvals of risk 3 or untrusted provenance outside the browser" (section 7, item 4): no approval comes from the desktop browser at all.

**Order:** P2.1b2a CLI approvals, P2.1b web shell, P2.1c inbox and timeline, P2.1b2b phone. Each touches auth or approvals, so each gets an independent read-only review before it is pushed. **Moved to the backlog:** P2.1a2 (password + TOTP: it would only sign the desktop in for viewing and tightening, a code typed into that browser can be redirected like a tap, and `consent:enroll --reset` is the recovery), the revisions and gateways screens (P2.1e; the CLI does both), and libfido2 enrolment in the terminal.

### 11.1 P2.1b2a: CLI approvals

- `pnpm consent:approve` lists the actions waiting for approval; `pnpm consent:approve <id>` and `pnpm consent:deny <id>` show the full preview and ask. `pnpm consent:kill-switch [status|on|off]`, `pnpm consent:revisions [<id> [confirm|reject]]` (shows the diff, each item "now" or "on confirm"; confirms with the `content_hash` it showed), `pnpm consent:gateways [<id> confirm|revoke]`.
- The preview: action, server and tool, agent, status and expiry, risk in words, provenance and its detail, reason, rule, decision, and every `params_preview` entry as `path: value`. Every key and value goes through `forTerminal()`; line breaks in a value are shown as `⏎`. Values that were cut (`…`, `…(+N more)`) and hidden fields (`[redacted]`) are counted and called out. A value with non-ASCII characters gets a second line with those characters as code points (`p<U+0430>ypal.com`), against look-alike addresses.
- Confirming means typing the operation's word: `approve`, `deny`, `off`, `confirm`, `reject` or `revoke` (case and surrounding spaces ignored). Anything else, or stdin that is not a terminal, sends nothing. Ctrl-C or EOF at any prompt (also `consent:enroll`'s) sends nothing and exits 130. `kill-switch on` asks nothing. Every printed line and question goes through `forTerminal()`.
- The API's refusal (expired, already decided elsewhere, kill switch on, unknown id) is printed, sanitised, with nothing changed and exit code 1. Uses the approver key (one-minute token per call), never a session; the API already audits `via: "token"`. No API changes.
- **Protected commands** (added at approval): a built-in DENY in core `decide()`, right after the protected-path check (rule 1c, `rule_id: protected_command`), for calls to tools that run commands whose strings reference the Consent Layer CLIs (`consent:<anything>`, the CLI entry files), core's key helpers (`signServiceToken`, `approverSecretFile`, `readKeyFile`), or any protected path (`.env*`, `consent.config.json`, key and state files). Strings are normalised first (Unicode NFKC, invisible characters, case, backslash escapes, quotes, `$HOME`/`${HOME}`/`~`, globs), and base64-looking blobs are decoded and checked; a blob also counts as a value Consent Layer could not read (`needs_review`: ASK, or DENY when untrusted at risk >= 2). A bare `consent-layer` mention is `needs_review` too (the reason names it), not a DENY. Because it is in `decide()`, it applies in the API, in the gateway on every call, offline and in the re-check before a held action runs. Best-effort: a determined agent with raw shell access as the same OS user is still the Phase 5 isolation problem, and the threat model says so. **Amended after the P2.1b2a review (2026-11-28):** rule 1c is a net for literal mentions, not a sandbox. Every cap fails closed (`needs_review`); a path that holds a key, a search that only mentions a CLI name, tools that build text (`base64 -d`, `xxd -r`, `rev`, `tr` ranges, `eval`, `printf %b`, `${!var}`) and writes whose text would reach Consent Layer or whose file runs later (git hooks, `package.json`, `Makefile`, shell start-up files, executable `.sh`) are asked about; braces are expanded; CLI entry files are matched by their installed path and as `node|tsx|bun approve`; generic key names need their `consent-layer/` directory. **Third review:** written content is never in a preview, log, actions row or audit event (size and sha256 only); the approval view decrypts it from the held params (`GET /actions/:id/content`, approver token only), secrets redacted, secrets files never shown. Rule 1b denies past its caps and treats any path-looking value as a path; rule 1c is linear, tracks `cd`, catches `node -e` imports.

### 11.2 P2.1b: web shell (view and tighten)

- **First task:** the Next.js forwarder authenticates to the API with a sixth key, `~/.config/consent-layer/forwarder.key` (`CONSENT_FORWARDER_SECRET_FILE`: `chmod 600`, distinct, a protected path, never the environment). Next 16's `proxy.ts` forwards `/api/*` with a one-minute HMAC token; the API answers `401` to a bad one and ignores every `x-forwarded-*` header unless it verifies.
- The same `proxy.ts` sets the per-request nonce CSP and the headers of 5.7 and checks the Host allowlist.
- Sign-in and `/enroll` pages use the browser's own WebAuthn JSON methods (`PublicKeyCredential.parseRequestOptionsFromJSON`, `parseCreationOptionsFromJSON`, `toJSON()`), no client library. Desktop passkeys are channel `desktop`.
- Shell with the kill switch bar: on in one tap, pending until the API answers, then "On · N held actions cancelled"; off says `pnpm consent:kill-switch off`.
- Design and motion tokens (CSS custom properties), `app/manifest.ts`, Playwright (CDP virtual authenticator) and axe. New dependencies pinned and listed in AGENTS.md.
- **Builder's calls (P2.1b, 2026-12-10):** the API reads one forwarded header, `x-forwarded-host`, and only once the forwarder token verifies; the app forwards a header allowlist, never `Authorization`; session cookies do not require the forwarder (a local process could send them through the app anyway); the enrolment code is redeemed on the press; no service worker until web push (P2.1b2b); system fonts and inline icons; `zod/mini` in the browser (jitless, for the CSP); a skip link is the first Tab stop and "Stop everything" the second; no `channel` column yet: every passkey is a desktop one until P2.1b2b's migration adds it.

### 11.3 P2.1c: inbox and timeline (view, deny, cancel)

- Inbox as in 5.4, with Deny on the left and, in Approve's place (same size and position), the terminal command with a copy button, so the phone can put the real Approve there.
- Timeline: `GET /actions` gains an `agent` filter and a cursor; staged actions with their undo countdown and Cancel; Verify audit log.
- **Builder's calls (P2.1c, 2026-12-11; plan `docs/design/plans/2026-12-11-p2.1c-inbox-timeline.md`):** Approve's slot holds "Copy approve command" and the full command sits on the line above (it does not fit half a phone card); `GET /agents` (first 200, `truncated`) feeds the filter, with an `(agent, id)` index; the inbox shows the oldest waiting action first, at most 200; any character outside ASCII in a preview value gets "Contains non-Latin letters. Check it in the terminal."; written content shows as its summary, and the browser never reads params or content; the words for risk, provenance and status move to core (`action-words.ts`); Cancel is for staged rows, a waiting row links to the inbox; Deny is filled with the primary colour (never red) when content the agent read asked or a value needs review, red being kept for errors and the kill switch.

### 11.4 P2.1b2b: the phone as the trusted display

Built 2026-12-11 to 2026-12-12 (plan `docs/design/plans/2026-12-11-p2.1b2b-phone.md`); this section says what was built.

- **Reach:** Tailscale Serve (`tailscale serve --bg http://127.0.0.1:3000`), documented in `docs/phone.md`, plus `pnpm consent:phone check` (Tailscale running; `CONSENT_WEB_ORIGINS` exactly the machine's `https://<name>.ts.net`; `/` served to the app and nothing else on that origin; nothing served to the API's port; Funnel off; other Serve ports on the name are a warning, since they get the app's cookies). **One origin:** `CONSENT_WEB_ORIGINS` becomes the `ts.net` origin only and the desktop opens the same URL (Better Auth takes one RP ID, 9.1); desktop passkeys are enrolled again once.
- **Phone enrolment (pairing):** `pnpm consent:enroll --phone` shows a QR code of `<origin>/pair#<code>` in the terminal; the phone's browser runs the ceremony, so no desktop browser touches it. Enrolments and passkeys carry a `channel` (`desktop` | `phone`). The phone shows a pairing code made from its device key and a one-time pairing token (5 minutes), and you type it in the terminal; the third wrong code cancels the pairing. On an iPhone, pairing happens only in the Home Screen app (its own storage, the only one that gets push).
- **Device key:** a passkey enrolled on the phone does not prove a request came from the phone: synced passkeys (iCloud Keychain, Google Password Manager) and hybrid sign-in let an agent-driven desktop browser use it. So the phone's `/pair` page also creates a non-extractable WebCrypto key (ECDSA P-256, in IndexedDB) and sends its public key when it redeems the code; the passkey and the device key are activated together when the typed code matches. A phone approval needs the passkey step-up **and** a device-key signature over the challenge, operation, target, content hash and expiry. A missing or invalid device key: the phone shows "Re-pair this phone" and the approval is refused, never a passkey-only fallback. Re-pairing is `pnpm consent:enroll --phone` from the terminal. `pnpm consent:passkeys list` shows each passkey's channel and device-key fingerprint; `remove` deletes the passkey with its device key and its push subscriptions.
- **The phone's approval page fetches and renders the action itself** from the API, never data passed from the desktop: `GET /actions/:id/params` (not `/content`), opened only to a request carrying a valid device-key signature, never to a session alone. It prints the terminal's own lines (core `describeHeader`, `describeParams`).
- **Device request proofs:** the phone signs its reads, its denials, its challenge requests and its push calls (`x-consent-device`: a domain tag, the method, the path with the action id, the body and the time; 120 s; accepted once, remembered in Postgres).
- **Step-up only for phone passkeys with their device key;** a desktop session cannot even ask for a challenge (that needs a device proof). `CONSENT_BROWSER_APPROVALS` is removed (ignored with a warning).
- **Deny stays open to any session** (changed at Task 3's review), like the kill switch on and cancel: it only tightens. A phone's deny carries its device proof and the audit names the phone (`via: "device"`); a desktop's is `via: "session"`.
- **Web push** (`vapid.key`, a seventh key, like the others). **Pushes are empty** (this replaces 5.5's payload): a push only wakes the phone's hand-written service worker, which asks the API what is waiting (`GET /push/waiting`, with a device proof) and shows one notification, updated in place: the count and the newest ask's agent ("3 actions waiting · claude-code"), never the action or a parameter value. Tapping opens `/approvals/<id>` when one waits, else the inbox; no action buttons on the notification. At most one push per subscription every 15 seconds. The page says notifications are on only when the API confirms it has this browser's subscription (`GET /push/subscriptions/mine`).
- **Three supported phone browsers, by push host:** Chrome on Android (`fcm.googleapis.com`), Firefox on Android (`updates.push.services.mozilla.com`), Safari on iPhone and iPad from the Home Screen, iOS 16.4 or later (`web.push.apple.com`). Exact host, https, port 443, no redirects; anything else is refused at subscribe.
- **Recommended setup** (documented now, in the threat model): run agents and their tools as a separate OS user or in a container that cannot read `~/.config/consent-layer` or the gateway's `state_dir`. Phase 5's daemon makes it the default.
- **Threat model:** closes the step-up redirect, and the enrolment swap for phone passkeys. A swapped desktop passkey still views and tightens (it can read every preview and the audit log, and deny, cancel and stop): documented.

**Builder's calls (agreed 2026-12-11):**

1. **A pairing code you type, not y/N.** The phone shows `XXXX XXXX`, made from its device key and the pairing's one-time token (5 minutes), and the terminal asks you to type it, never printing it. An agent that used the link first leaves your phone with nothing to type. The API compares and counts; the third wrong code cancels the pairing.
2. **A separate `/pair` page and link**, so the page knows it is pairing a phone before it redeems anything. On an iPhone, a Safari tab makes no key: it explains Home Screen first and copies the link, and the Home Screen app takes it by paste.
3. **The device key waits on the enrolment row and moves to the passkey row at activation** (`channel`, `device_public_key`, `device_key_fingerprint`). `consent:passkeys remove` deletes the passkey with its device key and its push subscriptions.
4. **Reads and denials use a signed request proof** (domain tag, method, path with the action id, body, `at`; 120 s; accepted once, remembered in Postgres until its window ends). **Approvals sign the server's single-use challenge** with its expiry. Asking for a challenge needs a request proof too, so a desktop session (and an agent sharing it) never gets one and cannot use up the phone's challenge budget.
5. **The phone shows the terminal's own lines.** `describeHeader` and `describeParams` live in core, so both trusted displays print the same text.
6. **Empty pushes; only the VAPID JWT is signed** (ES256 on `node:crypto`, P1363; `sub` `mailto:push@consent-layer.invalid`). No action data passes through Google, Apple or Mozilla, no payload encryption, no `web-push` package.
7. **Three supported phone browsers, by push host** (above). The API cannot be used to POST to local services.
8. **`vapid.key` is 32 random bytes like the other keys** (a P-256 private scalar), so `consent:setup` writes it unchanged; an invalid value gets a clear error telling you to rotate it.
9. **The API supports phone step-up for all six loosening operations,** but the phone UI only approves and denies in P2.1b2b. Kill switch off, revisions and gateways on the phone are P2.1b2c (11.5).
10. **The desktop inbox keeps Deny** (session only, as in P2.1c), and the approve slot shows "Copy approve command". On a phone, Deny signs a request proof with the device key, the approve slot becomes "Review and approve", and a compact notifications prompt sits at the top of the inbox while notifications are not on; once the API confirms them, only a small "Notifications on" line below the list (changed at Task 9's review, 2026-12-12).
11. **`CONSENT_BROWSER_APPROVALS` is ignored with a warning, not refused,** so an old `.env` still starts. Nothing can turn browser approvals on.
12. **QR code with `uqr`** (MIT, no dependencies), Unicode half blocks with a 4-module quiet zone, dark by default and `--light` for a light terminal; the link is printed under it.
13. **Deny takes no passkey tap and needs no device key.** Denying only tightens; on a phone the deny carries a request proof, so the audit says which phone; a proof that is sent must verify.

### 11.5 P2.1b2c: the phone required once paired

- **After pairing, the phone is required by default** (added at the P2.1b2a review, moved here from 11.4 on 2026-12-11): while a phone is paired, the API refuses the approver key's token for the six loosening operations (approve, kill switch off, confirm or reject a revision, confirm or revoke a gateway); they need the phone's step-up. The approver key is kept for enrolment (`consent:enroll`, `--phone`, `--reset`), removing passkeys, tightening and recovery (unpairing a lost phone). `consent:approve` and friends say so and point to the phone.
- **Phone screens** for turning the kill switch off, for policy revisions (the rules and what confirming changes, with the diff checked against the revision's `content_hash` before confirming, as the CLI does) and for gateways (confirm, revoke).
- After the agent-native adapters milestone (a Claude Code `PreToolUse` hook first).
