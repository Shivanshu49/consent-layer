# Using Consent Layer with Claude Desktop

Claude Desktop talks to one MCP server, the Consent Layer gateway. The gateway starts your real MCP servers itself, exposes their tools as `<server>__<tool>` (for example `github__create_issue`), and logs every tool call.

> **Status (P1.2):** the gateway decides every call ([how](./policies.md)). Allowed calls run; denied calls return the reason; calls that need approval or an undo window are held and do not run yet, because approving and the delay queue arrive with the API (P1.4).

## 1. Build the gateway

```bash
pnpm install
pnpm build
```

The entry point is `packages/gateway/dist/main.js`.

## 2. Move your servers into `consent.config.json`

Take the servers from Claude Desktop's `mcpServers` and list them in a `consent.config.json`, for example next to the repo:

```json
{
  "servers": [
    {
      "name": "github",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "<your token>" }
    },
    {
      "name": "files",
      "command": "npx",
      "args": [
        "-y",
        "@modelcontextprotocol/server-filesystem",
        "/Users/me/Documents"
      ]
    },
    { "name": "docs", "url": "https://mcp.example.com/mcp" }
  ],
  "manifests_dir": "./manifests",
  "aliases": { "github.merge_pull_request": "github.merge_pr" }
}
```

- `name`: lowercase letters, digits and hyphens. It becomes the tool prefix and the action namespace (`github.merge_pull_request`).
- `command` / `args` / `env`: how to start a local server. `env` is added to a minimal safe environment (`PATH`, `HOME`, …), not to your whole shell environment.
- `url`: a Streamable HTTP server. Servers that need authentication are not supported yet.
- `manifests_dir` (optional): your own [Action Manifests](../spec/action-manifest-v0.1.md). They decide which parameters may appear in logs; without one, every parameter is logged as `[redacted]`.
- `aliases` (optional): apply a local manifest to an upstream tool whose name differs. The gateway refuses to start if an alias points to a manifest that does not exist.
- `kill_switch`, `policies`, `limits` (optional): see [Policies, limits and the kill switch](./policies.md).
- `provenance` (optional): how long content the agent read keeps later actions untrusted; see [Provenance](./provenance.md). Claude Desktop does not signal new user turns, so by default this lasts until the gateway restarts.

Name the official filesystem and GitHub servers `filesystem` and `github` to use the manifests bundled with the gateway.

Relative paths, and the working directory of every local server, resolve against the folder that holds `consent.config.json`.

**This file may hold tokens.** It is git-ignored in this repo; keep it private (`chmod 600 consent.config.json`).

## 3. Point Claude Desktop at the gateway

Open Claude Desktop's config file:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

Replace the servers you moved with a single entry:

```json
{
  "mcpServers": {
    "consent-layer": {
      "command": "/usr/local/bin/node",
      "args": [
        "/absolute/path/to/consent-layer/packages/gateway/dist/main.js",
        "--config",
        "/absolute/path/to/consent.config.json"
      ]
    }
  }
}
```

Use absolute paths. Claude Desktop does not start servers from your shell, so a `node` installed with nvm or similar may not be on its `PATH`: run `which node` and paste the result as `command`. The config path can also be set with the `CONSENT_CONFIG` environment variable.

Quit Claude Desktop completely and reopen it. The tools appear under `consent-layer`, prefixed with their server name.

## 4. Read the log

The gateway writes one JSON line per event to stderr; Claude Desktop saves it to:

- macOS: `~/Library/Logs/Claude/mcp-server-consent-layer.log`
- Windows: `%APPDATA%\Claude\logs\mcp-server-consent-layer.log`

Every tool call produces two lines with the same `id`. The first has `"status": "proposed"`, the `decision`, its `reason` and `rule_id`, and the redacted `params`. The second is the outcome: `done` or `failed` (it ran; with `duration_ms`), `denied`, `pending_approval` (ASK) or `staged` (DELAY):

```json
{"ts":"2026-11-25T17:54:47.438Z","event":"action","id":"01M89XH20B736CXKQ3AHMD4304","agent":"claude-ai","server":"github","tool":"list_issues","action":"github.list_issues","provenance":"unknown","status":"proposed","created_at":"2026-11-25T17:54:47.438Z","decision":"ALLOW","rule_id":"risk_tier","reason":"Read-only action (risk 0). This tool has no manifest, so its risk was inferred from its name.","params":{"owner":"[redacted]","repo":"[redacted]"}}
{"ts":"2026-11-25T17:54:47.451Z","event":"action","id":"01M89XH20B736CXKQ3AHMD4304","agent":"claude-ai","server":"github","tool":"list_issues","action":"github.list_issues","provenance":"unknown","status":"done","created_at":"2026-11-25T17:54:47.438Z","decision":"ALLOW","duration_ms":13}
```

Other events: `gateway_ready`, `gateway_failed` (bad config or manifests; the gateway exits), `upstream_error` (one server failed to start; the others keep working), `tool_name_warning` (an exposed name longer than 64 characters or with characters some clients reject), `rejected_unknown_tool` (a call to a tool that does not exist; no action is recorded), `duplicate_pending` (a retry of a call that is already held), `kill_switch_changed`, `config_change_ignored` (an edit other than `kill_switch`; restart to apply it), `config_invalid` (the file is broken or missing; the kill switch is forced on) and `config_valid_again`.

`agent` is the name the client reports about itself. It is useful for attribution, but any client can claim any name.

## Limits right now

- Held calls (ASK, DELAY) cannot be approved yet and never run (P1.4).
- Tool output schemas are not passed on to Claude Desktop: a held or denied result has no structured content, which clients reject for a tool that declares an output schema. Structured results from tools that ran still pass through.
- The tool list is read once at startup. Restart Claude Desktop after adding tools to an upstream server.
- Remote (`url`) servers that need authentication are not supported.
- Logs from the upstream servers themselves (their own stderr) pass through unchanged; Consent Layer cannot redact them.
