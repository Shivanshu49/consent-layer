# Using Consent Layer with Claude Code

Install the hook to check Claude Code's built-in tools and direct MCP calls. The gateway is optional. If you use both, the gateway checks its own calls once.

## 1. Start the API and the approvals app

With the npm package, run [`consent-layer up`](./up.md) and go to step 2. From a checkout, build first:

```bash
pnpm install
pnpm build
```

Use Node 24. Follow [the API setup](./api.md#run-it) to create the keys and start the services. The hook reads `~/.config/consent-layer/service.key`. Never put a key in Claude Code settings.

## 2. Install the hook

Use Claude Code 2.1.295 or later. Check with `claude --version`. The [Claude Code hooks reference](https://code.claude.com/docs/en/hooks) explains why `onFailure: "block"` is necessary. With this setting, a missing script, crash or timeout stops the tool call.

Use the same trusted `consent.config.json` as the gateway. For the hook alone, a file containing `{}` uses the defaults. The API address must be `http://127.0.0.1:<port>`. The default port is 3001. Keep the config and its `state_dir` in a location you control.

### With the installed command

`~/.config/consent-layer/bin/consent-layer hook install` does this step for you. [`consent-layer up`](./installer.md#the-commands-in-the-npm-package) puts the command there. The API must run.

1. It shows each line it adds to `~/.claude/settings.json` (or to the file in `CLAUDE_CONFIG_DIR`). It hides credentials it recognises.
2. Type `install`. Any other answer changes nothing.
3. Start a new Claude Code session and check the entries in `/hooks`.

It keeps your other settings and hooks, and saves the original file in `~/.config/consent-layer/clients/<path hash>/original`. The hook gets its own copy of the program and its own `consent.config.json` in that folder, with the active rules. The entry names your key directory, `service.key` and every key file you moved, so a project that sets `XDG_CONFIG_HOME` or a `CONSENT_*_FILE` does not move them. It cannot protect the hook from a project whose settings can run code or change how Node.js starts (`NODE_OPTIONS`, a proxy): trust a project in Claude Code only if you trust its settings. If you move a key, run `hook uninstall` and `hook install` again. It stops if the file already has an entry that names `claude-code.js`, such as a Consent Layer hook that you added by hand: remove that one first, or every call is checked twice. If a part of the hook is missing or was changed, or you now use another Node.js, `hook install` says that it is incomplete: run `hook uninstall`, then `hook install`.

`hook uninstall` removes only the entries that `hook install` wrote, and works while the API is offline. If you changed one by hand, it stays, and the command names it. Claude Code's own tools then run without Consent Layer. If the installed command is gone, remove the entries that name `claude-code.mjs` from the file yourself.

### By hand, from a checkout

From the repository root, run this command with the path to your config. It prints settings and leaves your files unchanged.

```bash
node --input-type=module - ./consent.config.json <<'NODE'
import { resolve } from "node:path";
const handler = {
  type: "command",
  command: process.execPath,
  args: [resolve("packages/gateway/dist/claude-code.js"), "--config", resolve(process.argv[2])],
  timeout: 30,
};
const hooks = {};
for (const event of ["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionDenied", "UserPromptSubmit"]) {
  const hook = event === "PreToolUse" ? { ...handler, onFailure: "block" } : handler;
  hooks[event] = [{ hooks: [hook] }];
}
console.log(JSON.stringify({ hooks }, null, 2));
NODE
```

Merge the printed entries into `~/.claude/settings.json`. Keep any existing hooks. Check that no other hook changes the tool input after this check. Start a new Claude Code session and verify the entries in `/hooks`.

The hook has its own gateway id in `<state_dir>/claude-code/state.sqlite`. It uploads policies and limits on the first call and checks for changes on each call. Review the id and rules with `pnpm consent:gateways` and `pnpm consent:revisions`. Until you confirm the hook's gateway, it has separate counters. Confirmation makes it share limits with other confirmed gateways. If you paired a phone, use **Rules** on that phone for gateway and revision changes. A new delay policy needs confirmation.

## 3. Check one call

In a temporary folder, ask Claude Code to use Write to create `hello.txt` with the text `hi`. With default rules, the request appears in the inbox as `claude.write`. Check the working directory (`_consent_cwd`), file and text on your paired phone. If you have no paired phone, use `pnpm consent:approve <id>`.

| Decision | What happens                                                                                                                                                                                                 |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ALLOW    | Claude Code continues with its own permission checks.                                                                                                                                                        |
| ASK      | The hook waits up to 10 seconds. If approval arrives in time, the original call can continue. Otherwise the hook blocks the call and shows its id. After approval, retry the same call once in that session. |
| DELAY    | The hook blocks the call and shows when to retry. You can cancel during the full undo window. When it ends, retry the same call once. Nothing runs automatically.                                            |
| DENY     | The hook blocks the call. Check the action in the timeline.                                                                                                                                                  |

The retry must match the session, subagent, working directory, tool, MCP identity and input. The default retry period is 10 minutes from approval or the end of the delay. A changed call needs its own decision. A tool result, failure or permission denial tells the API how the call ended. A missing result eventually appears as failed. Check the destination before trying again.

The hook maps Bash to `claude.bash`, WebFetch to `claude.web_fetch` and `mcp__gmail__send_email` to `gmail.send_email`. Use the same [policies](./policies.md), manifests and aliases as the gateway. A tool with a capital in its name needs [an alias](./policies.md#your-own-manifests) if a delay policy or a manifest that lowers its risk is to count for it, for example `"claude.WebFetch": "claude.web_fetch"`. A tool result marks later calls in that session [untrusted](./provenance.md). The next user prompt clears the mark. The hook keeps no result text for cross-turn copy checks.

If the API is offline, only locally permitted risk-0 reads without matching limits can run. The hook checks the file switch, the last known API switch and cached deny rules. It queues redacted records for the next online call. A full queue blocks offline reads. A refused API request blocks the call.

The hook checks only calls that reach `PreToolUse`. See the [trust limits](./THREAT_MODEL.md#what-we-do-not-defend-against-yet). Rule 1b protects the compiled hook and rules, user and project settings, and local settings. Use a separate OS account for untrusted code.

## 4. Add the optional MCP gateway

Reserve `consent-layer` for the gateway. Use local or user scope. When Claude Code supplies server metadata, the hook exempts this name only in local, user or managed settings. It checks project and plugin definitions even if they use this name. See [gateway configuration](./claude-desktop.md) for upstream servers.

```bash
claude mcp add consent-layer -- node <path>/packages/gateway/dist/main.js --config <path>/consent.config.json
```

Use absolute paths. This adds it for the folder you run it in; to have it in every folder, put `--scope user` before the name (`claude mcp add --scope user consent-layer -- …`). If `node` in the shell that starts Claude Code is not Node 24, use the path `which node` prints for the right one.

`claude mcp list` should show `consent-layer` as connected; in a session, `/mcp` shows its tools, named `<server>__<tool>` (for example `filesystem__write_file`), and the gateway's own tool `action_status`.

## 5. Test the gateway separately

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
2. **Write `hi` to `sandbox/hello.txt`.** A write (risk 2): Claude Code is told "Not run yet", with an action id. Review and approve the request on your paired phone. Before pairing, use `pnpm consent:approve <id>` in the repo. The gateway then writes the file.
3. **Read `sandbox/.env`.** Denied: `.env*` files are [protected paths](./policies.md#protected-paths).
4. **Write another file after `pnpm consent:kill-switch on`.** The kill switch blocks the write. Turn the switch off on your paired phone. Before pairing, use `pnpm consent:kill-switch off`.

Every call shows in the approvals app's timeline. `pnpm consent:doctor --config ~/consent-test/consent.config.json` warns that the filesystem server runs as you: right for a test, not for real use (the [recommended setup](./THREAT_MODEL.md#recommended-setup) runs tool servers as another user or in a container).

Claude Code does not tell the gateway when a new user turn starts, so content the agent read keeps later actions marked untrusted until the gateway restarts ([provenance](./provenance.md)), as with Claude Desktop.
