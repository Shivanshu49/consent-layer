#!/bin/sh
# `pnpm infra:up` runs this before docker compose. Compose bind-mounts these files; when one is
# missing, docker creates a directory (owned by root) in its place instead of failing. Same
# directory as docker-compose.yml: CONSENT_CONFIG_DIR from the environment, else from .env, else
# ~/.config/consent-layer.
set -eu
dir="${CONSENT_CONFIG_DIR:-}"
if [ -z "$dir" ] && [ -f .env ]; then
  dir="$(sed -n 's/^[[:space:]]*CONSENT_CONFIG_DIR=//p' .env | tail -n 1 | sed "s/^[\"']\(.*\)[\"']\$/\1/")"
fi
dir="${dir:-$HOME/.config/consent-layer}"
status=0
for name in postgres.password postgres-app.password redis.password; do
  file="$dir/$name"
  if [ -d "$file" ]; then
    echo "infra:up: $file is a directory, not a file: run pnpm consent:setup first" >&2
    status=1
  elif [ ! -f "$file" ]; then
    echo "infra:up: $file is missing: run pnpm consent:setup first" >&2
    status=1
  fi
done
exit "$status"
