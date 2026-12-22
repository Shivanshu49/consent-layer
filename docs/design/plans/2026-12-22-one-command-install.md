# One-command install (v0.2.0)

`npx consent-layer up` starts Postgres, Redis, the API and the approvals app from pinned images, with no checkout.

**Status:** PR 1 is on `feat/approver-public-key` and needs its independent review before a push. PR 2 starts only when this plan and that review are approved.

## Decisions (2026-12-22)

**1. Approver tokens use Ed25519.** The API needed `approver.key` (one shared HMAC key to sign and verify), which a container must never get. Now the 32 bytes in `approver.key` are the private seed, and the API reads only `approver.pub`.

- No fallback: every old HMAC approver token is refused. The scope fixes the algorithm, never the token.
- Request binding, single-use `jti`, expiry and `PHONE_REQUIRED` stay as they are.
- `approver.pub` is public, but whoever replaces it can approve. It is protected from writes like the keys (reserved file name, rule 1b). The API reads it once at start and refuses a missing or malformed file.
- Setup and doctor check that it matches `approver.key`. On a mismatch setup stops, explains and replaces nothing.
- No API server code path reads `approver.key`. An older CLI gets a clear "update" error.

**2. Container network, behind one setting.** `CONSENT_CONTAINER=1`, set only by our two images (`ENV` in their Dockerfiles). No host command, `.env.example` or host instruction sets it. Any other value is refused. Without it, the API and the app behave exactly as today, and a test proves it. With it, the API is stricter about the database (decision 5), and exactly three rules are relaxed:

- The API and the app listen on `0.0.0.0` inside their container.
- The app's `CONSENT_API_URL` accepts exactly `http://consent-layer-api:3001`, besides today's `http://127.0.0.1:<port>`.
- `hostAllowed()` in `apps/api/src/auth.ts` also accepts the exact header `consent-layer-api:3001`. Today it takes only loopback names and the app's origins, so it would answer `421` to the app. Tests: that host is refused without the setting; with it, another port, no port, a suffix (`consent-layer-api.evil.com:3001`), the other containers' names and any other host are still refused.

A shared network namespace would avoid all three, but Postgres trusts loopback without a password (checked in the image).

**3. Approval commands run from the fixed path.** `up` installs the CLI in the key directory, and the app shows `~/.config/consent-layer/bin/consent-layer approve <id>`. Rule 1c stays unchanged: it DENIES that path to agents, but only ASKs for `npx consent-layer approve` (both tested).

- `up` creates and reads keys, so it has the same planted-package risk: `npx` prefers a project's own `node_modules`. The docs say to run the first `npx consent-layer up` from your home directory.
- After that, `up`, `down`, `status`, `doctor` and the approval commands use the installed path. Through `npx`, all but `up` refuse and print it. This guides people; it cannot stop a planted package, which would not refuse.
- To upgrade, run `npx consent-layer@<version> up` from your home directory. It replaces the installed copy.
- The docs state the limit: a process running as the same OS user, outside the hook and gateway, can still change these files.

**4. macOS is labelled "untested" in v0.2.0.** There is no Mac to test on.

