#!/bin/sh
# Lint, types, screens and bundles of the mobile app. It has packages of its own, so it is not part
# of `pnpm test`. Its code for the protocol is in apps/web/lib/mobile and is tested there.
set -eu
cd "$(dirname "$0")/.."
export EXPO_NO_TELEMETRY=1 DO_NOT_TRACK=1
pnpm --filter "@consent-layer/core" build
cd apps/mobile
pnpm install --frozen-lockfile
../../node_modules/.bin/eslint .
pnpm typecheck
pnpm test
pnpm bundle
