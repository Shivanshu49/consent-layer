#!/bin/sh
# `pnpm infra:up` runs this before docker compose, with the same compose arguments. Compose
# bind-mounts the password files; when one is missing, docker creates a directory (owned by root)
# in its place instead of failing. So compose itself says which files it would mount (after its own
# interpolation of .env and the environment), and each must be a regular file.
set -eu
json="$(docker compose "$@" config --format json)" || {
  echo "infra:up: docker compose config failed (above): nothing was started" >&2
  exit 1
}
# "<name><TAB><host path>" for every file mounted under /run/secrets/.
mounts="$(printf '%s' "$json" | node -e '
  let text = "";
  process.stdin.on("data", (d) => (text += d)).on("end", () => {
    for (const service of Object.values(JSON.parse(text).services ?? {}))
      for (const v of service.volumes ?? [])
        if (v.type === "bind" && v.target.startsWith("/run/secrets/"))
          console.log(`${v.target.slice("/run/secrets/".length)}\t${v.source}`);
  });
')"
if [ -z "$mounts" ]; then
  echo "infra:up: compose mounts no files under /run/secrets/: check infra/docker-compose.yml" >&2
  exit 1
fi

# Where pnpm consent:setup writes each file (core keyDirectory, credentialFile): XDG_CONFIG_HOME
# only if it is an absolute path.
case "${XDG_CONFIG_HOME:-}" in
  /*) keydir="$XDG_CONFIG_HOME/consent-layer" ;;
  *) keydir="$HOME/.config/consent-layer" ;;
esac
# The variable that moves one. Its value is never printed: it may be a key pasted there by mistake.
moved_by() {
  case "$1" in
    postgres.password) echo CONSENT_POSTGRES_PASSWORD_FILE ;;
    postgres-app.password) echo CONSENT_POSTGRES_APP_PASSWORD_FILE ;;
    redis.password) echo CONSENT_REDIS_PASSWORD_FILE ;;
  esac
}

status=0
tab="$(printf '\t')"
while IFS="$tab" read -r name file; do
  if [ -d "$file" ]; then
    what="is a directory, not a file"
  elif [ ! -f "$file" ]; then
    what="is missing"
  else
    continue
  fi
  status=1
  want="$keydir/$name"
  shown="$want"
  variable="$(moved_by "$name")"
  if [ -n "$variable" ] && [ -n "$(printenv "$variable")" ]; then
    want="$(printenv "$variable")"
    shown="the file that $variable names"
  fi
  echo "infra:up: checked $file (what compose mounts as /run/secrets/$name): it $what." >&2
  if [ "$want" = "$file" ]; then
    echo "  run pnpm consent:setup first: it writes $file" >&2
  else
    echo "  pnpm consent:setup writes $shown instead: run it, and make the two agree (CONSENT_CONFIG_DIR in the environment or .env; docs/api.md)" >&2
  fi
done <<EOF
$mounts
EOF
exit "$status"