**5. Only the migration container gets the owner's database URL.** The API container gets the app role's URL only. In container mode the API never migrates. It refuses to start if it is given an owner URL, if its role owns the tables, or if a migration is still to run. (`postgres.password` is the owner's password too; only Postgres itself also gets that.)

**6. First npm publish:** a short-lived token, limited as far as npm allows and revoked right after the publish. Then [trusted publishing](https://docs.npmjs.com/trusted-publishers), which needs an existing package. The details are decided before PR 6.

## How it runs

- The CLI calls `docker` or `podman` directly, not Compose. Podman may have no Compose, and the `docker` command rejects the user mapping Podman needs (tested). If `docker` really talks to Podman, it uses `podman`.
- Minimum Docker on Linux is 28.3.3. [Before 28.0](https://docs.docker.com/engine/network/port-publishing/), the local network could reach ports published on `127.0.0.1`; [28.2 to 28.3.2](https://www.tenable.com/plugins/nessus/243284) had a related bug. Minimum Podman is 4.9.
- A dedicated network, `consent-layer`, holds only our four services: Postgres, Redis, the API and the app. The migration step joins it for its one run, then exits.
- Only ports 3000 (app) and 3001 (API) are published, on `127.0.0.1`. The API's is needed because the gateway, the hook and your terminal commands run on the host. Nothing on the host needs Postgres or Redis, so they are not published: migrations and `pg_dump` run in containers. (`infra/docker-compose.yml`, for development, still publishes both on `127.0.0.1`.)
- Our containers: non-root, read-only filesystem, no capabilities, `no-new-privileges`. The official Postgres and Redis images start as root in the container to read their password, then drop to their own user, as today.
- Mounts, one file each:
  - Postgres: `postgres.password`. Redis: `redis.password`.
  - Migration (runs once, then exits): `migration-database.url` (the owner's, mounted nowhere else) and `database.url`, for the role it creates.
  - API: `database.url`, `redis.password`, `approver.pub`, the service, audit, session, forwarder, VAPID and data keys, and the audit checkpoint log (writable).
  - Web: `forwarder.key`.
- The API no longer gets the database owner's URL. The migration step creates the runtime role, so its password leaves Postgres's environment, where it sits today.
- Ports, origins and engine choice are saved in `settings.json` in the key directory. The npm CLI never reads a project's `.env`.

## Commands in the npm package

- New: `up`, `down`, `status`, `delete-data` (type `delete data`), `audit` (verify), `hook install` and `hook uninstall`.
- Moved from the repo: setup (with `--rotate`), doctor, enroll, passkeys, approve, deny, cancel, kill-switch, revisions, gateways, phone check.
- Two corrections: there is no audit script today (only the API route), and the hook install is a manual paste.
- Not included: `compile`, because its Anthropic key must be an environment variable.
- `up`, `down` and the rest stop on Windows with "not supported yet". `init` and `uninstall` still work.

## How non-root containers read `chmod 600` files

- **Docker on Linux:** run as your uid and gid, so the owner matches.
- **Rootless Podman:** add `--userns=keep-id`. Tested here: readable with it, refused without it.
- **SELinux:** mount each file with `:z`. Tested on Fedora: refused without the label. It relabels those files, never the directory.
- **Docker Desktop on macOS:** run as your uid. Reports conflict on which owner the container sees ([1](https://github.com/docker/for-mac/issues/6243), [2](https://github.com/docker/for-mac/issues/6734)), so this is unproven and v0.2.0 says "untested".
- **Every engine:** `up` first mounts a dummy `chmod 600` file. If the owner or mode is wrong, it stops before mounting a real key. Rootless Docker and running as root are refused in v0.2.0.
- A running container keeps the old file after `--rotate` (tested), so `up` recreates containers whose files changed.

## Upgrades and failed migrations

1. Pull the new images while the old version runs. Then stop the old API and app, but keep their containers.
2. Save a `pg_dump` in the key directory (`chmod 600`, last three kept). No dump, no migration.
3. Run the migration. Drizzle applies all pending files in one transaction, and none of our 15 has a statement that cannot roll back. A failure halfway leaves the old schema.
4. **If it fails:** `up` restarts the old containers, shows the error and dump path, and exits 1.
5. **If it succeeds but the new API is unhealthy:** everything stays stopped, so only reads run. Run `up` again or restore the dump (documented steps, no command).
6. New check: an older API refuses a newer database.

From v0.1.0: stop the API and app, run `pnpm infra:down`, then `up`. It reuses your keys and the `consent-layer_pgdata` volume, so passkeys, rules and audit history stay. Pass a custom `CONSENT_WEB_ORIGINS` once.

## What an agent running as you can still do (for THREAT_MODEL.md)

- Read every key file, including `approver.key`, replace `approver.pub` with its own, and change the installed CLI. The hook and gateway block this only for calls that pass through them.
- Enter any container, open Postgres as superuser without a password, approve rows, and rewrite the audit log with its key.
- Stop or replace containers, put a fake API on port 3001, or delete the volumes. Membership of the `docker` group equals root.
- Rule 1c asks when a command names `consent-layer`, but `docker ps -q | xargs docker rm -f` passes (tested). Stopping the API fails closed.
- Containers do help against a compromised web app and against tool servers running as another user. The advice stays: run tool servers as another OS user, outside the `docker` group.

## Pull requests, in order

1. **Approver public key.** `core/secrets.ts`; API `env`, `http`, `app.module`, `setup`, `doctor`; gateway protected paths; test harness and demo. Tests: old key files work; an HMAC token gets the "update" error; a token fails for another request or key, or a second time; the API starts and takes an approval with `approver.key` absent; setup and doctor report a mismatch.
2. **Separate migration step.** API `db.ts`, `env.ts`, new `migrate.ts`. Adds `CONSENT_CONTAINER`, used here only for decision 5. Tests: a broken last migration rolls everything back; a newer database is refused; in container mode the API never migrates and refuses an owner URL, an owner role and an older database; without the setting it starts and migrates as today.
3. **Commands in the package.** API command files export `main`; one helper prints the right command name; `packages/cli` gets the dispatcher, `audit` and `hook`. Tests: each command from the packed file, hook install keeps other hooks, rule 1c results for the new path.
4. **Images.** `apps/api/Dockerfile`, `apps/web/Dockerfile`, `.dockerignore`, Next standalone output, `apps/web/lib/config.ts`, `hostAllowed()` and the listen address for container mode. Base images pinned by digest, amd64 and arm64, health checks. Tests: both start as a random uid on a read-only filesystem; the host, URL and listen-address rules in decision 2 with the setting, and today's behaviour of the API and the app without it; only the two Dockerfiles set it.
5. **`up`, `down`, `status`, `delete-data`.** `packages/cli/src/engine.ts` and `stack.ts`; threat model and upgrade docs. Tests: every published port in the generated commands and in `infra/docker-compose.yml` is bound to `127.0.0.1`, and Postgres and Redis publish none in `up`. The CI test is below.
6. **Release.** `release.yml`, `SECURITY.md`, action SHAs in `ci.yml`. One job on a `v*` tag, held by a `release` environment that needs your approval: check tag and version, push images, write their digests into the CLI, test it, then `npm publish --provenance`.
7. **README and live guide.** Merge only after publishing, because merging deploys the guide.

PRs 1, 2, 4, 5 and 6 get an independent review in a separate session before any push.

## Tests for `up`

- **CI, no checkout:** Docker on amd64 and arm64, Podman on amd64. Install the tarball, then `up` twice, `init`, a held action, approval in a real pseudo-terminal, `uninstall`, `down`, `up` again with data intact.
- **Secret scan:** no secret value in `inspect`, logs, image history, or any container's environment or command line; no `approver.key` mount, and the owner's URL only in the migration container; `inspect` shows every published port on `127.0.0.1` and only our containers on the network.
- **Failure cases:** port taken, `up` interrupted or run twice at once, data volume present but keys missing (stop, never make new keys), broken migration on a v0.1.0 database.
- **`delete-data`** archives the checkpoint log too, or audit verify would report truncation forever.
- **By hand:** Fedora with SELinux (CI has none), under a separate stack name so a real installation is untouched.

## Only you can do

- Turn on private vulnerability reporting, create the `release` environment with yourself as reviewer, and make the two GHCR packages public after the first push.
- The backlog line you asked for is already in PLAN.md (commit 6464c8a).
