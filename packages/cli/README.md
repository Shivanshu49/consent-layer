# consent-layer

The Consent Layer MCP gateway, its installer for Claude Desktop and Cursor, and the terminal commands.

## Requirements

- **Node.js 24 or newer.**
- **A running local Consent Layer API.** The installer reads active rules from your local API (`http://127.0.0.1:3001` by default) and configures your MCP clients to route tool calls through the local Consent Layer gateway.
- Set up and start the API server (with PostgreSQL, Redis, and your private keys in `~/.config/consent-layer`) from the Consent Layer repository before running `init`.

While the API is stopped, the gateway can still allow low-risk reads (when no limit or kill switch applies), and holds or blocks higher-risk actions until the API runs again.

## Quick start

1. Start the local Consent Layer API and run setup if you have not generated keys yet.
2. Back up your MCP client configs and install the gateway:

```sh
npx consent-layer init
```

The installer shows every file it plans to change, backs up your original config inside `~/.config/consent-layer/clients/`, and asks you to type `install` before writing anything.

3. Restart Claude Desktop or Cursor so the client loads the gateway.

## Restore your original configs

To remove the Consent Layer wrapper and restore your backed-up MCP client settings:

```sh
npx consent-layer uninstall
```

Type `uninstall` when prompted, then restart your MCP clients.

## The other commands

`approve`, `deny`, `cancel`, `kill-switch`, `revisions`, `gateways`, `audit`, `enroll`, `passkeys`, `setup`, `doctor`, `phone check`, `hook install` and `hook uninstall` run from one place only: `~/.config/consent-layer/bin/consent-layer`. Through `npx`, or from a copy or a link to the file or its folder, they stop and print that path. Nothing in this version puts the file there yet: use the commands of a checkout (`pnpm consent:approve`) until `consent-layer up` does. They do not work on Windows yet.

They read no `.env` file. Set the variables below in your terminal instead.

## Supported MCP client configs

The installer discovers existing configurations at:

- **Claude Desktop**
  - macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
  - Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- **Cursor**
  - Global: `~/.cursor/mcp.json`
  - Project: `<cwd>/.cursor/mcp.json`

## Environment variables

- `CONSENT_API_URL` or `API_PORT` — Local Consent Layer API address (`http://127.0.0.1:3001` by default; loopback IPv4 only).
- `CONSENT_WEB_ORIGINS` — Approvals app origin (`http://localhost:3000` by default).
- `CONSENT_SERVICE_SECRET_FILE` — Path to `service.key` if outside `~/.config/consent-layer/service.key`.
- `XDG_CONFIG_HOME` — Overrides the config base directory (`~/.config`).

## License

`AGPL-3.0-only`
