# One-command install (v0.2.0)

`npx consent-layer up` starts Postgres, Redis, the API and the approvals app from pinned images, with no checkout.

**Status:** approved with the changes of the PR 1 review, which are in this version. PRs 1 to 6 are merged (3 and 5 in three parts each). PR 7 is [milestone M1](2026-12-27-m1-readme-and-guide.md) on `next`. The password part of PR 5 is approved (2026-12-23), with the three conditions listed there.

## Decisions (2026-12-22)

**1. Approver tokens use Ed25519.** The API needed `approver.key` (one shared HMAC key to sign and verify), which a container must never get. Now the 32 bytes in `approver.key` are the private seed, and the API reads only `approver.pub`.

- No fallback: every old HMAC approver token is refused. The scope fixes the algorithm, never the token.
- Request binding, single-use `jti`, expiry and `PHONE_REQUIRED` stay as they are.
- `approver.pub` is public, but whoever replaces it can approve. It is protected from writes like the keys (reserved file name, rule 1b). The API reads it once at start and refuses a missing or malformed file.
- Setup and doctor check that it matches `approver.key`. On a mismatch setup stops, explains and replaces nothing.
- Rotating either file needs a terminal and the typed word `rotate`. If `approver.key` is lost, setup stops before it creates anything, and `--rotate approver.key` makes a new pair. One file under both names is refused.
- If `CONSENT_APPROVER_SECRET_FILE` or `CONSENT_APPROVER_PUBLIC_KEY_FILE` is set, making the first `approver.pub` needs a terminal and the typed word `create`, after both paths are shown. `up` follows the same rule.
- Rule 1c denies commands that run `consent-setup.js` or name `approver.pub` (a fail-open fix; the rule is otherwise frozen).
- No API server code path reads `approver.key`. An older CLI gets a clear "update" error.

**2. Container network, behind one setting.** `CONSENT_CONTAINER=1`, set only by our two images (`ENV` in their Dockerfiles). No host command, `.env.example` or host instruction sets it. Any other value is refused. Without it, the API and the app behave exactly as today, and a test proves it. With it, the API is stricter about the database (decision 5), reaches it by a fixed name ("Database addresses"), and exactly three rules are relaxed:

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

**5. Only the migration container gets the owner's database URL.** The API container gets the app role's URL only. In container mode the API never migrates. It refuses to start if it is given an owner URL, if its role is anything but the plain runtime role (a superuser or a member of one, the tables' owner or a member of it, or a role acting as another one), or if a migration is still to run. The migration step runs in container mode only, which prevents mistakes. **It is not a security boundary, and neither is the fixed hostname:** the step creates the role that `database.url` names, and a program running as you can run it on the host against a published Postgres (reproduced with `unshare -rm` and a changed `/etc/hosts`). So rule 1c denies tool calls that name it, and the npm package does not contain it. (`postgres.password` is the owner's password too; only Postgres itself also gets that.)

