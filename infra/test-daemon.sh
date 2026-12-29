#!/bin/sh
# Checks and builds the Rust daemon. Then our TypeScript tests ask it what they ask our own code.
set -e
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root/daemon"
cargo fmt --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
cargo build --release --locked
export CONFORMANCE_BIN="${CARGO_TARGET_DIR:-$root/daemon/target}/release/consent-layer-daemon"
cd "$root"
pnpm --filter @consent-layer/core test:conformance
pnpm --filter @consent-layer/gateway test:conformance
pnpm --filter @consent-layer/gateway test:daemon
