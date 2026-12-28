# Contributing

Read [README.md](./README.md), [PLAN.md](./PLAN.md) and [AGENTS.md](./AGENTS.md) (rules and agreed decisions) first.

## Setup

Node 24 and pnpm 9 (`corepack enable`), Python 3.12 with uv for the Python packages.

```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

Set `DO_NOT_TRACK=1` and `NEXT_TELEMETRY_DISABLED=1` when running tools locally.

## Run it from a checkout

Use Node 24, pnpm 9 and Docker Compose. These steps use the default ports and origin. For custom values, see [the installer configuration](./docs/installer.md#before-you-start). Do not run them while [`consent-layer up`](./docs/up.md) runs: both use the same volumes.

1. Run `pnpm install --frozen-lockfile` and `pnpm build`.
2. If `.env` does not exist, run `cp .env.example .env`. Keep secrets out of this file.
3. Run `pnpm consent:setup`. It creates private files in `~/.config/consent-layer`. Resolve any warnings from `pnpm consent:doctor`.
4. Run `pnpm infra:up` to start PostgreSQL and Redis.
5. Start [the API](./docs/api.md#run-it) with `node --env-file=.env apps/api/dist/main.js`. It applies the database migrations.
6. In a second terminal, run `pnpm --filter @consent-layer/web start`. Open `http://localhost:3000`. Passkeys need this hostname, not `127.0.0.1`.
7. In a third terminal, run `pnpm consent:enroll`. Open the link in a browser that your agent cannot control. Confirm your passkey in the terminal. On Linux, the browser needs a passkey manager or a security key.
8. Close Claude Desktop and Cursor. Run `pnpm consent:init`. Review the [proposed changes](./docs/installer.md#install-from-the-checkout) before you type `install`.
9. Restart each client. To restore its original configuration, close the client and run `pnpm consent:uninstall`.

In a checkout, most commands of the npm package are `pnpm` scripts: `consent-layer approve <id>` is `pnpm consent:approve <id>`. For `up` and `down`, use `pnpm infra:up` and `pnpm infra:down`, which start and stop only PostgreSQL and Redis. Install the [Claude Code hook](./docs/claude-code.md#by-hand-from-a-checkout) by hand. [`pnpm consent:compile`](./docs/policies.md#draft-a-policy-from-a-sentence) exists only there.

If `pnpm install` cannot link `consent-gateway`, run `pnpm build` and install again: the first install looks for a file that the build makes.

## Integration tests

`pnpm test` needs no services. `pnpm test:integration` runs the API's Postgres and Redis tests (`apps/api/src/*.int.test.ts`, including the lifecycle races). [Testcontainers](https://node.testcontainers.org/) starts throwaway `postgres:16-alpine` and `redis:7-alpine` containers, so it needs a container runtime.

One of them also starts the [trust model](./docs/trust-model.md) with uv. `pnpm test:python` checks the Python code of `apps/trust-ml`, `packages/sdk-python` and `packages/adapters`: Ruff, mypy and Pytest. It needs no container. The frameworks of the adapters need about 1.2 GB of disk space.

**Docker** (and CI, which uses GitHub's Docker): nothing to configure.

```bash
pnpm test:integration
```

**Podman** (rootless): start the Docker-compatible socket once, point Testcontainers at it, and turn off Ryuk, its cleanup container, which fails under rootless podman (`Log stream ended and message "/.*Started.*/" was not received`):

```bash
systemctl --user enable --now podman.socket
export DOCKER_HOST=unix://$XDG_RUNTIME_DIR/podman/podman.sock   # e.g. /run/user/1000/podman/podman.sock
export TESTCONTAINERS_RYUK_DISABLED=true
pnpm test:integration
```

Without Ryuk, containers of a run that is killed midway are not removed: `podman ps` and `podman rm -f` them. Image names are fully qualified (`docker.io/library/...`), as podman requires without a terminal.

Turbo passes only `DOCKER_HOST` and `TESTCONTAINERS_*` through to the integration task.

## End-to-end tests

`pnpm test:e2e` builds the API and the approvals app, then starts throwaway Postgres and Redis containers (as above, so the same Docker or Podman setup), a key directory of their own, the API and `next start`, all on loopback, and runs the Playwright specs in `apps/web/e2e/` in Chromium. Download Playwright's Chromium once first:

```bash
pnpm --filter @consent-layer/web exec playwright install chromium
pnpm test:e2e
```

A failed test leaves a trace in `apps/web/test-results/` (`pnpm --filter @consent-layer/web exec playwright show-trace <file>`). Turbo also passes `PLAYWRIGHT_BROWSERS_PATH`, `CI` and `SCREENSHOT_DIR` through to this task.

To review a UI change, take screenshots of every state of every screen (light and dark, 390 and 1280 px wide, with and without reduced motion) into a folder outside the repo:

```bash
SCREENSHOT_DIR=/tmp/consent-shots pnpm test:e2e -- screenshots
```

## Container images

`pnpm test:images` builds both [images](./docs/images.md) for amd64 and arm64, and runs the end-to-end tests against the ones for your machine. The setup is the same as above. The images stay on your machine as `localhost/consent-layer-test/...`; remove them with `podman rmi` or `docker rmi`.

## Tests for up

`pnpm test:up` builds both images for your machine, packs the npm package with them, and runs [`consent-layer up`](./docs/up.md), `down` and `status` from the packed file on a real engine: Docker, or Podman with `ENGINE=podman` and `DOCKER_HOST` set to Podman's socket (as above). It takes about five minutes.

It uses a throwaway home directory, free ports, and containers and volumes named `consent-layer-test-<random>`. A test package cannot have the real name, and the tests stop before they do anything if it has. At the end they check that your other containers and volumes are the same as before. If you stop them halfway, remove what is left with that name.

The tests of [the upgrade from v0.1.0](./docs/up.md#upgrade-from-v010) need the real v0.1.0, built in a folder of its own, and its Chromium. After `pnpm test:up`:

```bash
git worktree add ../v0.1.0 v0.1.0
(cd ../v0.1.0 && pnpm install --frozen-lockfile && pnpm build)
(cd ../v0.1.0 && pnpm --filter @consent-layer/web exec playwright install chromium)
cd packages/cli/test/up/dist
V010=$(realpath ../../../../../../v0.1.0) node --test --test-force-exit upgrade.mjs upgrade-fails.mjs
V010=$(realpath ../../../../../../v0.1.0) node --test --test-force-exit upgrade-kill*.mjs
```

The tests of [new passwords](./docs/up.md#change-a-password) and [`delete-data`](./docs/up.md#delete-your-data) kill the command after every single thing that it changes, then finish it in both ways. `rotate-old.mjs` needs `V010` too.

```bash
node --test --test-force-exit rotate.mjs delete-data*.mjs
node --test --test-force-exit rotate-kill*.mjs
V010=$(realpath ../../../../../../v0.1.0) node --test --test-force-exit rotate-old.mjs
```

The upgrade tests take about 15 minutes. `upgrade-full.mjs` needs `TMPDIR` on a disk of about 200 MB, because it fills it. CI mounts one.

## Test the release

`packages/cli/release.ts` has our own steps of [a release](./docs/releasing.md). Its unit tests run with `pnpm test`. The dry run does all steps in their order, with an image registry on port 5000 and a fake npm. It needs [skopeo](https://github.com/containers/skopeo) and both images for both architectures, so build them first (`pnpm test:images`).

```bash
images=$(mktemp -d)
(cd apps/web && node e2e/export-images.ts "$images" amd64 && node e2e/export-images.ts "$images" arm64)
podman run --detach --rm --name consent-release-registry --publish 127.0.0.1:5000:5000 docker.io/library/registry:3
cd packages/cli
IMAGES=$images node --test --test-force-exit test/release.ts
podman stop consent-release-registry
```

The registry must be a new one each time.

The dry run leaves the packed file and its test in `test/up/dist`. **It has the real name, so the test starts only on GitHub's machines** (`GITHUB_ACTIONS`), and only if nothing of Consent Layer is there. CI does that. Never run it on your own computer: at the end it removes the containers and volumes with that name.

## Texts with a command in them

If you add a command to a text in the approvals app, use `command("...")` from `apps/web/lib/command.ts`, never `pnpm consent:...`. In the API use core's `consentCommand("...")`.

## Database migrations

The schema lives in `apps/api/src/db.ts` (Drizzle). After changing it:

```bash
pnpm --filter @consent-layer/api db:generate
```

and commit the new file in `apps/api/drizzle/`. The API applies pending migrations at startup. In our container images a separate step does it (`apps/api/src/consent-migrate.ts`). A checkout that is older than its database refuses to start: use the newer checkout, or a database of its own.

## Commits

Conventional Commits (`feat(gateway): ...`, `fix(ci): ...`). One milestone or fix per commit; update `CHANGELOG.md` and tick `PLAN.md` when a milestone finishes. Never commit secrets: only `.env.example`.
