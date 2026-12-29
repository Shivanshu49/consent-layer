#!/bin/sh
# Checks and builds the Rust daemon (daemon/). Then our TypeScript tests ask it what they ask our
# own code, and the demo runs with it in place of our gateway. Needs Rust, and Docker or Podman.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root/daemon"
cargo fmt --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
cargo build --release --locked
export DAEMON_BIN="${CARGO_TARGET_DIR:-$root/daemon/target}/release/consent-layer-daemon"
cd "$root"
pnpm build
pnpm --filter @consent-layer/core test:conformance
pnpm --filter @consent-layer/gateway test:conformance
pnpm --filter @consent-layer/gateway test:daemon
pnpm --filter @consent-layer/injection-demo test:daemon
