# Using Consent Layer with Claude Desktop

Claude Desktop runs on macOS, Windows and, as a beta, on Ubuntu and Debian. On other Linux systems, use [Claude Code](./claude-code.md). Claude Desktop talks to one MCP server, the Consent Layer gateway. The gateway starts your real MCP servers itself, exposes their tools as `<server>__<tool>` (for example `github__create_issue`), and logs every tool call.

The Consent Layer API decides every call ([how](./policies.md)). Allowed calls run, and denied calls return the reason. Calls that need approval wait until you approve them in your terminal or on a [paired phone](./phone.md). Calls behind an undo window run when it ends, unless you cancel them. The gateway needs the API running ([the API](./api.md)); without it, only reads run.

[The installer](./installer.md) does steps 2 and 3 below for you. This guide shows how to do them by hand from a checkout.

## 1. Build the gateway

```bash
pnpm install
pnpm build
```

The entry point is `packages/gateway/dist/main.js`. Start the API too: see [the API](./api.md).

## 2. Move your servers into `consent.config.json`

Take the servers from Claude Desktop's `mcpServers` and list them in a `consent.config.json`, for example next to the repo:

```json
{
  "servers": [
    {
      "name": "github",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": { "file": "github.token" } }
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
- `command` / `args` / `env`: how to start a local server. `env` is added to a minimal safe environment (`PATH`, `HOME`, …), not to your whole shell environment. A token is never written here: `{ "file": "github.token" }` names a `chmod 600` file in `~/.config/consent-layer/tools` (below). The name is a plain file name, never one of Consent Layer's own keys or credentials (`approver.key`, `data.key`, `database.url`, ..., in any letter case or with a suffix such as `.bak`), and the gateway refuses a file that is one of them under another name (a link, or a file a `CONSENT_*_FILE` variable moved there).
- `url` / `headers`: a Streamable HTTP server. A token goes in a header, from a file: `"headers": { "Authorization": { "file": "docs.token", "prefix": "Bearer " } }`. The URL must be `https`, or an address on this machine. A token in the URL is refused like any secret in the config. The gateway does not follow a redirect of a server that gets headers, because the token would go with it. If a server sends its token back in an answer, an error or a description, the gateway writes `[redacted]` there. It does not recognise a token that the server encoded first. Servers that need an OAuth sign-in are not supported yet.
- `timeout_sec` (optional, for each server): how long one call can take, 1 to 540 seconds. The default is 60. [What happens then](./operations.md#if-a-tool-server-does-not-answer).
- `manifests_dir` (optional): your own [Action Manifests](../spec/action-manifest-v0.1.md). They decide which parameters may appear in logs; without one, every parameter is logged as `[redacted]`. [Until you confirm them](./policies.md#your-own-manifests), they count only where they are stricter.
- `aliases` (optional): apply a manifest to an upstream tool whose name differs. The gateway refuses to start if an alias points to a manifest that does not exist.
- `kill_switch`, `policies`, `limits` (optional): see [Policies, limits and the kill switch](./policies.md).
- `provenance` (optional): how long content the agent read keeps later actions untrusted; see [Provenance](./provenance.md). Claude Desktop does not signal new user turns, so by default this lasts until the gateway restarts.
- `api_url` (optional, default `http://127.0.0.1:3001`): the Consent Layer API.
- `state_dir` (optional, default `.consent-layer`): where the gateway keeps events from while the API was unreachable, until it can send them.

Name the official filesystem and GitHub servers `filesystem` and `github` to use the manifests bundled with the gateway.

Relative paths, and the working directory of every local server, resolve against the folder that holds `consent.config.json`.

**This file holds no secrets.** Agents may read it (a content search over your project would), so tokens go in files of their own, one per token, and the config names them:

```bash
mkdir -p -m 700 ~/.config/consent-layer/tools
(umask 077; printf %s 'ghp_…' > ~/.config/consent-layer/tools/github.token)
```

That folder holds only tokens of tool servers. So no copy of one of Consent Layer's own keys can go to a tool server by its name. In v0.1.0 the files were one folder higher. If yours still are, the gateway stops and prints the command that moves them.

The gateway reads each file at startup and refuses to start if one is missing, empty or readable by others. It also refuses to start if the config holds what looks like a secret as text: an env value under a name like `*_TOKEN`, `*_KEY`, `*PASSWORD*` or that looks like a credential (`ghp_…`, `sk-…`, a URL with a password), an argument such as `--token=…`, or a server URL with a password or a `?api_key=` in it. The error names where (`servers[0].env.GITHUB_TOKEN`), never what. A token passed in `args` or a URL has no file form: pass it through `env` or `headers` instead. For development only, `CONSENT_DEV_SECRETS_IN_ENV=1` starts anyway and logs it at level `error`. `pnpm consent:doctor` runs the same check.

## 3. Point Claude Desktop at the gateway

