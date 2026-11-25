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
- `resolveManifest(tool, local?)`: user-local manifests are authoritative; server-embedded manifests and MCP `destructiveHint` may only raise risk; embedded actions cannot claim another server's namespace. Inference returns the default risk 2 until name inference lands (P1.1/P1.2).

### Security

- `resolveManifest` no longer spreads a server-embedded manifest. Each field is rebuilt so it can only move the safer way: embedded `params_preview` is ignored (a server could otherwise un-redact parameters in logs), `undo_window_sec` can only lengthen the 120 s default (a server could otherwise set it to 0 and skip the undo window), and the description is labelled `Unverified, from server "<name>"`.
