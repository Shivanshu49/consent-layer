# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- `AGENTS.md` (session rules, workflow, agreed decisions) and `CLAUDE.md` pointing to it.
- P0.1 monorepo scaffold: pnpm workspaces + Turborepo; `packages/{core,gateway,sdk-ts}` (TS stubs), `apps/api` (NestJS 12, `GET /health`), `apps/web` (Next.js 16 App Router); README stubs for `sdk-python`, `adapters`, `trust-ml`, `daemon`.
- Shared strict `tsconfig.base.json`, ESLint 10 flat config with type-aware typescript-eslint, Prettier, Vitest (SWC for Nest decorators).
- `infra/docker-compose.yml` (Postgres 16, Redis 7 with `noeviction` + AOF, both bound to 127.0.0.1) and `.env.example`.
- GitHub Actions CI: install, lint, typecheck, test, build on PRs and pushes to `main`.
- Licenses: AGPL-3.0 at the root, MIT in `spec/`, `packages/sdk-ts`, `packages/sdk-python`.
- P0.2 Action Manifest v0.1: `spec/action-manifest-v0.1.md` (fields, risk tiers, MCP `_meta` embedding with raise-only trust rules, name-based fallback, manifests directory, versioning, security notes), `spec/action-manifest.schema.json` (JSON Schema 2020-12) and six examples in `spec/examples/`.
- `@consent-layer/core`: `ManifestSchema` (Zod 4, mirrors the JSON Schema) and `loadManifests(dir)`, which refuses the whole directory on any invalid file, unsupported `manifest_version` or duplicate action. Tests run one case table through both Zod and Ajv so the schemas cannot drift.
- `resolveManifest(tool, local?)`: user-local manifests are authoritative; server-embedded manifests and MCP `destructiveHint` may only raise risk; embedded actions cannot claim another server's namespace. Inference returns the default risk 2 until name inference lands (P1.2).
- P1.1 MCP gateway (`@consent-layer/gateway`, `consent-gateway` bin) on the v2 MCP TypeScript SDK (`@modelcontextprotocol/server` + `/client`). Connects to the stdio and Streamable HTTP servers in `consent.config.json` (Zod-validated), exposes their tools as `<server>__<tool>`, and logs every `tools/call` as an ActionRecord (ulid id, agent, server, tool, action, provenance `unknown`) when proposed and when done/failed, as JSON lines on stderr. No decision logic yet: every call is forwarded.
- `redactParams` / `looksSecret` in `@consent-layer/core`: only `params_preview` names keep their value (strings clipped to 200 chars, arrays to 20 items, nesting to 3 levels); credential-like names are always redacted.
- Gateway safety: refuses to start on an alias to a missing local manifest; one failing upstream does not take down the others; warns about tool names some clients reject.
- `docs/claude-desktop.md`: pointing Claude Desktop at the gateway. `consent.config.json` is git-ignored (it may hold upstream tokens).
- Unknown tool calls create no ActionRecord but log a `rejected_unknown_tool` event (agent, requested name, timestamp, redacted params).
- MCP SDK pinned to exact stable versions: `@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.4.0.
- PLAN.md backlog: tool definition pinning (rug-pull defence), tool description scanning (tool-poisoning defence), `tools/list_changed` refresh, remote server auth, progress notification forwarding.
- P1.2 `decide(action, context)` in `@consent-layer/core`: kill switch -> deny policies -> blast-radius limits -> untrusted provenance (ASK, DENY at risk 3) -> delay policies (risk <= 2) -> risk tiers -> fail closed to ASK. Never throws; every decision has a plain-English `reason` and a `rule_id`.
- Policy and limit schemas (Zod): deny/delay policies with action globs and text/number conditions; count, sum and items limits over rolling windows. List values (arrays or `,`/`;` strings) match with "any" for deny and "every" for delay, so one outside recipient blocks a deny rule and defeats a delay rule.
- Name inference per spec section 5 (`tokenize`, `inferRisk`) with a test table; `resolveManifest` now uses it.
- `canonicalJson` (sorted keys) for identifying identical calls; reused for audit hashing later.
- Gateway: every call is decided. DENY returns an error result with the reason; ASK and DELAY return a "Not run yet" result with the action id and are held (approval and the delay queue arrive in P1.4); an identical retry returns the same action. `kill_switch`, `policies` and `limits` in `consent.config.json`.
- Bundled manifests for servers named `filesystem` (official filesystem server) and `github` (GitHub's MCP server); the user's own manifests override them per action.
- `docs/policies.md`.
- Name inference is stricter: read-only (risk 0) only if the first word is a read verb and no other word is a write or dangerous verb (`search_and_replace` -> 2, `list_then_send` -> 2, `get_and_delete` -> 3).
- Kill switch hot reload: the gateway polls `consent.config.json` and applies `kill_switch` within about a second (`kill_switch_changed`); other edits are logged as `config_change_ignored`. An invalid or missing file forces the kill switch on (`config_invalid`, level error) until it is valid again.
- P1.3 provenance tracking in the gateway (`provenance.ts`): every tool result is untrusted content. It taints the session for the next `provenance.taint_calls` calls (default: until the client signals a new user turn via `_meta["consent-layer/user_turn"]`; `0`: off). Separately, and across user turns, an action whose params contain an email address, URL host or 21+ character run of text from an earlier result is tagged `untrusted_content`. Untainted calls are tagged `agent`. Memory is bounded per session (256,000 characters, 5,000 addresses and hosts).
- `provenance_detail` on the action log line and in decision reasons, e.g. `"hacker@x.com" in "to" appeared in the result of mail.read_inbox` (copied text is never quoted).
- `docs/provenance.md`, including the limits of the heuristic.

### Changed

- The gateway no longer passes upstream tools' `outputSchema` to the client: held and denied results have no `structuredContent`, which clients reject for a tool that declares an output schema. Structured results of tools that ran still pass through.

### Security

- Policy conditions no longer fail open on values they cannot read. Amounts are parsed from `"1,500"`, `"$1500"`, `"1500 USD"` and `"USD 1,500.50"`; recipient objects and nested arrays are judged by the addresses inside them (`email`, `address`, `emailAddress`, `value`, Microsoft Graph `{ emailAddress: { address } }`). A value that still cannot be read (`"1.5k"`, an object without an address, a boolean, null) is never allowed and never silently denied: the call is asked about (`needs_review`, "Couldn't read amount, needs your review."), a delay does not apply, and an untrusted call at risk >= 2 is denied. Spend limits ask for review on an unreadable amount.
- Text policy conditions normalise values before matching (NFKC, zero-width characters removed, trimmed, lowercased; `Name <addr>`, quoted and `mailto:` forms reduced to the address), split lists on `,`, `;` and line breaks outside quotes, split run-together addresses apart, and fall back to splitting on every separator when a quote or bracket is left open. A deny on `x@evil.com` now catches `X@EVIL.COM`, `Bob <x@evil.com>` and `"Bob <x@evil.com> me@company.com"`.
- Limits count actions waiting for approval or staged behind an undo window, not only those that ran, so an agent cannot queue past a limit (release on cancel/deny/expiry arrives in P1.4).
- Config read errors no longer quote the file's contents (Node's JSON parse messages could have put an upstream token into the log).
- `resolveManifest` no longer spreads a server-embedded manifest. Each field is rebuilt so it can only move the safer way: embedded `params_preview` is ignored (a server could otherwise un-redact parameters in logs), `undo_window_sec` can only lengthen the 120 s default (a server could otherwise set it to 0 and skip the undo window), and the description is labelled `Unverified, from server "<name>"`.
