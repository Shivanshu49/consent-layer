# Consent Layer's API, and the migration step (docs/images.md). Build it from the repo root:
#   docker build -f apps/api/Dockerfile .
# Both bases are pinned by the digest of an index that has amd64 and arm64.

# Runs on the machine that builds, for either architecture: what it makes is plain JavaScript.
FROM --platform=$BUILDPLATFORM docker.io/library/node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
ENV DO_NOT_TRACK=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile --filter "@consent-layer/api..." \
 && pnpm --filter "@consent-layer/api..." build \
 && cd apps/api && node image.ts /image && chmod -R go-w,a+rX /image

# No shell, no package manager. Nothing runs here: the build needs no emulator for arm64.
FROM gcr.io/distroless/nodejs24-debian13:nonroot@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe
LABEL org.opencontainers.image.title="Consent Layer API" \
      org.opencontainers.image.description="Decides, holds and records what AI agents ask to do. Also has the database migration step." \
      org.opencontainers.image.source="https://github.com/Shivanshu49/consent-layer" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
# The base's user is not root, and Docker would give it /app, where it could then swap our files.
USER 0:0
WORKDIR /app
COPY --from=build /image ./
# Keys and passwords are mounted one by one in /etc/consent-layer (core keyDirectory). HOME is
# set because the process can run as any user id, also one without an entry in /etc/passwd.
ENV CONSENT_CONTAINER=1 NODE_ENV=production DO_NOT_TRACK=1 HOME=/home/nonroot XDG_CONFIG_HOME=/etc
USER 65532:65532
EXPOSE 3001
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:3001/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["dist/main.mjs"]
