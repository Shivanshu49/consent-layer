# consent-layer-daemon

Consent Layer's MCP gateway as one small Rust program, with a vault for the tokens of your tool servers. The TypeScript gateway in `packages/gateway` stays the default.

- [How to use it, and what is different](../docs/daemon.md)
- Each file in `src/` starts with the TypeScript file that it follows. If you change a rule there, change it here too.
- `pnpm test:daemon` compares the two. `cargo test` alone needs no Node.js.

Licence: AGPL-3.0-only.
