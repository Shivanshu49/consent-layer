#!/bin/sh
# The daemon's vault with a real GNOME Keyring: a home, a session bus and a keyring of its own,
# never yours. Needs dbus-run-session and gnome-keyring-daemon. $1 is the test program, if you
# built it already.
set -eu
test=${1:-}
if [ -z "$test" ]; then
  cd "$(dirname "$0")/../daemon"
  test=$(cargo test --locked --test vault --no-run 2>&1 | sed -n 's/^ *Executable .*(\(.*\))$/\1/p')
  test=$(realpath "$test")
fi
home=$(mktemp -d)
trap 'rm -rf "$home"' EXIT
mkdir -m 700 "$home/run"
export HOME="$home" XDG_RUNTIME_DIR="$home/run" CONSENT_TEST_KEYCHAIN=1
unset XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME DBUS_SESSION_BUS_ADDRESS
dbus-run-session -- sh -c '
  printf test | gnome-keyring-daemon --unlock --components=secrets >/dev/null
  "$1" --include-ignored --test-threads=1' sh "$test"