**6. First npm publish:** a short-lived token, limited as far as npm allows and revoked right after. Then trusted publishing. Decided in PR 6: both only stage, and you approve on npmjs.com (see "Release").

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
- Every mount uses `--mount`, never `-v`. A missing source is then an error; `-v` on Docker [creates a directory](https://docs.docker.com/engine/storage/bind-mounts/). `bind-create-src` is never used.
- Before each start, `up` creates the audit checkpoint log if it is missing (`chmod 600`), then checks every source: a regular file, not a link, yours, `chmod 600`. Anything else stops `up` before a container starts.
- Postgres and Redis keep v0.1.0's image versions (16 and 7, now pinned) and user mapping, so the files in their volumes keep their owners.
- Ports, origins and engine choice are saved in `settings.json` in the key directory. The npm CLI never reads a project's `.env`.

## Database addresses

`setup` writes `127.0.0.1:<POSTGRES_PORT>` into both URL files. That is right on the host and wrong in a container.

- In container mode the API and the migration step read the same files and, in memory only, replace the host and port with `consent-layer-postgres:5432`. User, password, database name and options stay as they are in the file. No file changes, and no password reaches an environment variable or a command line.
- This happens only if the file names this machine (`127.0.0.1`, `localhost` or `[::1]`). A socket or another server is refused: `up` runs its own Postgres.
- **Custom names from v0.1.0:** `up` does not read `.env`. It takes the owner, the app user and the database name from the two URL files, and passes only those names to Postgres and `pg_dump`. A custom `POSTGRES_PORT` was only the host's port. Inside the network it is always 5432.
- Before it starts anything, `up` checks that both URLs name the same database and two different users, and that their passwords match `postgres.password` and `postgres-app.password`. It never prints them. If not, it stops.
- Redis needs no change: its address holds no secret, and the password is its own file.
- Tests: a v0.1.0 install with custom user, app user, database and port upgrades and keeps its data; special characters in names and passwords; a socket and a remote URL are refused; the files are byte-identical afterwards.

## Passwords: a mismatch, and `--rotate`

**A mismatch stops `up`. It never resets a password on its own.** The password files can agree with each other and still not be what Postgres has, for example after a v0.1.0 `--rotate` without the `ALTER ROLE` it asked for.

- As soon as Postgres is healthy, and before the backup and the migration, `up` runs the migration container with `--check` (new in this PR). It logs in with both URLs over the network and changes nothing. A runtime role that does not exist yet is fine: the migration step creates it.
- If Postgres refuses a password, `up` puts the old containers back, as for a failed migration, and exits 1. It names the role and the two files, never a value: "The database role `consent_app` exists, but Postgres does not accept the password in `database.url`. No password was changed. If you have the old password, put it back in `postgres-app.password` and `database.url`. If not, set a new one: `~/.config/consent-layer/bin/consent-layer setup --rotate postgres-app.password`. If this database is not from this installation, stop here." The owner's message is the same, with its own files.

**`--rotate postgres.password` and `--rotate postgres-app.password`.** You need no `ALTER ROLE` and no old password. The command does it inside the Postgres container, over its local socket, which trusts the database owner (tested).

1. It takes the same lock as `up`, runs the same volume and file checks (but not whether the passwords agree, which a rotation repairs), and starts Postgres if it is stopped. If Postgres does not let it in over the socket (a changed `pg_hba.conf`), it stops and nothing has changed. With no database yet, it only replaces the files.
2. It shows the role and the database, and asks you to type `rotate`. Without a terminal, nothing changes.
3. It writes the new password to `<name>.next` in the key directory (`chmod 600`). From here the rotation only goes forward.
4. It stops the API, so only reads run. Held and delayed actions stay in Postgres.
5. It runs `ALTER ROLE` and ends that role's open sessions, which would otherwise keep working (tested). The SQL goes in on stdin with a SCRAM hash, never the plaintext. The hash can reach Postgres's log if the statement fails; the password cannot.
6. It puts the new password in the URL file, then renames `<name>.next` over the password file. Both replacements are atomic.
7. It carries on as `up`: recreate the containers whose files changed, check, migrate, start.

**If it stops halfway**, run `up` or the same `--rotate` again. While `<name>.next` exists, both say "Finishing the rotation of `<name>`" and start again at step 4 with the password in that file. Every step can be repeated.

- Stopped before step 3: nothing has changed.
- Stopped at steps 3 to 6: the API is still running on the old password or is stopped, never on a wrong one. `up` finishes the rotation before it compares the files with each other.
- Stopped in step 7: the rotation is done, and `up` starts what is missing.
- `up` sets a password only when `<name>.next` exists, and only a `--rotate` you confirmed writes that file. `up` checks it like every other key file, and `status` and `doctor` report it.

**`--rotate redis.password`.** Redis reads its password only when it starts and does not store it, so there is one file to replace and no `.next`. The command replaces the file, stops the API, recreates Redis on the same volume, then starts the API.

- Stopped before the containers change: Redis and the API both go on with the old password (tested). Stopped later: the API is stopped. In both cases `up` sees that the file is newer than the containers and finishes.
- Timers survive in `redisdata`. If they are lost, the API's sweep picks the actions up from Postgres.

Three conditions of the approval:

- `<name>.next` is `chmod 600` and a reserved name, so no tool server can be handed it (`RESERVED_FILE_NAMES` already covers a suffix; a test names all three).
- `ALTER ROLE` gets the hash, never the plaintext. A password that SASLprep would change is refused first, as in the migration step.
- Nothing secret is on a command line: no password, no hash and no URL in the arguments of the engine, `psql` or anything in the containers.

Two limits:

- In a checkout, `pnpm consent:setup --rotate` stays as it is: it replaces the files and tells you to run `ALTER ROLE`. Used by mistake on a stack that `up` runs, it makes `up` stop with the message above, and the installed `--rotate` repairs it.
- A backup made before a rotation restores without the old password: `pg_dump` holds no roles or passwords (tested).

Tests, on real containers:

- Each of the three on a running stack: the new password works and the old one is refused, from another container on the network. One held and one delayed action survive.
- Kill it after every step above, then finish once with `up` and once with `--rotate`: same end state, one password everywhere, no `.next` left.
- An existing role with another password: `up` exits 1 and names the role, the files and the command. The role's stored hash and all files are unchanged, and the old containers run again. The same for the owner, and for a v0.1.0 install rotated without `ALTER ROLE`, which `--rotate` then repairs.
- No password in logs, `inspect`, environments or command lines, also when `ALTER ROLE` fails.

## Volumes

- `up` reuses `consent-layer_pgdata` and `consent-layer_redisdata`. It refuses to start if any other running or paused container uses either one, by volume name or by its path on disk. It asks both Docker and Podman, and checks again just before Postgres starts. Two Postgres servers on one volume destroy it.
- A stopped engine has no running containers. If an engine is running but refuses to answer, `up` stops and says how to check.
- If the chosen engine has no `pgdata` volume but the other one does, `up` stops: the data is there. It also stops if the checkpoint log has entries but no `pgdata` volume exists (another compose project name, for example). It never starts an empty database next to real data.
- The reverse is a risk too: `up` publishes no Postgres port, so nothing would stop `pnpm infra:up` from starting a second server on the volume. `infra/check-secrets.sh` gets the same check. A v0.1.0 checkout does not have it, so the upgrade steps say not to go back to `infra:up`.
- **Redis:** `redisdata` is reused, but it only holds timers. Held and delayed actions live in Postgres, and the API's sweep, at start and every minute, picks up any whose time has come. Losing Redis delays an action by up to a minute; it loses none.
- Tests, against the real v0.1.0 compose stack: `up` refuses while it runs, and works after `infra:down`. One waiting and one delayed action survive the upgrade: the first is approved and runs, the second runs once, after its full window, and can still be cancelled before that. The same again with `redisdata` emptied.

## Commands in the npm package

- New: `up`, `down`, `status`, `delete-data` (type `delete data`), `audit` (verify), `hook install` and `hook uninstall`.
- Moved from the repo: setup (with `--rotate`), doctor, enroll, passkeys, approve, deny, cancel, kill-switch, revisions, gateways, phone check.
- Two corrections: there is no audit script today (only the API route), and the hook install is a manual paste.
- Not included: `compile`, because its Anthropic key must be an environment variable.
- `up`, `down` and the rest stop on Windows with "not supported yet". `init` and `uninstall` still work.

## How non-root containers read `chmod 600` files

- **Docker on Linux:** run as your uid and gid, so the owner matches.
- **Rootless Podman:** add `--userns=keep-id`. Tested here: readable with it, refused without it.
- **SELinux:** the files need a container label. Podman: `relabel=shared` in the mount. Docker [cannot relabel with `--mount`](https://docs.docker.com/engine/storage/bind-mounts/), so `up` runs `chcon` on each file first. Both labels tested on Fedora with Podman, not yet with Docker itself; refused without one. Only those files are relabelled, never the directory.
- **Docker Desktop on macOS:** run as your uid. Reports conflict on which owner the container sees ([1](https://github.com/docker/for-mac/issues/6243), [2](https://github.com/docker/for-mac/issues/6734)), so this is unproven and v0.2.0 says "untested".
- **Every engine:** `up` first mounts a dummy `chmod 600` file. If the owner or mode is wrong, it stops before mounting a real key. Rootless Docker and running as root are refused in v0.2.0.
- A running container keeps the old file after `--rotate` (tested), so `up` recreates containers whose files changed.

## Upgrades and failed migrations

1. Pull the new images while the old version runs. Then stop the old API and app, but keep their containers.
2. Save a backup in the key directory: a `pg_dump` and a copy of the audit checkpoint log, taken together while the API is stopped. `chmod 600`, last three kept. `up` checks that the dump can be read. No backup, no migration.
3. Run the migration. Drizzle applies all pending files in one transaction, and none of our 15 has a statement that cannot roll back. A failure halfway leaves the old schema. The step holds a Postgres advisory lock: a second one stops with "Another migration is running". Accepted: a step that dies after the transaction can leave the API's role without rights on a new table. `up` always runs the step again, to the end, before it starts the API.
4. **If it fails:** `up` restarts the old containers, shows the error and dump path, and exits 1.
5. **If it succeeds but the new API is unhealthy:** everything stays stopped, so only reads run. Run `up` again or restore the backup (documented steps, no command).
6. New check: an older API refuses a newer database.
7. **Restoring** always puts back the dump and its checkpoint log together. With the dump alone, audit verify would report truncation, because the newer log names checkpoints the database no longer has. The steps move the current log aside and never delete it. They need the `data.key` and `audit.key` of that time. Test: restore both, and verify is valid; restore only the dump, and it reports truncation.

From v0.1.0: stop the API and app, run `pnpm infra:down`, then `up`. It reuses your keys and the `consent-layer_pgdata` volume, so passkeys, rules and audit history stay. `up` does not read `.env`, so export a custom `CONSENT_WEB_ORIGINS`, `API_PORT` or `CONSENT_*_FILE` for that first run; it saves them.

## What an agent running as you can still do (for THREAT_MODEL.md)

- Read every key file, including `approver.key`, replace `approver.pub` with its own, and change the installed CLI. The hook and gateway block this only for calls that pass through them.
- Enter any container, open Postgres as superuser without a password, approve rows, and rewrite the audit log with its key.
- Stop or replace containers, put a fake API on port 3001, or delete the volumes. Membership of the `docker` group equals root.
- Rule 1c asks when a command names `consent-layer`, but `docker ps -q | xargs docker rm -f` passes (tested). Stopping the API fails closed.
- Containers do help against a compromised web app and against tool servers running as another user. The advice stays: run tool servers as another OS user, outside the `docker` group.

## Pull requests, in order

1. **Approver public key.** `core/secrets.ts`; API `env`, `http`, `app.module`, `setup`, `doctor`; gateway protected paths; test harness and demo. Tests: old key files work; an HMAC token gets the "update" error; a token fails for another request or key, or a second time; the API starts and takes an approval with `approver.key` absent; setup and doctor report a mismatch.
2. **Separate migration step.** API `db.ts`, `env.ts`, new `consent-migrate.ts`, which rule 1c knows by name. Adds `CONSENT_CONTAINER`, used here only for decision 5 and the database address. Tests: a broken last migration rolls everything back; a newer database is refused; in container mode the API never migrates and refuses an owner URL, an owner role, a superuser (also one that acts as the runtime role) and an older database; two steps at once; a password SASLprep would change; without the setting it starts, connects and migrates as today; the address tests under "Database addresses".
3. **Commands in the package,** in three PRs.
   - **3a. Rule 1c on an installed gateway** (blocks the v0.2.0 release). It did not know where a checkout is, so it missed `node -r ./x.cjs apps/api/dist/approve.js`, `node < …`, `cat … | node`, copies, links, patterns and our own code loaded from a runtime. Now it knows the CLIs by their place, `apps/api/dist/<name>.js` in any folder, and our other code by its `package.json` name. The package's file is `consent-layer.mjs`, not `cli.mjs`. The API also refuses a role that can become a superuser. Tests: the whole rule 1c test set on both gateways, the shared table through a real installed gateway, the packed tarball from `node_modules`, a global install and the npx cache, and other projects' commands unchanged.
   - **3b. The commands.** API command files export `main`; one helper prints the right command name; `packages/cli` gets the dispatcher, `audit` and `hook`. All but `init` and `uninstall` run from the fixed path only.
     - The check uses the file's real path. Tests: a copy, a symlink and a hard link of the packed file each refuse and print the fixed path.
     - It must also refuse every installed form from the PR 3a review, because rule 1c only asks about some of them and does not see others. One test each, with the packed file really run that way: `consent-layer.mjs` by path as npm, pnpm, yarn 1 and bun install it; `npm exec`; `pnpm dlx`; `yarn dlx`; `bunx`; pnpm's `.bin/consent-layer` (a script, not a link); `node_modules/.bin/c*`; the hashed copy in pnpm's store; `npx ./packages/cli`; `cd packages/cli && npx .`. A form whose tool is missing on the machine fails in CI, it is not skipped.
     - `hook install` shows the exact change to the settings file, needs a typed confirmation, saves a backup and keeps other hooks. `hook uninstall` removes only our entry.
     - The package must not contain the migration step: only the API image does. Test: no file in the packed tarball is named `consent-migrate`, and none contains its code (its messages and `create role`).
     - Tests: each command from the packed file, and rule 1c results for the new path.
   - **3c. Rule 1c reads `cwd` and split commands** (required for v0.2.0). Many shell tools take both, and both get past the rule today on every gateway.
     - A `cwd` parameter is one more directory that relative paths may be resolved from, as a `cd` is. It replaces none: `node -r ./x.cjs dist/approve.js` with `cwd: "apps/api"` is denied.
     - A command and its `args` are also judged as the one command they make: `command: "node"`, `args: ["-e", "import('…/packages/core/dist/index.js')"]` is denied. Each string is still judged on its own too, so no DENY is lost.
     - Tests: both reproductions and their variants (`working_directory`, `workdir`, `argv`) on both gateways, the limits (the joined text counts against the 2 MB and the 64 KB), and other projects' calls unchanged.
     - Then rule 1c is frozen again: only fail-open, crash and performance bugs get fixed, and new tricks go to the threat model.
4. **Images** ([docs/images.md](../../images.md)). `apps/api/Dockerfile`, `apps/web/Dockerfile`, `.dockerignore`, Next standalone output, `apps/web/lib/config.ts`, `hostAllowed()` and the listen address for container mode. Base images pinned by digest, amd64 and arm64, health checks. Tests: both start as a random uid on a read-only filesystem; the host, URL and listen-address rules in decision 2 with the setting, and today's behaviour of the API and the app without it; only the two Dockerfiles set it. Found while building: Next's build keys must not be in a public image (see docs/images.md), and `up` must give Podman `--read-only-tmpfs=false`.
5. **`up`, `down`, `status`, `delete-data`,** in three PRs:
   - **5a.** `up`, `down` and `status` on a machine with no data ([docs/up.md](../../up.md)). `up` refuses a volume that it did not make.
   - **5b.** Upgrade from v0.1.0: volumes, backup, migration, failure and restore. Also the volume check in `infra/check-secrets.sh`.
   - **5c.** `--rotate` for the three passwords, and `delete-data`.

   All three: `packages/cli/src/engine.ts` and `stack.ts`; threat model and upgrade docs. Tests: every published port in the generated commands and in `infra/docker-compose.yml` is bound to `127.0.0.1`, and Postgres and Redis publish none in `up`; the volume, mount, restore and password tests above. `consent-migrate.ts` gets `--check`, and the installed `setup --rotate` changes the password in Postgres too. Also adds the volume check to `infra/check-secrets.sh`. The CI test is below.

6. **Release.** `release.yml`, `packages/cli/release.ts`, `SECURITY.md`, `docs/releasing.md`, action SHAs in every workflow. See "Release".
7. **README and live guide.** Merge only after publishing, because merging deploys the guide. Also correct the places that say that nothing is published yet: `docs/up.md`, `docs/images.md`, `docs/installer.md` and `PLAN.md`.

PRs 1 to 6 get an independent review in a separate session before any push.

## Release

Built in PR 6. [docs/releasing.md](../../releasing.md) has the steps, what to do if one fails, and how to withdraw a release.

A `v*` tag starts `release.yml`: `check` → all of CI → **`release-images`** → `pack` → `up` with the packed file → **`release-npm`**. The two in bold wait for you, each in an environment of its own that takes only tags `v*`. One can only push to GHCR, the other can only stage on npm. Changed since the plan:

- **`pack` and `up` are jobs of their own,** between the two. They need dependencies, and no dependency may run next to a right to publish. What passes between jobs is compared with digests that go as job outputs.
- **npm gets the file with `npm stage publish`, not `npm publish`.** You make it public on npmjs.com with your second factor. So nothing on GitHub alone can publish, for rc.1 and also for v0.2.0.
- `check` also refuses if one of the environments is missing or open: GitHub makes a missing one by itself, without any rule.

What npm does (checked 2026-12-24), for the two questions of this plan:

1. **A token cannot be limited to a package that does not exist yet.** You [choose from the packages that you have](https://docs.npmjs.com/creating-and-viewing-access-tokens), or allow all. But it can be [limited to staging](https://docs.npmjs.com/about-access-tokens), and since [2 October 2026](https://blog.github.com/changelog/2026-10-02-npm-staged-publishing-now-supports-creating-new-packages/) such a token can also stage a package that is new. It cannot publish. So rc.1 uses a token that is stage only, for all packages, for one day.
2. **A first publish with `npm publish --tag next` also sets `latest`.** npm does not document it. The registry shows it: every package we found with one single version, a pre-release, has `latest` on it. With staging it does not happen: npm first makes [an empty public version `0.0.0-stage`](https://docs.npmjs.com/staged-publishing), which gets `latest`, and rc.1 gets only `next`.
3. **Trusted publishing can fail for this repository.** npm has an [open bug](https://github.com/npm/cli/issues/9969) with some GitHub repositories made after 15 July 2026, and ours is from November. It works for other repositories of that age. The workflow is the same with a token, so there is a way back for v0.2.0.
4. Publishing without staging [ends for tokens on 28 February 2027](https://blog.github.com/changelog/2026-12-14-npm-ending-bypass-2fa-direct-publishing-feb-28-2027-whats-next-ga/). Staging goes on, so this deadline does not matter for us.

## Tests for `up`

- **CI, no checkout:** Docker on amd64 and arm64, Podman on amd64. Install the tarball, then `up` twice, `init`, a held action, approval in a real pseudo-terminal, `uninstall`, `down`, `up` again with data intact.
- **Secret scan:** no secret value in `inspect`, logs, image history, or any container's environment or command line; no `approver.key` mount, no `-v` mount, and the owner's URL only in the migration container; `inspect` shows every published port on `127.0.0.1` and only our containers on the network.
- **Failure cases:** a mount source that is missing, a directory, a link or not yours (nothing is created), port taken, `up` interrupted or run twice at once, data volume present but keys missing (stop, never make new keys), broken migration on a v0.1.0 database.
- **`delete-data`** archives the checkpoint log too, or audit verify would report truncation forever.
- **By hand:** Fedora with SELinux (CI has none), under a separate stack name so a real installation is untouched.

## Only you can do

- All steps of a release: [docs/releasing.md](../../releasing.md).
- The backlog line you asked for is already in PLAN.md (commit 6464c8a).