Open Claude Desktop's config file:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- Linux: `~/.config/Claude/claude_desktop_config.json`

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

The gateway reads its secret from `~/.config/consent-layer/service.key` (a `chmod 600` file it shares with the API; see [the API](./api.md#seven-keys-kept-apart)) and refuses to start without it. It refuses to start if `CONSENT_APPROVER_SECRET` is set: the approver secret belongs only to you, never to the gateway, the API or anything an agent can read. Do not put either secret in `claude_desktop_config.json`. Tools may not touch `.env*` files, `consent.config.json`, `state_dir` or the key files ([protected paths](./policies.md#protected-paths)).

Use absolute paths. Claude Desktop does not start servers from your shell, so a `node` installed with nvm or similar may not be on its `PATH`: run `which node` and paste the result as `command`. The config path can also be set with the `CONSENT_CONFIG` environment variable.

Quit Claude Desktop completely and reopen it. The tools appear under `consent-layer`, prefixed with their server name.

On first start the gateway uploads your policies and limits to the API as a pending revision: deny policies and limits apply at once, delay policies once you confirm it. Confirm it once ([where the rules live](./policies.md#where-the-rules-live)); that also confirms this gateway, so it shares your limits.

## 4. Read the log

The gateway writes one JSON line per event to stderr; Claude Desktop saves it to:

- macOS: `~/Library/Logs/Claude/mcp-server-consent-layer.log`
- Windows: `%APPDATA%\Claude\logs\mcp-server-consent-layer.log`

Every tool call produces two lines with the same `id`. The first has `"status": "proposed"`, the `decision`, its `reason` and `rule_id`, and the redacted `params`. The second is the outcome: `done` or `failed` (it ran; with `duration_ms`), `denied`, `pending_approval` (ASK) or `staged` (DELAY):

```json
{"ts":"2026-11-25T17:54:47.438Z","level":"info","event":"action","id":"01M89XH20B736CXKQ3AHMD4304","agent":"claude-ai","server":"github","tool":"list_issues","action":"github.list_issues","provenance":"agent","status":"proposed","created_at":"2026-11-25T17:54:47.438Z","decision":"ALLOW","rule_id":"risk_tier","reason":"Read-only action (risk 0). This tool has no manifest, so its risk was inferred from its name.","params":{"owner":"[redacted]","repo":"[redacted]"}}
{"ts":"2026-11-25T17:54:47.451Z","level":"info","event":"action","id":"01M89XH20B736CXKQ3AHMD4304","agent":"claude-ai","server":"github","tool":"list_issues","action":"github.list_issues","provenance":"agent","status":"done","created_at":"2026-11-25T17:54:47.438Z","decision":"ALLOW","duration_ms":13}
```

Other events: `gateway_ready`, `gateway_failed` (bad config or manifests; the gateway exits), `upstream_error` (one server failed to start; the others keep working), `upstream_stopped`, `upstream_retry` and `upstream_connected` (a server stopped, and the gateway starts it again), `circuit_open` and `circuit_refused` (a tool that does not answer gets a [pause](./operations.md#if-a-tool-server-does-not-answer)), `rejected_params` (a call that does not fit the tool's input schema; you are not asked), `calls_cut_off` (calls that still ran when the gateway stopped), `tools_changed`, `tools_held`, `tool_refused` and `tools_refused` ([tool definitions](./policies.md#tool-definitions)), `tool_name_warning` (an exposed name longer than 64 characters or with characters some clients reject), `rejected_unknown_tool` (a call to a tool that does not exist; no action is recorded), `action_status` (the agent asked [how an action stands](./policies.md#how-a-decision-is-made); no action either), `duplicate_pending` (a retry of a call that is already held), `api_unreachable` / `api_reachable` (the API went away or came back; while away only reads run), `held_actions_cancelled` (the file kill switch went on), `execution_refused` (a due action the gateway would not run, with the reason), `offline_buffer_full`, `kill_switch_changed`, `policies_changed`, `config_change_ignored` (an edit other than `kill_switch`, `policies` or `limits`; restart to apply it), `config_invalid` (the file is broken or missing; the kill switch is forced on) and `config_valid_again`.

The API writes the same `id` in its own log, so you can follow one action through both. [More about the logs](./operations.md#logs).

`agent` is the name the client reports about itself. It is useful for attribution, but any client can claim any name.

## Limits right now

- A held action runs on a gateway that has its server. If Claude Desktop is closed when its time comes, nothing picks it up, and it is marked failed after 10 minutes rather than run later.
- Tool output schemas are not passed on to Claude Desktop: a held or denied result has no structured content, which clients reject for a tool that declares an output schema. Structured results from tools that ran still pass through.
- Remote (`url`) servers that need authentication are not supported.
- Logs from the upstream servers themselves (their own stderr) pass through unchanged; Consent Layer cannot redact them.
