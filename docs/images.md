# Container images

Consent Layer has two images: one for the API (it also holds the migration step) and one for the approvals app. [`consent-layer up`](./up.md) starts them. They are not published yet: v0.2.0 is the first [release](./releasing.md) with images. Today you can build and test them.

## Build and test

```bash
docker build -f apps/api/Dockerfile .      # from the root of the repo
docker build -f apps/web/Dockerfile .
pnpm test:images                           # builds both for amd64 and arm64, then tests them
```

With Podman, add `--format docker`. Without it, the image has no health check.

`pnpm test:images` runs the whole browser suite against the images: sign-in, pairing, approvals, the content security policy, the service worker and push messages. It also checks what is inside them. It needs the same setup as the [end-to-end tests](../CONTRIBUTING.md#end-to-end-tests), and uses its own containers, network, ports and keys.

| Not compressed | API    | Approvals app |
| -------------- | ------ | ------------- |
| amd64          | 166 MB | 177 MB        |
| arm64          | 173 MB | 184 MB        |
| Of that, ours  | 10 MB  | 20 MB         |

The rest is the base, mostly Node.js itself.

## What is inside

Both use a [distroless](https://github.com/GoogleContainerTools/distroless) Node.js 24 base. It has no shell and no package manager.

- **API:** three bundled programs (`main.mjs`, `consent-migrate.mjs`, `protected-checks.mjs`), the database migrations and the licences.
- **Approvals app:** Next's standalone server with the eight packages it loads, the built pages, the icons, the service worker and the licences. The migration step is not in it.

There is no source code, source map, test, `.env` file, git history, development package or compiled add-on. Our files are the same for amd64 and arm64. Only the base differs.

**No secret is in an image.** [`.dockerignore`](../.dockerignore) lists what a build may read: no `.env` file, and no file named like a key. If you save a key in the repo folder under another name, it can reach the build stage on your machine, but not the image: an image holds only the built code and the files that a list names. There are no build arguments. The test puts fake secrets into the build folder and the build's environment, then looks for them in every layer, label and variable.

**Next's own build keys are removed.** `next build` puts a random "preview" key into its output. A request that carries this key skips the app's proxy (no Host check, no content security policy), and one such request can use up the server's memory. In a public image everyone can read that key, so [`apps/web/image.ts`](../apps/web/image.ts) replaces it with `false`, which no request can match.

## How they must run

- Any user id works. Nothing in the image is writable, so run it with `--read-only`, `--cap-drop=ALL` and `--security-opt=no-new-privileges`. With Podman add `--read-only-tmpfs=false`: without it, Podman makes `/tmp` writable.
- Mount each key and password file by itself, in `/etc/consent-layer`, under the name it has in your key directory. Never mount `approver.key` in any container. Only the migration step gets `migration-database.url`.
- Publish the ports on `127.0.0.1` only (API 3001, app 3000). Inside its container each program listens on every address.
- The names on the containers' network are fixed: `consent-layer-api`, `consent-layer-postgres`.
- The health checks need no secret and print nothing. The API's asks `/health`, which answers only `ok` or `unavailable` and checks Postgres. The app's fails if the app is not configured.

`CONSENT_CONTAINER=1` turns on the four rules that differ from a checkout: the listen address, the app's address for the API, the host name the API accepts, and [no migration by the API](./api.md#two-database-roles). Only the two Dockerfiles set it.

**Messages name the command on your machine,** `~/.config/consent-layer/bin/consent-layer`, never a path inside the container. If your key directory is somewhere else, `CONSENT_HOST_COMMAND` gives the containers the right path. A value that is not such a path is ignored.

## How they are published

[A release](./releasing.md) builds both images for both architectures on GitHub's machines, one architecture on each. It exports them before any other code runs there, runs the browser tests with them, and later pushes exactly these files. Then `up` runs with the pushed images, before npm gets the package. The npm package names each image by its digest, so `up` never uses another one.

## Update a base image

Both `FROM` lines are pinned by the digest of an index that has amd64 and arm64. To update one, get the new digest, put it in both Dockerfiles, and run `pnpm test:images`:

```bash
skopeo inspect --raw docker://gcr.io/distroless/nodejs24-debian13:nonroot | sha256sum
skopeo inspect --raw docker://docker.io/library/node:24-bookworm-slim | sha256sum
```
