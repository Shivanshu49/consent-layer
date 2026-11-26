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
- **Kill switch hot reload:** the gateway polls `consent.config.json` and applies `kill_switch` live; other changes need a restart. An invalid or missing file forces the kill switch ON until the file is valid again.
- **Held actions (P1.2 -> P1.4):** ASK and DELAY return a non-error "Not run yet" result and never run until P1.4 adds approval and the delay queue. The gateway drops upstream `outputSchema` from `tools/list` so held results stay valid.
- **Timings:** ASK expires after 1h (configurable). DELAY uses `undo_window_sec`, default 120s.
- **Storage:** Drizzle ORM. Audit log is one global chain under a Postgres advisory lock; a trigger blocks UPDATE/DELETE. Payloads are redacted.
- **Auth:** gateway -> API uses a short-lived HMAC-signed token; secret from env.
- **Toolchain:** Node 24, pnpm 9 (`packageManager`), TypeScript 6.0 (typescript-eslint does not support 7 yet), Python 3.12 via uv. Package scope `@consent-layer/*`. MCP: the v2 TypeScript SDK (`@modelcontextprotocol/server` + `@modelcontextprotocol/client`), the stable successor to the `@modelcontextprotocol/sdk` package PLAN.md names; it serves both the 2025 and 2026-07-28 protocol eras. Telemetry off when running tools locally (`DO_NOT_TRACK=1`, `NEXT_TELEMETRY_DISABLED=1`).
- **Licensing:** MIT for `spec/` and `packages/sdk-*`, AGPL-3.0 elsewhere. `sdk-ts` must never import `core` or `gateway`.
