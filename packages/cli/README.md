# consent-layer

Approve your AI agent's risky actions before they run. A local permission layer for MCP tools, with phone approval, delay and an audit log. [Guide](https://consent.shivanshudev.me/).

This package starts Consent Layer on your machine, connects Claude Desktop, Cursor and Claude Code to it, and has the terminal commands.

## Requirements

- **Node.js 24 or newer.**
- **Linux with Docker 28.3.3 or newer, or Podman 4.9 or newer** (as your own user), for `up`. On macOS `up` is not tested. On Windows only `init` and `uninstall` work.

While the API is stopped, the gateway can still allow reads (when no limit or kill switch applies). It refuses all other actions.

## Quick start

1. Start Consent Layer. Run this from your home directory: in a project, `npx` can take another package with this name.

> **Version 0.2.0 is not on npm yet.** Do not run this command until it is. To try Consent Layer now, [run it from a checkout](https://github.com/Shivanshu49/consent-layer/blob/main/CONTRIBUTING.md#run-it-from-a-checkout).

```sh
cd ~
npx consent-layer up
```

This makes your keys in `~/.config/consent-layer`, starts Postgres, Redis, the API and the approvals app in containers, and puts the command there too. Use that one from now on.

2. Make your passkey, then connect your MCP clients:

```sh
~/.config/consent-layer/bin/consent-layer enroll
~/.config/consent-layer/bin/consent-layer init
```

For Claude Code 2.1.295 or later, use `~/.config/consent-layer/bin/consent-layer hook install`. Consent Layer checks only what goes through its gateway or this hook. The terminal and the editor inside Cursor do not.

The installer shows every file it plans to change, backs up your original config inside `~/.config/consent-layer/clients/`, and asks you to type `install` before writing anything.

3. Restart Claude Desktop or Cursor so the client loads the gateway. Open `http://localhost:3000` and sign in with your passkey.

4. After the first tool call, look at the rules, then confirm each gateway that says "not confirmed". Until you do, that client can make only 20 calls a minute.

```sh
~/.config/consent-layer/bin/consent-layer revisions
~/.config/consent-layer/bin/consent-layer gateways
~/.config/consent-layer/bin/consent-layer gateways <id> confirm
```

## See and stop it

```sh
~/.config/consent-layer/bin/consent-layer status
~/.config/consent-layer/bin/consent-layer down
```

`down` keeps your data, keys and held actions. It cancels nothing: a delayed action whose time is over runs after the next `up`. After a restart of the computer, Docker starts Consent Layer again; with Podman, run `up`.

## Updates and backups

Before a new version changes the database, and before it takes over the data of v0.1.0, `up` makes a backup, restores it into a throwaway database and compares every table. Without a checked backup it changes nothing. The last three stay in `~/.config/consent-layer/backups`. They hold private data, so only you can open them. `status` shows their size.

If you used v0.1.0, stop it first (`pnpm infra:down` in its checkout, and its API and app). `up` then names the two volumes and asks you to type their names.

> **Version 0.2.0 is not on npm yet.** There is no update to install until it is.

An update with `npx consent-layer@latest up` does not change the gateway of a client that you connected before. [Update the clients](https://github.com/Shivanshu49/consent-layer/blob/main/docs/up.md#update) too.

## Restore your original configs

To remove the Consent Layer wrapper and restore your backed-up MCP client settings:

> **Version 0.2.0 is not on npm yet.** Do not run this command until it is.

```sh
npx consent-layer uninstall
```

Type `uninstall` when prompted, then restart your MCP clients. For Claude Code, run `~/.config/consent-layer/bin/consent-layer hook uninstall`. The containers run until you run `down` or `delete-data`.

## The other commands

`down`, `status`, `delete-data`, `approve`, `deny`, `cancel`, `kill-switch`, `revisions`, `gateways`, `tools`, `audit`, `enroll`, `passkeys`, `setup`, `doctor`, `phone check`, `hook install` and `hook uninstall` run from one place only: `~/.config/consent-layer/bin/consent-layer`, where `up` puts it. Through `npx`, or from a copy or a link to the file or its folder, they stop and print that path. They do not work on Windows yet.

They read no `.env` file. They use what `up` saved in `settings.json` in that directory, or the variables below if you set them.

## Supported MCP client configs

The installer discovers existing configurations at:

- **Claude Desktop**
  - macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
  - Windows: `%APPDATA%\Claude\claude_desktop_config.json`
  - Linux (beta): `~/.config/Claude/claude_desktop_config.json`
- **Cursor**
  - Global: `~/.cursor/mcp.json`
  - Project: `<cwd>/.cursor/mcp.json`

## Environment variables

Set them for one `up`, and it saves them.

- `CONSENT_API_URL` or `API_PORT` — Local Consent Layer API address (`http://127.0.0.1:3001` by default; loopback IPv4 only).
- `CONSENT_WEB_ORIGINS` — Approvals app origin (`http://localhost:3000` by default).
- `CONSENT_SERVICE_SECRET_FILE` — Path to `service.key` if outside `~/.config/consent-layer/service.key`.
- `XDG_CONFIG_HOME` — Overrides the config base directory (`~/.config`).

## License

`AGPL-3.0-only`
