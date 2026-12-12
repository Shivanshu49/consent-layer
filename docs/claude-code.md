# Using Consent Layer with Claude Code

Claude Desktop has no Linux version. Claude Code runs on Linux, macOS and Windows, and it talks to MCP servers the same way: you add one server, the Consent Layer gateway, and the gateway starts your real servers. How the gateway and `consent.config.json` work is in [Using Consent Layer with Claude Desktop](./claude-desktop.md), sections 1 and 2; this page covers only what is different.

**Consent Layer sees only MCP tool calls.** Claude Code's own tools (Bash, Read, Edit, Write, WebFetch) do not go through the gateway. To put an agent's file and shell access behind Consent Layer, deny those tools in Claude Code (below) and give it MCP servers instead.

## 1. Build, and start the API and the approvals app

```bash
pnpm install
pnpm build
```

The gateway is `packages/gateway/dist/main.js`. It needs the API running ([the API](./api.md)) and reads its key from `~/.config/consent-layer/service.key`; nothing secret goes on the command line.

## 2. Add the gateway

```bash
claude mcp add consent-layer -- node <path>/packages/gateway/dist/main.js --config <path>/consent.config.json
```

Use absolute paths. This adds it for the folder you run it in; to have it in every folder, put `--scope user` before the name (`claude mcp add --scope user consent-layer -- …`). If `node` in the shell that starts Claude Code is not Node 24, use the path `which node` prints for the right one.

`claude mcp list` should show `consent-layer` as connected; in a session, `/mcp` shows its tools, named `<server>__<tool>` (for example `filesystem__write_file`).

## 3. A small test

A folder with a config, a sandbox for the filesystem server, and Claude Code's own file and shell tools turned off there:

```bash
mkdir -p ~/consent-test/sandbox ~/consent-test/.claude
cd ~/consent-test
printf 'hello\n' > sandbox/notes.txt
printf 'SECRET=1\n' > sandbox/.env
```

`~/consent-test/consent.config.json`:

```json
{
  "servers": [
    {
      "name": "filesystem",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "./sandbox"]
    }
  ]
}
```

`~/consent-test/.claude/settings.json`:

```json
{
  "permissions": {
    "deny": ["Bash", "Read", "Edit", "Write", "WebFetch"]
  }
}
```

The server's `./sandbox` is relative to the folder that holds the config. Check that the gateway starts before adding it: `node <path>/packages/gateway/dist/main.js --config ~/consent-test/consent.config.json` prints a `gateway_ready` line; press Ctrl-C. Then, from `~/consent-test`:

```bash
claude mcp add consent-layer -- node <path>/packages/gateway/dist/main.js --config ~/consent-test/consent.config.json
claude
```

Ask Claude Code to:

1. **List the files in the sandbox.** A read (risk 0): it runs.
2. **Write `hi` to `sandbox/hello.txt`.** A write (risk 2): Claude Code is told "Not run yet", with an action id. It is in the approvals app's inbox; approve it from the repo with `pnpm consent:approve <id>`, and the gateway writes the file.
3. **Read `sandbox/.env`.** Denied: `.env*` files are [protected paths](./policies.md#protected-paths).
4. **Write another file after `pnpm consent:kill-switch on`.** Refused while the kill switch is on; `pnpm consent:kill-switch off` turns it off.

Every call shows in the approvals app's timeline. `pnpm consent:doctor --config ~/consent-test/consent.config.json` warns that the filesystem server runs as you: right for a test, not for real use (the [recommended setup](./THREAT_MODEL.md#recommended-setup) runs tool servers as another user or in a container).

Claude Code does not tell the gateway when a new user turn starts, so content the agent read keeps later actions marked untrusted until the gateway restarts ([provenance](./provenance.md)), as with Claude Desktop.
