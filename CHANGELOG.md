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
- Unknown tool calls create no ActionRecord but log a `rejected_unknown_tool` event (agent, requested name, timestamp, redacted params).
- MCP SDK pinned to exact stable versions: `@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.4.0.
- PLAN.md backlog: tool definition pinning (rug-pull defence), tool description scanning (tool-poisoning defence), `tools/list_changed` refresh, remote server auth, progress notification forwarding.
- `docs/claude-desktop.md`: pointing Claude Desktop at the gateway. `consent.config.json` is git-ignored (it may hold upstream tokens).

### Security

- `resolveManifest` no longer spreads a server-embedded manifest. Each field is rebuilt so it can only move the safer way: embedded `params_preview` is ignored (a server could otherwise un-redact parameters in logs), `undo_window_sec` can only lengthen the 120 s default (a server could otherwise set it to 0 and skip the undo window), and the description is labelled `Unverified, from server "<name>"`.
