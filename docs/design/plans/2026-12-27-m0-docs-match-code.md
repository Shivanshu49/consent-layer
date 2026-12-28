# M0. Docs match the code

PLAN.md, PROMPTS.md and some guides describe the project as it was planned or as it was weeks ago. This milestone corrects them and adds a test, so that later milestones cannot drift again.

## Steps

1. `packages/cli/src/docs.test.ts` compares the docs with the code: relative links and headings, `pnpm` scripts, `CONSENT_*` variables, and the API's routes. Plans, the design spec and the changelog say what was true on their day, so only their links are checked.
2. Correct PLAN.md: tech stack, repository structure, roadmap, and section 8 with the code and the test for each tick.
3. Correct PROMPTS.md: the state of each prompt, and the open prompts where the rules in AGENTS.md are newer.
4. Correct the guides.
5. Write the rules for the work on `next` in AGENTS.md.

M1 rewrites README.md and the live guide for the one-command install. So here README.md stays as it is: its steps are right for a checkout.

## Differences found

### PLAN.md

| What it said                                                                                                 | What is true                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The gateway uses `@modelcontextprotocol/sdk`                                                                 | It uses the v2 packages `@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.4.0                                                                                                                                                                                  |
| PostgreSQL is "Supabase for MVP"                                                                             | PostgreSQL 16 on the user's machine                                                                                                                                                                                                                                              |
| The tech stack does not name Drizzle, Better Auth, Playwright, Testcontainers, the npm package or the images | All are in use                                                                                                                                                                                                                                                                   |
| `infra/` has Terraform                                                                                       | It has only `docker-compose.yml`, a check script and a Postgres start script                                                                                                                                                                                                     |
| The structure has no `examples/`, `docs/` or `.github/`, and does not say which folders are empty            | `sdk-ts` has one empty module. `sdk-python`, `adapters`, `trust-ml` and `daemon` have only a README                                                                                                                                                                              |
| `packages/adapters` has an OpenClaw adapter                                                                  | No milestone asks for one. It is not in the structure now. "One-click connectors" in Phase 4 still names OpenClaw                                                                                                                                                                |
| The one-command install is not in the roadmap                                                                | PRs 1 to 6 of its plan are merged                                                                                                                                                                                                                                                |
| Phase 4 wants "lock-screen approvals" and "approval bots"                                                    | The rules allow neither: no approval without biometrics, and bots only show and tighten                                                                                                                                                                                          |
| Default manifests: "today, risk comes from name inference, plus user-local manifests"                        | The gateway already ships manifests for the filesystem server and 16 GitHub tools                                                                                                                                                                                                |
| Section 8 had three ticks and no proof                                                                       | Each tick now names its code and its tests. Four lines had several claims in one, so they are split. New ticks: request validation, short-lived approval tokens, rate limits, private rotatable secrets, passkey sign-in, health checks and migrations with backups, tests in CI |
| Section 11, "This week", listed the first three tasks of November                                            | The milestones on `next`                                                                                                                                                                                                                                                         |
| The backlog said "do not build yet"                                                                          | Open on `next`, but for the SQLite runtime, and H1b and L3 of rule 1c                                                                                                                                                                                                            |

### PROMPTS.md

| What it said                                                                                             | What is true                                                          |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| P1.1 `@modelcontextprotocol/sdk`, P1.4 "Prisma or Drizzle", P2.1 "Auth.js or Supabase Auth", P2.3 SQLite | MCP SDK v2, Drizzle, Better Auth passkeys, no SQLite                  |
| P1.4 the timer executes the action                                                                       | The gateway executes it, because it owns the connections to the tools |
| P1.6 the injected send is "blocked"                                                                      | It is held for approval (`ASK`)                                       |
| P2.1 approve in the browser, revert in the timeline                                                      | Approve on the phone or in the terminal. Revert is M6                 |
| P3.1 promotion happens by itself                                                                         | The user confirms each promotion                                      |
| P4.1 approve from the lock screen "without opening the app", biometrics only for risk 3                  | A notification never approves. Every approval needs biometrics        |

### Guides

| File                                                   | Difference                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/api.md`                                          | Named `GET /actions/:id/content`, which was replaced by `/params`. Did not name `POST /enrollments/:id/discard` in full, `CONSENT_POSTGRES_PASSWORD_FILE`, `CONSENT_POSTGRES_APP_PASSWORD_FILE`, `CONSENT_SERVICE_SECRET`, `CONSENT_AUDIT_KEY` or `CONSENT_SESSION_SECRET` |
| `docs/claude-desktop.md`                               | Said "Status (P1.4)" and that approvals go by hand with `curl` "until the approvals app"                                                                                                                                                                                   |
| `docs/installer.md`                                    | "SQLite support is deferred": there is none, and none is planned now                                                                                                                                                                                                       |
| `docs/claude-code.md`                                  | The installed command comes "later in v0.2.0": it is built, not published                                                                                                                                                                                                  |
| `docs/policies.md`                                     | The list of protected key files did not have `forwarder.key` and `vapid.key` (the code protects them)                                                                                                                                                                      |
| `docs/THREAT_MODEL.md`                                 | "Covers Phase 1, ...": it also covers the hook, the installer, `up` and the release                                                                                                                                                                                        |
| `docs/design/specs/2026-11-27-approvals-pwa-design.md` | "Status: approved": it is built                                                                                                                                                                                                                                            |
| `docs/design/plans/2026-12-22-one-command-install.md`  | "PR 6 is open as a draft PR": it is merged                                                                                                                                                                                                                                 |
| `packages/core/src/decide.ts`                          | A `TODO(P1.4)` for something that P1.4 did                                                                                                                                                                                                                                 |

These say "not published yet". That is still true, and M1 lists what to change on the day of the release: `README.md`, `docs/up.md`, `docs/images.md`, `docs/installer.md`, `docs/claude-code.md`.
