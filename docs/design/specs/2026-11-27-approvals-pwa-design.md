# P2.1 Approvals PWA: design

Status: approved 2026-11-27 (proposal plus four changes). Section 9 lists what reading Better Auth 1.7.28 changed; those are the builder's calls, flagged for review.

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
