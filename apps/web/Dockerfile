# Consent Layer's approvals app (docs/images.md). Build it from the repo root:
#   docker build -f apps/web/Dockerfile .
# Both bases are pinned by the digest of an index that has amd64 and arm64.

# Runs on the machine that builds, for either architecture: what it makes is plain JavaScript.
FROM --platform=$BUILDPLATFORM docker.io/library/node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
ENV DO_NOT_TRACK=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CONSENT_CONTAINER=1
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile --filter "@consent-layer/web..." \
 && pnpm --filter "@consent-layer/web..." build \
 && cd apps/web && node image.ts /image && chmod -R go-w,a+rX /image

# No shell, no package manager. Nothing runs here: the build needs no emulator for arm64.
FROM gcr.io/distroless/nodejs24-debian13:nonroot@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe
LABEL org.opencontainers.image.title="Consent Layer approvals app" \
      org.opencontainers.image.description="The page where you see what AI agents ask to do, and approve it on your paired phone." \
      org.opencontainers.image.source="https://github.com/Shivanshu49/consent-layer" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
# The base's user is not root, and Docker would give it /app, where it could then swap our files.
USER 0:0
WORKDIR /app
COPY --from=build /image ./
# The forwarder key is mounted in /etc/consent-layer (core keyDirectory). HOSTNAME is the address
# Next listens on: all of the container's, of which only the published port can be reached.
ENV CONSENT_CONTAINER=1 NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1 HOSTNAME=0.0.0.0 PORT=3000 HOME=/home/nonroot XDG_CONFIG_HOME=/etc
USER 65532:65532
EXPOSE 3000
# 503 means that the app is not configured. Any other answer, also "unknown host", means it works.
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:3000/').then((r) => process.exit(r.status < 500 ? 0 : 1), () => process.exit(1))"]
CMD ["apps/web/server.js"]
