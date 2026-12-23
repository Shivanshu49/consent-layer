# Start Consent Layer with one command

`consent-layer up` starts Postgres, Redis, the API and the approvals app in containers. You need no checkout, only Node.js 24 and Docker or Podman.

**Not published yet.** It comes with v0.2.0. Until then a build has no container images, and `up` says so. To try it from a checkout, run [the tests](../CONTRIBUTING.md#tests-for-up).

|                    | Supported                                                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Linux, Docker      | 28.3.3 or newer. Older versions let other machines reach ports that are only for yours. Rootless Docker is not supported yet. |
| Linux, Podman      | 4.9 or newer, as your own user, not as root.                                                                                  |
| macOS              | Not tested.                                                                                                                   |
| Windows            | Not supported yet.                                                                                                            |
| Data from v0.1.0   | Not yet: `up` stops and changes nothing. Go on with that version.                                                             |
| SELinux and Docker | `up` labels the key files for containers. Tested with Podman only.                                                            |

## Start

Run it **from your home directory**. In a project, `npx` takes a package named `consent-layer` from that project's `node_modules` first, and `up` makes and reads your keys.

```sh
cd ~
npx consent-layer up
```

Then make your passkey and protect your MCP servers:

```sh
~/.config/consent-layer/bin/consent-layer enroll
~/.config/consent-layer/bin/consent-layer init
```

`up` puts the command in your key directory. Use that path from now on: the other commands [run from there only](./installer.md#the-commands-in-the-npm-package). You can run `up` again at any time. It changes only what is not right, and starts a container again if one of its key files changed.

To use other ports or a [phone's address](./phone.md#3-set-the-apps-address), set them for one `up`. It saves them.

```sh
CONSENT_WEB_ORIGINS=http://localhost:3100 API_PORT=3101 ~/.config/consent-layer/bin/consent-layer up
```

With only a phone's address, the app always uses port 3000. If you change the API's port, MCP clients that you connected before still use the old one: run `uninstall`, then `init` (and `hook uninstall`, then `hook install`).

With both Docker and Podman, `up` takes Docker. Choose with `up --engine podman`; it saves this too.

## What it does

1. Checks the engine, your data, your keys and the ports. A problem here changes nothing.
2. Copies the command to `~/.config/consent-layer/bin`, if you started it with `npx`.
3. Makes the key files that are missing, as `setup` does. If there is a database already, it makes no new key: a new one would not open the old data.
4. Downloads the images. Their digests are fixed in the package. No option, variable or file can change an image, the names of the containers, or the network.
5. Mounts a file without a secret, to check that a container sees your files as yours and `chmod 600`.
6. Makes a network and two volumes, starts Postgres and Redis, prepares the database, then starts the API and the app. It asks each one itself whether it answers.

Only two ports are open, both on `127.0.0.1`: 3001 (the API) and 3000 (the app). Postgres and Redis have none. Each container gets only the key files it needs, one mount each. No container gets `approver.key`, and only the short migration step gets the database owner's URL. No secret is in a variable or on a command line.

Two database servers on the same files destroy them. So `up` stops if any other container uses the volumes, in Docker or in Podman, also one of ours that was renamed. It also stops if your data is in the other engine, or if the audit checkpoint log has entries but there is no database.

**Do not run `pnpm infra:up` in a checkout while `up` runs.** It uses the same volume and does not check this yet.

## See and stop it

```sh
~/.config/consent-layer/bin/consent-layer status
~/.config/consent-layer/bin/consent-layer down
```

`status` exits with 0 only if everything runs and answers.

`down` stops and removes the containers. Your data, keys, rules and held actions stay. Each container has a time limit to stop, then it is killed, so `down` also ends if Redis hangs. `down` does not stop a tool call that is running. It names the calls that had not reported a result: check those in the tool itself.

While Consent Layer is stopped, only reads run.

**After a restart of the computer:** Docker starts everything again. Podman does not: run `up`. `status` says which of the two you have. Podman can also stop your containers when you log out. `loginctl enable-linger` prevents that.

## If it stops halfway

`up` says what it did, what still runs and what to do next. Correct the problem and run it again: it goes on from there. The same is true after Ctrl-C or a power cut. Press Ctrl-C twice to stop at once.

If the very first start of Postgres was cut off, for example by a power cut, `up` says so and starts it over. If only `up` was stopped and Postgres is still at work, `up` waits for it. As soon as the database answers, and before the first table is made, `up` puts a file next to the database's own files. It never starts over a volume that has this file, that `up` did not make, or that has audit checkpoints.

## settings.json

`up` saves the engine, the ports, the origins and the paths of moved key files in `settings.json` in the key directory. The other commands use these values too, unless you set the variable yourself. While Consent Layer runs, new ports are saved only when the containers change to them.

It is read like a key file: it must be yours and `chmod 600`. A field or value that `up` does not know stops the commands, because someone else may have written it. Only `down`, `uninstall` and `doctor` go on.

## Only on this machine

The containers get your key files, so `up` refuses an engine on another machine. `DOCKER_HOST`, `CONTAINER_HOST` and the active Docker context must name a local unix socket (`unix:///…`). `tcp://` and `ssh://` are refused, also if `up` would use the other engine.

## Not there yet

- Upgrades from v0.1.0, with a backup before each migration.
- New Postgres passwords. `setup --rotate` refuses `postgres.password` and `postgres-app.password`, because Postgres would keep the old one. After you rotate any other key file, run `up`: it starts the containers that use the file again.
- A command that deletes your data.

What a program running as you can still do is in the [threat model](./THREAT_MODEL.md#consent-layer-in-containers).
