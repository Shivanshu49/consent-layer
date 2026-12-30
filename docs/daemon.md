# The gateway in Rust

`consent-layer-daemon` does the work of the [gateway](./claude-desktop.md) in one small program, without Node.js. It uses the same API, the same configuration file and the same keys. It also has a vault for the tokens of your tool servers.

The TypeScript gateway stays the default. `init` and `up` do not know the daemon, and we do not publish it yet. If you do not know which one to use, use the default: it does [more](#what-it-does-not-do).

## Memory

| Program                | Memory when it waits |
| ---------------------- | -------------------: |
| `consent-layer-daemon` |                 9 MB |
| The TypeScript gateway |                97 MB |

This is the resident memory (`VmRSS`) of each program on 2026-12-29, four seconds after its start with two tool servers connected (Fedora 45, x86-64, Node.js 24.21.0). It does not include the tool servers. After 100 calls, the daemon had 11 MB. A test fails if it needs 20 MB or more. The program is a file of 9 MB.

## 1. Build it

You need [Rust](https://rustup.rs), a C compiler for its linker (`gcc`, or Apple's command line tools) and a checkout.

```bash
cd daemon
cargo build --release --locked
```

`rust-toolchain.toml` names the version of Rust, and `rustup` installs it. The program is then `daemon/target/release/consent-layer-daemon`.

## 2. Use it

1. Install Consent Layer and start it with [`consent-layer up`](./up.md). The daemon needs the API and its keys.
2. Write a [`consent.config.json`](./claude-desktop.md#2-move-your-servers-into-consentconfigjson) with your tool servers.
3. In the configuration of your MCP client, start the daemon in place of the gateway. Use full paths:

   ```json
   {
     "mcpServers": {
       "consent-layer": {
         "command": "/home/you/bin/consent-layer-daemon",
         "args": ["--config", "/home/you/consent.config.json"]
       }
     }
   }
   ```

   If [`init`](./installer.md) made the entry, change its `command` to the daemon and delete the first of its `args`, which is the TypeScript gateway. Keep the others. Change this back before you run `uninstall`, because it does not touch a file that somebody changed.

4. Start the client again. Then confirm the rules, as for a [new gateway](./policies.md).

Do not run both programs with the same `state_dir` at the same time.

If a tool server uses unusual fields in its tool definitions, the daemon and the TypeScript gateway can calculate a different hash for the same tool. The API then holds the tools of this server until you [confirm them](./policies.md#tool-definitions) once more.

## The vault

Without the vault, the token of a tool server is a file that only you can read. The vault keeps all tokens in one encrypted file, `~/.config/consent-layer/vault.json`. The key is in the keychain of your system: the Keychain on macOS, or GNOME Keyring or KWallet on Linux.

```bash
consent-layer-daemon vault set github.token
consent-layer-daemon vault list
consent-layer-daemon vault remove github.token
```

`set` asks for the token and does not show it. `list` shows the names only. No command shows a token. If a name exists already, `set` asks you to type `replace`, and `remove` asks you to type `remove`.

Then name the token in the configuration:

```json
{
  "servers": [
    {
      "name": "github",
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "-e",
        "GITHUB_PERSONAL_ACCESS_TOKEN",
        "ghcr.io/github/github-mcp-server"
      ],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": { "vault": "github.token" } }
    }
  ]
}
```

- Only the daemon knows `vault`. The TypeScript gateway refuses such a configuration at its start.
- Without a keychain there is no vault, for example on a server without a desktop. Use a [file](./claude-desktop.md#2-move-your-servers-into-consentconfigjson) there. We do not put the key beside the vault, because it would protect nothing.
- The vault protects a copy of the file: in a backup, or on a disk that somebody else reads. It does not protect the tokens from a program that runs as you. While your keychain is open, such a program can ask it too.
- If you delete the key from the keychain, nobody can open the vault. Delete `vault.json`, and set the tokens again.

## What it does not do

The API decides, as for the TypeScript gateway. The daemon makes the same checks of its own: the kill switch, the deny policies in your file, protected paths and commands, copied content, tool definitions, and the checks before an approved or delayed action runs. These parts are different:

| Case                                             | What the daemon does                                                                                                                                                        |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The API does not answer                          | Nothing runs, not even a read. The TypeScript gateway lets a read run. The refused calls are in the daemon's log only, not in the audit log                                 |
| A tool server at a `url`                         | It refuses to start. It connects only to servers that it starts itself                                                                                                      |
| A [registry](./registry.md) in the configuration | It refuses to start, because it would start a revoked server                                                                                                                |
| [Revert](./policies.md#revert-a-finished-action) | It does not propose the reverse call. The wish stays open until its time is over                                                                                            |
| A tool that often does not answer                | Each call waits for its time limit. There is no pause for the tool                                                                                                          |
| Progress messages of a tool                      | It does not pass them on                                                                                                                                                    |
| Parameters that do not fit the tool              | The tool server answers with its own error. The daemon does not check them first                                                                                            |
| The Claude Code hook and the SDKs                | They need the [`consent-layer`](./installer.md) command                                                                                                                     |
| The parameters of a call                         | Its log never has one, also not the ones that a manifest shows, and not the error text of a tool server. Your phone, the terminal and the audit log show the same as always |
| `api_url`                                        | Only `http://` to this computer                                                                                                                                             |
| `timeout_sec`                                    | Whole seconds, from 1 to 540                                                                                                                                                |
| A message that it cannot read                    | It drops the message, and nothing runs. Examples are JSON that is nested more than 128 levels deep and broken Unicode                                                       |

## How we know that both decide the same

- The tests of the rules in `packages/core` also ask the daemon, with the same call and the same files, and compare the two answers. The texts must be equal too. What JSON cannot carry is left out, for example `undefined` in a list or half a character.
- The same goes for a configuration, for your manifests, and for the list of paths that no tool can touch. The daemon adds its own program file to that list.
- `daemon/tests/decisions.jsonl` has 2,000 of these calls with the answers of the TypeScript code. `cargo test` reads it and needs no Node.js.
- A test changes these calls at random and compares again.
- The tests of the TypeScript gateway run against the daemon. A list in `packages/gateway/test/daemon.gateway.ts` names each test that does not apply, with the reason.
- The [demo](../examples/injection-demo) runs with the daemon, the real API, PostgreSQL and Redis.

```bash
pnpm test:daemon          # all of this. It needs Rust, and Docker or Podman
sh infra/test-vault.sh    # the vault with a GNOME Keyring of its own, never yours
```

If you change a rule in `packages/core`, change it in `daemon/src` too. CI fails if you forget it.

## Limits

- We tested it on Linux (x86-64), and CI also runs its tests on macOS. There is no Windows version.
- An agent that can run commands can start the daemon itself. This gives it nothing: it asks the same API. A gateway call that names the program [asks you](./policies.md#protected-commands), and one with its full path is denied.
- Give each running daemon a `state_dir` of its own. Two at once with the same folder overwrite each other's file, and then an action that you approved can be refused.
- A host with right-to-left letters has two spellings, one with these letters and one with `xn--`. If an email has one and the call has the other, the daemon does not see that it is the same host.
- The two programs can know different versions of Unicode. A letter that is new in one of them can then count as a letter in one and not in the other.
- It runs as you, like the TypeScript gateway. So it does not change [what we do not defend against](./THREAT_MODEL.md).
