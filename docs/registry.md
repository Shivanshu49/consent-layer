# A registry of reviewed tool servers

A registry is a signed list of tool servers. It says three things:

- which versions of a server somebody reviewed,
- how risky the tools of this server are,
- which servers nobody can use any more, and why.

A registry can only make the gateway stricter. It can warn you, raise a risk and refuse a server. It cannot allow a call, lower a risk or change a rule. We do not run a public registry. You can [run one](#run-your-own-registry), for example for your team.

## Use one

1. Get the address of the registry and its public key from the people who run it. Get the key over another way than the address, for example in person.
2. Add both to `consent.config.json`:

   ```json
   {
     "servers": [
       {
         "name": "mail",
         "command": "npx",
         "args": ["-y", "@acme/mail@1.2.3"]
       }
     ],
     "registry": {
       "url": "https://registry.example.com/index.json",
       "public_key": "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo="
     }
   }
   ```

3. Start your MCP client again.

`url` can be an `https://` address, a `file:///` path, or an `http://` address on this computer. The gateway downloads the list when it starts, and then once an hour. It accepts only a list that the owner of the key signed. If the registry does not answer, the gateway waits up to 10 seconds before it starts your servers.

## What the gateway does

| The registry says                                      | What happens                                                                                                                                                                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| This version was reviewed                              | The manifests of the reviewers count where they are stricter: a higher risk, a longer time to undo, "leaves your computer", "cannot be undone"                                                          |
| The server was reviewed, but not this version          | The same. Each approval also says that nobody reviewed the version that you use                                                                                                                         |
| Nothing about this server                              | Each approval says that nobody reviewed the server. The log of the gateway has a warning (`server_not_reviewed`)                                                                                        |
| The server is revoked                                  | It does not start. If it runs, the gateway closes it within an hour ([what that means](#what-it-does-not-do)). Its tools are gone, and an action that waits does not run, also not after you approve it |
| Some versions are revoked, and we cannot tell          | Every call of this server asks you, also a read, and each approval says why                                                                                                                             |
| Nothing: there is no list yet, or its last day is over | Every call of every server asks you, also a read, and each approval says why. A revoked server from the last list stays stopped                                                                         |

- **Only your own manifest can say less than the reviewers.** Write one and [confirm it](./policies.md#your-own-manifests). As long as you did not confirm it, the reviewers count.
- The gateway keeps the last list in its `state_dir`. If the registry does not answer, or if it offers an older list or one with a wrong signature, the last one still counts until its last day. The log says what was wrong (`registry_unavailable`). The next try is an hour later, or when you start your client again.
- What somebody else than the owner of the key wrote never gets into an approval. A reason from the signed list is quoted: "The registry says: …".
- Each list has a last day. After that day the gateway does not trust it any more, because a server can be revoked since.

## Which server is it?

The gateway reads this from your configuration. It never asks the server, because a server can lie about its name.

| Your configuration                                              | The registry's name for it                       |
| --------------------------------------------------------------- | ------------------------------------------------ |
| `npx`, `bunx`, `pnpm dlx` or `yarn dlx` with `@acme/mail@1.2.3` | `npm:@acme/mail`, version `1.2.3`                |
| `uvx` or `pipx run` with `acme-notes==0.4.0`                    | `pypi:acme-notes`, version `0.4.0`               |
| `docker run` or `podman run` with `ghcr.io/acme/mail@sha256:…`  | `oci:ghcr.io/acme/mail`, version `sha256:…`      |
| `"url": "https://mcp.example.com/mcp"`                          | `https://mcp.example.com/mcp`, without a version |

- **Name an exact version,** as the package index writes it. `@acme/mail`, `@latest`, `^1.2`, `v1.2.3` and an image without a digest can be another program at each start, or another spelling. They count as a version that nobody reviewed. For PyPI, `0.4` and `0.4.0` are the same version.
- A program from a folder, a shell command, another package index or an option that we do not know has no name in the registry. It counts as not reviewed.
- **A revocation and the reviewers' risks are wider.** They count if any word of the command names the package, for example inside a shell command, in a path with `node_modules`, `site-packages` or `bin`, or as the address behind `mcp-remote`. If only some versions are revoked, and the word does not name exactly another one, every call asks.
- A package with the same name on another index is another package. `uvx mcp-notes` is not `npm:mcp-notes`. Only for a shell, a line of code (`-c`) and a program that the gateway does not know, a name counts on every index.
- The gateway cannot see a package that the command does not name. Examples are a package in a variable (`npx $PKG`), a program that you copied or renamed, a local package file, and a download from an address that is not the one of the registry. It also does not find `ghcr.io:443/…` and a path with backslashes.

## What it does not do

- **A review is an opinion.** A reviewer can miss something, and a package can load other packages when it runs. Your rules and your approvals stay the protection.
- The gateway does not compare the program on your disk with the reviewed one. `npx` and `docker` decide what they download. A program with the name `npx` in any folder counts as `npx`, and the gateway does not look into folders and files that you give a container (`-v`, `--mount`, `--env-file`).
- **It closes a revoked server, and cannot be sure that every process of it ends.** It closes the connection and stops the program that it started, for example `npx`. If the server behind it ignores this, it can go on running without a connection. After a `server_revoked` line in the log, look for it yourself, or restart the computer.
- Who signs the list can stop your tool servers and make every call ask. They cannot let one run.
- A program that runs as you can remove `registry` from the configuration, as it can add a tool server there. See the [threat model](./THREAT_MODEL.md).
- The hook for [Claude Code](./claude-code.md) and the [SDKs](./sdks.md) do not read a registry: they guard tools that are no MCP servers. The [gateway in Rust](./daemon.md) refuses a configuration with one.

The registry's web server sees your IP address and when your gateway asks. It does not see which servers you use, because everybody downloads the same file.

## Run your own registry

A registry is a folder in Git and one signed file. [`examples/registry`](../examples/registry) has both, with a small program and made-up entries. Run it in a checkout.

1. Make the key that signs. Keep the file off your web server and out of Git. The command prints the public key for your users:

   ```bash
   node examples/registry/registry.ts keys --key ~/registry-signing.pem
   ```

2. Write one file for each server in `servers/`, like [`acme-mail.json`](../examples/registry/servers/acme-mail.json). `tools` has a [manifest](../spec/action-manifest-v0.1.md) for each tool, under the exact name of the tool. `submitted_by` is the person who wrote the file, and `versions` are the exact versions that this person wants in the list.
3. Reviewers add themselves to `reviews`, with the `versions` that they looked at. A review does not count for a later version. If they think that a tool is riskier, they say so in `risks`: `{ "send_mail": 3 }`, or `{ "*": 2 }` for all tools. The highest number counts. Nobody can vote a risk down.
4. Sign the list:

   ```bash
   node examples/registry/registry.ts build examples/registry \
     --name "Acme" --key ~/registry-signing.pem --out index.json --days 30
   ```

   A version is in the list only after reviews of two people who did not submit it. The command prints the others: this is the queue for reviewers.

5. Look at what you signed, then put `index.json` on any web server:

   ```bash
   node examples/registry/registry.ts check index.json --public-key <public key>
   ```

6. Sign again before the last day, also if nothing changed.

Your clock must be right when you sign. A list from the future (up to a day) is accepted, and a list that you sign later with the right time counts as older until that day is over.

To revoke a server, add it to [`revoked.json`](../examples/registry/revoked.json) with a reason, and sign again. Your users see this text in the log. Without `versions`, all versions are revoked. A revocation needs no second person, because it must be fast.

- Write the full name, in the spelling of the table above: `oci:docker.io/library/redis`, not `oci:redis`. The command refuses any other spelling, because no gateway would find it.
- An image for more than one platform has a digest for each and one for all together. Revoke each of them, or the image without `versions`.

- The names in `reviews` are only text. Your Git host must make sure that nobody can write the name of another person: protect the branch, and require a review for each change.
- If you lose the key or somebody copies it, make a new one and give the new public key to each user. There is no other way, because the old key can sign anything.
- To change a list, always sign a new one. Gateways refuse a list that is older than the one that they have.
