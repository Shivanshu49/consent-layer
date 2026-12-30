# Connect Claude Desktop or Cursor

The installer routes existing MCP servers through the local Consent Layer gateway.
Each client starts its own gateway when it connects. The installer never starts a server from the settings during review.

## Before you start

1. Start Consent Layer: [`consent-layer up`](./up.md), or [the steps for a checkout](../CONTRIBUTING.md#run-it-from-a-checkout).
2. Review your server commands, arguments, URLs and environment variables. Use only projects and servers you trust.
3. Close Claude Desktop and Cursor. Open a terminal that an agent cannot control.

By default, the installer reads the gateway key from `~/.config/consent-layer/service.key`.
It calls `GET /policies/effective` at `http://127.0.0.1:3001`.
The command prints `http://localhost:3000` for the approvals app. It does not start the app.

For custom settings, export the same variables you used for the services.
The installer reads the shell environment. It ignores the project's `.env` file.
It passes on paths only, never values: each `CONSENT_*_FILE` must name an existing file, or the installer stops. Only `CONSENT_AUDIT_ANCHOR_FILE` may name a log that does not exist yet.
If you moved a file after you installed, run `uninstall`, then `init` again.

| Variable                      | Use                                                                                       |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| `CONSENT_API_URL`             | Use `http://127.0.0.1:<port>`. Otherwise the installer uses `API_PORT` or port 3001.      |
| `CONSENT_WEB_ORIGINS`         | The first origin is the approvals link. Include your private phone origin if you use one. |
| `XDG_CONFIG_HOME`             | Set an absolute directory. The key directory is its `consent-layer` subdirectory.         |
| `CONSENT_SERVICE_SECRET_FILE` | Set an absolute path to your gateway key file.                                            |
| Any other `CONSENT_*_FILE`    | The gateway gets the path, so tools cannot touch the file where you moved it.             |

## Install from the checkout

Run this command from the Consent Layer repository.

```sh
pnpm consent:init
```

The installer checks the [Claude Desktop settings](https://py.sdk.modelcontextprotocol.io/get-started/real-host/) and [Cursor settings](https://cursor.com/guides/coding-agent-mcp).
It skips missing files and files without MCP servers.

| Client                         | File                                                              |
| ------------------------------ | ----------------------------------------------------------------- |
| Claude Desktop on macOS        | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Claude Desktop on Windows      | `%APPDATA%\Claude\claude_desktop_config.json`                     |
| Claude Desktop on Linux (beta) | `~/.config/Claude/claude_desktop_config.json`                     |
| Cursor for your account        | `~/.cursor/mcp.json`                                              |
| Cursor for the current project | `./.cursor/mcp.json`                                              |

For a different Cursor project, open its root directory in the terminal.
Use the absolute path to the built command in your checkout.

```sh
node "/absolute/path/to/Consent Layer/packages/cli/dist/consent-layer.mjs" init
```

1. Check each file path, backup location and server name. The diff hides original arguments, URLs and environment values.
2. Type `install` to apply all the listed changes. Any other answer cancels the operation.
3. Restart the listed clients. Open the printed approvals link.
4. Review the new gateway and its [policy revision](./policies.md#where-the-rules-live). Use your paired phone when required.

The installer keeps other JSON settings. It replaces each `mcpServers` map with one gateway entry.
Account settings use `consent-layer`. Project settings use `consent-layer-project`.
The command uses absolute paths on your machine. Keep the changed project file out of Git.

Each gateway starts with a copy of the current effective policies and limits.
This includes stricter pending rules. Review the copy before you confirm a revision.
Each gateway has its own `consent.config.json` beside the backup. Edit that file to change its local rules.
The gateway uses the home directory for account servers and the project directory for project servers.
Your client sees tool names such as `github__create_issue`.

## Supported settings

Use a JSON object with a `mcpServers` map. Server names start with a lowercase letter.
Use up to 32 lowercase letters, digits and hyphens. The two gateway names are reserved.

- A local server takes `command`, optional string `args` in an array and optional string values in `env`.
- A Streamable HTTP server takes `url` and optional string values in `headers`. You can add `timeout_sec` to the gateway's configuration later. The gateway cannot do an OAuth sign-in.
- The installer rejects unsupported fields, variable substitutions such as `${workspaceFolder}` and detected credentials in arguments or URLs.
- Each nonempty environment value and header value goes into a private file in `~/.config/consent-layer/tools`. Leading or trailing spaces in those values are unsupported. For a header such as `Authorization: Bearer …`, the word `Bearer` stays in the configuration.

The installer checks all files before it requests confirmation.
If any server needs other settings, use the [manual gateway guide](./claude-desktop.md).
[Claude Code](./claude-code.md) uses a separate hook.

## Restore the original files

Close the clients. Use the same project directory and key directory as before.
From the Consent Layer checkout, run the following command.

```sh
pnpm consent:uninstall
```

From another project, run the same absolute command as before with `uninstall` instead of `init`.

1. Check the restore preview. It includes account settings and the current project.
2. Type `uninstall`. This works while the API is offline.
3. Restart the listed clients. Their original servers now run directly.

The command restores the original bytes, including line endings, and the original permission bits on Unix.
It also restores any inline credentials from the original files.
The command leaves private archives and credential files in the key directory.
It does not change API revisions, cancel held actions or revoke gateway IDs. Review those separately.

## The commands in the npm package

The package also has the terminal commands of the checkout. They have the same names: `pnpm consent:approve` is `consent-layer approve`.

| Command                                                                      | Runs from          | Key files it reads                                                                          |
| ---------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------- |
| `init`                                                                       | `npx`, or anywhere | `service.key`                                                                               |
| `uninstall`                                                                  | `npx`, or anywhere | none                                                                                        |
| `approve`, `deny`, `cancel`, `kill-switch`, `revisions`, `gateways`, `tools` | the installed path | `approver.key`                                                                              |
| `audit` (checks the audit log: exit 0 if it is intact), `enroll`, `passkeys` | the installed path | `approver.key`                                                                              |
| [`export`, `erase`](./privacy.md#export)                                     | the installed path | `approver.key`                                                                              |
| [`up`](./up.md)                                                              | `npx`, or anywhere | makes the missing ones, checks all of them, and gives each container its own                |
| `down`, `status`                                                             | the installed path | none                                                                                        |
| `setup --rotate` with a password of Postgres or Redis                        | the installed path | [as `up`](./up.md#change-a-password)                                                        |
| [`delete-data`](./up.md#delete-your-data)                                    | the installed path | none                                                                                        |
| `setup`                                                                      | the installed path | creates and checks all of them                                                              |
| `doctor`                                                                     | the installed path | `approver.key` and `approver.pub`; of the others only the owner, the mode and the size      |
| `phone check`                                                                | the installed path | none                                                                                        |
| `hook install`                                                               | the installed path | `service.key`, which the [hook](./claude-code.md#2-install-the-hook) reads on each call too |
| `hook uninstall`                                                             | the installed path | none                                                                                        |
| `guard`, which the [SDKs](./sdks.md) start                                   | the installed path | `service.key`                                                                               |

The installed path is `~/.config/consent-layer/bin/consent-layer` (`bin/consent-layer` in your key directory). Tool calls that name it are [denied](./policies.md#protected-commands). A tool call that names `npx consent-layer` is only asked about, and some other ways to run the package are not recognised at all. So from anywhere else these commands stop, change nothing and print the installed path. The check uses the path you type and the file's real path: a copy, a link to the file or to its folder, and a file that has a second name (a hard link) are refused. (Bun does not tell the command that it was started through a link.) It guides you. It cannot stop a changed copy, which would not check.

- [`consent-layer up`](./up.md) puts the file there. In a checkout, use the `pnpm consent:*` commands.
- Do not add the folder to your `PATH`. Tool calls that name only `consent-layer` are asked about, not denied. Do not make a shell alias or a script for the command either: an agent's shell can have them too, and the rule does not know their names.
- The installed commands never read a project's `.env`. They use what `up` saved in [`settings.json`](./up.md#settingsjson), unless you export the variable.
- `compile` is not in the package, because its Anthropic key must be an environment variable of the API.
- On Windows only `init` and `uninstall` work. The others say that they are not supported yet.

## Recovery

- If the settings changed, keep a private copy of your edits. Compare them with the backup before you restore anything.
- Find the original file under `<key directory>/clients/<path hash>/original`. The installer prints its path during review.
- If the backup or receipt changed, stop and use a trusted copy. Keep the key directory private.
- If a save failed, check for `.consent.config.json.save` beside the settings. Never commit this file. It can contain credentials.
- After an interrupted installation, check all listed settings. Repeat `init` to finish or `uninstall` to restore installed files.

## Test the local npm package

Use a local tarball to check the command before a release. From the checkout, make it in a private temporary directory.

```sh
dest="$(mktemp -d)"
pnpm --dir packages/cli pack --pack-destination "$dest"
package="$(ls "$dest"/*.tgz)"
npx --offline --yes --package="$package" -- consent-layer init
npx --offline --yes --package="$package" -- consent-layer uninstall
```

The npm flag `--yes` accepts the local package. Both file operations still need your typed confirmation.
**Version 0.2.0 is not on npm yet.** When it is, the released ones are `npx consent-layer init` and `npx consent-layer uninstall`.
