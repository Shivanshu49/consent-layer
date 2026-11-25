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
- **Provenance:** enum includes `unknown`, treated like `agent`. Taint is sticky per session; cleared by a configurable call count or a client `_meta` user-turn hint.
- **Manifests:** lookup order is local `manifests/` (trusted) -> server-embedded annotation (may only raise risk) -> name inference -> default risk 2. Alias map in `consent.config.json` maps `(server, tool)` to a manifest action.
- **Gateway:** exposes tools as `server__tool`. Logs JSON to stderr (stdout is the stdio JSON-RPC channel). Params not in `params_preview` are `[redacted]`; no manifest means all params redacted. DENY = `CallToolResult` with `isError: true` and the reason.
- **Limits:** blast-radius limits are defined in policy config with explicit param paths. Counters count only actions that will run. In-memory until P1.4, then Postgres.
- **Timings:** ASK expires after 1h (configurable). DELAY uses `undo_window_sec`, default 120s.
- **Storage:** Drizzle ORM. Audit log is one global chain under a Postgres advisory lock; a trigger blocks UPDATE/DELETE. Payloads are redacted.
- **Auth:** gateway -> API uses a short-lived HMAC-signed token; secret from env.
- **Toolchain:** Node 24, pnpm 9 (`packageManager`), TypeScript 6.0 (typescript-eslint does not support 7 yet), Python 3.12 via uv. Package scope `@consent-layer/*`. Telemetry off when running tools locally (`DO_NOT_TRACK=1`, `NEXT_TELEMETRY_DISABLED=1`).
- **Licensing:** MIT for `spec/` and `packages/sdk-*`, AGPL-3.0 elsewhere. `sdk-ts` must never import `core` or `gateway`.
