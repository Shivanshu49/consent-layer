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
