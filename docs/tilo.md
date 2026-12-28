# Use Consent Layer with Tilo

[Tilo](https://tilo.so) offers the actions of its apps as a Model Context Protocol (MCP) server. The [gateway](./claude-desktop.md) goes between your agent and that server. Consent Layer has a manifest for each of Tilo's tools: reads run, and you approve every action before Tilo gets it.

Tilo is an early alpha, and its tools can change. We checked its source in December 2026, and test with a fake server. We did not test with a real Tilo account.

## 1. Add the server

The name of the server must be `tilo`. Consent Layer finds its manifests by this name.

On a computer that is signed in to Tilo (`tilo login`), use Tilo's own command. You need no key:

```json
{
  "servers": [{ "name": "tilo", "command": "tilo", "args": ["mcp"] }]
}
```

To use Tilo without its command, use the address of its server and a key:

```json
{
  "servers": [
    {
      "name": "tilo",
      "url": "https://mcp.tilo.sh/mcp",
      "headers": {
        "Authorization": { "file": "tilo.key", "prefix": "Bearer " }
      }
    }
  ],
  "policies": [
    {
      "id": "no-tilo-delete",
      "effect": "deny",
      "action": "tilo.tilo_do",
      "when": [{ "param": "path", "op": "contains", "value": "#delete" }]
    }
  ]
}
```

Put the key into its own file, not into the configuration:

```bash
mkdir -p -m 700 ~/.config/consent-layer/tools
(umask 077; cat > ~/.config/consent-layer/tools/tilo.key)
```

Paste the key, press Enter, and press Ctrl-D.

The policy is an example. It denies a path with `#delete` in it, as Tilo writes it. It is no barrier: Tilo also takes the label of an action, a short form such as `#del`, and a space or a backslash in the name. The policy does not match these. They ask you, like every other action.

## 2. Remove the direct connection

Remove Tilo's own entry from the MCP configuration of your agent. If both are there, the agent can use the direct one, and nobody asks you. An agent that can run commands can also start `tilo` itself. Then use the [hook](./claude-code.md) too, or run the agent as [another user](./THREAT_MODEL.md).

## 3. Know what asks

| Tool                                                           | What it does                                             | Risk                                                         |
| -------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------ |
| `tilo_ls`, `tilo_read`, `tilo_view`, `tilo_find`, `tilo_watch` | Read apps, resources and changes                         | 0: runs                                                      |
| `tilo_do`                                                      | Runs any action of any app, one or several               | 2: asks                                                      |
| `tilo_status`                                                  | Shows a call. It can also stop the call or undo it       | 2: asks. To follow a call, the agent can use `tilo_watch`    |
| `tilo_link`, `tilo_ask`                                        | Get a link for the members, or ask you to pick an answer | 2: asks                                                      |
| `tilo`                                                         | Runs a program that can use every action                 | 3: asks. Denied if the agent read something from Tilo before |

You see the whole call on your phone or in the terminal: the path of the action, such as `notes/Todo#add_text`, and all its values. The log and the desktop inbox show only the path.

To let `tilo_ask` or `tilo_link` run without a question, write [your own manifest](./policies.md#your-own-manifests) with risk 1 and confirm it.

## Limits

- **Every action has the same risk.** Consent Layer sees one tool, `tilo_do`, not the action behind it. So a delay policy for `tilo.tilo_do` counts for a new line in a note, a deleted note and a sent message. Never write one without a condition on `path`, and use `equals` with the complete path. With `contains`, a path such as `notes/x\#add_text#delete` matches `#add_text` and deletes something.
- **A policy on `path` does not see several actions in one call.** These are in `calls`. Such a call is not denied. It asks you, because its risk is 2.
- **A value can point to an earlier result.** In `calls`, Tilo replaces `$1.<field>` and `$prev.<field>` after your approval. You see this name, not the value behind it. Deny a call if you cannot tell what it will do.
- **Tilo can ask too.** It has permissions of its own, for example for an action that sends something. If you approve here, Tilo can still put its own question to you.
- **No Revert in the timeline.** Tilo has its own undo for each author. Use that one.
