# Start Consent Layer with one command

`consent-layer up` starts Postgres, Redis, the API and the approvals app in containers. You need no checkout, only Node.js 24 and Docker or Podman.

It needs v0.2.0 or newer: `npm view consent-layer version` shows the newest one. A package that you build from a checkout has no container images, and `up` says so. To try it there, run [the tests](../CONTRIBUTING.md#tests-for-up).

|                    | Supported                                                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Linux, Docker      | 28.3.3 or newer. Older versions let other machines reach ports that are only for yours. Rootless Docker is not supported yet. |
| Linux, Podman      | 4.9 or newer, as your own user, not as root.                                                                                  |
| macOS              | Not tested.                                                                                                                   |
| Windows            | Not supported yet.                                                                                                            |
| Data from v0.1.0   | Yes, after a checked backup. See [Upgrade from v0.1.0](#upgrade-from-v010).                                                   |
| SELinux and Docker | `up` labels the key files for containers. Tested with Podman only.                                                            |

## Start

Run it **from your home directory**. In a project, `npx` takes a package named `consent-layer` from that project's `node_modules` first, and `up` makes and reads your keys.

> **Version 0.2.0 is not on npm yet.** Do not run this command until it is. To try Consent Layer now, [run it from a checkout](../CONTRIBUTING.md#run-it-from-a-checkout).

```sh
cd ~
npx consent-layer up
```

Then make your passkey and protect your MCP servers:

```sh
~/.config/consent-layer/bin/consent-layer enroll
~/.config/consent-layer/bin/consent-layer init
```

If you want messages in Telegram, Slack or Discord, add [your own bot](./chat.md). If your [team](./teams.md) should sign in with the login of your organisation, add [`sso.json`](./teams.md#sign-in-with-your-organisations-login).

`up` puts the command in your key directory. Use that path from now on: the other commands [run from there only](./installer.md#the-commands-in-the-npm-package). You can run `up` again at any time. It changes only what is not right, and starts a container again if one of its key files changed.

To use other ports or a [phone's address](./phone.md#3-set-the-apps-address), set them for one `up`. It saves them.

```sh
CONSENT_WEB_ORIGINS=http://localhost:3100 API_PORT=3101 ~/.config/consent-layer/bin/consent-layer up
```

With only a phone's address, the app always uses port 3000. If you change the API's port, MCP clients that you connected before still use the old one: run `uninstall`, then `init` (and `hook uninstall`, then `hook install`).

With both Docker and Podman, `up` takes Docker. Choose with `up --engine podman`; it saves this too.

## Update

> **Version 0.2.0 is not on npm yet.** Do not run this command until it is.

```sh
cd ~
npx consent-layer@latest up
```

This updates the containers and the command in `~/.config/consent-layer/bin`. Each MCP client and the Claude Code hook have a copy of the gateway of their own. To update these copies too:

1. Approve or deny the actions that wait. The new copy cannot run what the old one asked for.
2. Close the clients.
3. Run `~/.config/consent-layer/bin/consent-layer uninstall`, then `init`. In a project with its own `.cursor/mcp.json`, do this in that project.
4. For Claude Code, run `~/.config/consent-layer/bin/consent-layer hook uninstall`, then `hook install`.
5. Start the clients again. Each new copy starts with the rules that the API uses now, and is a new gateway.
6. After its first call, confirm it: `~/.config/consent-layer/bin/consent-layer gateways` shows the ID, and `gateways <id> confirm` confirms it. Until then it can make only 20 calls a minute.

## What it does

1. Checks the engine, your data, your keys and the ports. A problem here changes nothing.
2. Copies the command to `~/.config/consent-layer/bin`, if you started it with `npx`.
3. Makes the key files that are missing, as `setup` does. If there is a database already, it makes no new key: a new one would not open the old data.
4. Downloads the images. Their digests are fixed in the package. No option, variable or file can change an image, the names of the containers, or the network.
5. Mounts a file without a secret, to check that a container sees your files as yours and `chmod 600`.
6. Makes a network and two volumes, starts Postgres and Redis, prepares the database, then starts the API and the app. It asks each one itself whether it answers.

Only two ports are open, both on `127.0.0.1`: 3001 (the API) and 3000 (the app). Postgres and Redis have none. Each container gets only the key files it needs, one mount each. No container gets `approver.key`, and only the short migration step gets the database owner's URL. No secret is in a variable or on a command line.

Two database servers on the same files destroy them. So `up` stops if any other container uses the volumes, in Docker or in Podman, also one of ours that was renamed. It also stops if your data is in the other engine, or if the audit checkpoint log has entries but there is no database.

**Do not run `pnpm infra:up` in a checkout while `up` runs.** It would use the same volumes. The engine refuses it, because Postgres and Redis have the same container names there. In a new checkout, the command also checks this first.

`docker ps -a` also shows two containers that never start, `consent-layer_postgres_1` and `consent-layer_redis_1`. Some versions of compose use these names. They only keep the names taken, and `down` removes them. `docker system prune` removes them too: run `up` again after it, and `up` makes them again.

If both engines are on this machine and one of them does not let your user in, `up` cannot see whether your data is there, and stops. If you know that it is not, name the other engine (`up --engine docker` or `up --engine podman`) and type the words that `up` shows.

## Upgrade from v0.1.0

Your passkeys, paired phone, rules, waiting actions and audit log stay.

> **Version 0.2.0 is not on npm yet.** Do not start with step 1 until it is.

1. Stop the API and the approvals app of v0.1.0.
2. In that checkout, run `pnpm infra:down`. It removes the containers, not your data.
3. Look into its `.env`. If `API_PORT` or `CONSENT_WEB_ORIGINS` is not the default, or if you moved a key file with a `CONSENT_…_FILE` variable, set the same variables for the next command. `up` does not read `.env`. Your passkeys work only at the same address.
4. In a terminal, run `cd ~ && npx consent-layer up`. It names the two volumes and asks you to type `take over` and their names.

From then on, use `consent-layer up` and `consent-layer down`, not the old checkout. MCP clients stay connected: you do not have to run `init` again.

What `up` does with the data of v0.1.0, in this order:

1. It checks that the disk has space: four times the size of the database, and 200 MB.
2. It copies the database volume, which it can only read until step 5, and starts Postgres on the copy.
3. It logs in to the copy with your two passwords. If Postgres does not take one, `up` stops and says which files to correct. It also stops if the database has audit checkpoints and the checkpoint log is empty: then you moved the log, and `up` does not know where.
4. It makes [a backup](#backups) from the copy, restores that into a second, empty Postgres, and compares all tables. Then it removes both.
5. Only now does it start Postgres on your volume, and prepares the database.

If anything fails up to there, `up` removes its containers, and v0.1.0 works as before: run `pnpm infra:up` in its checkout, then start its API and app. If `up` was killed, run it again. To go back to v0.1.0 instead, run `down` first. If `up` says that the database is or may be prepared for this version, do not go back: run `up` again.

After the upgrade, v0.1.0 must not use this database any more. To go back to it later, [restore the backup](#restore-a-backup) from before the upgrade. If you run `consent-layer up` after that, it sees that another server used the volumes: it asks you again and makes a new backup.

## Backups

`up` makes a backup before each change of the database: when it takes over v0.1.0's data, and when a new version has a migration. Without a checked backup it changes nothing. If the migration then fails, the version of before starts again.

A backup is a directory in `~/.config/consent-layer/backups`, with the database, the audit checkpoint log of that moment, and the number of rows in each table. **It holds private data**, so only you can open it (`chmod 600`). Tools cannot use it through the gateway. `up` keeps the last three. To keep one longer, copy its directory to another place that only you can open. `status` says how many there are, their size and where they are.

The keys are not in it. Without `data.key` and `audit.key` of that time, you cannot open held actions or check the audit log. The database passwords are not in it either: a restored database takes the ones of now.

## Restore a backup

This puts the database back to the time of the backup. Everything after that is gone from the database: decisions, rules, new passkeys and audit events.

**Nothing runs by itself afterwards.** The backup does not know what you approved, denied or cancelled since then. So the steps cancel every action that waited, end all sessions and turn the kill switch on. **"Cancelled" can then be wrong:** an action that ran after the backup says so too. Before you let an agent do it again, look in the tool itself whether it was done, for example in your sent mail.

First choose the engine and the backup, in `sh`, `bash` or `zsh`:

```sh
engine=docker
backup=~/.config/consent-layer/backups/2026-12-23T10-00-00Z
```

Then paste all of this. It stops at the first problem.

<!-- The test packages/cli/test/up/upgrade.ts runs this block as it is. No comments in it: zsh does not take them. -->

```sh
(
  set -eu
  keys=${XDG_CONFIG_HOME:-$HOME/.config}/consent-layer
  log=$keys/audit-checkpoints.log
  stack=consent-layer
  postgres=$stack-postgres-1
  about() { sed -n "s/^$1 //p" "$backup/about.txt"; }
  owner=$(about owner)
  database=$(about database)
  now=$(date +%s)

  "$keys/bin/consent-layer" down
  $engine volume inspect "${stack}_pgdata" >/dev/null
  others=$($engine ps --filter "volume=${stack}_pgdata" --format '{{.Names}}')
  [ -z "$others" ] || { echo "Stop this first, it uses the data: $others"; exit 1; }
  $engine run --detach --name "$postgres" --network none \
    --label "consent-layer.stack=$stack" \
    --mount "type=volume,src=${stack}_pgdata,dst=/var/lib/postgresql/data" \
    "$(about image)" -c cluster_name=consent-layer
  tries=0
  until $engine exec "$postgres" pg_isready --quiet --host 127.0.0.1; do
    tries=$((tries + 1))
    [ "$tries" -lt 60 ]
    sleep 1
  done

  $engine exec "$postgres" createdb --username "$owner" "restored-$now"
  $engine exec --interactive "$postgres" pg_restore --username "$owner" \
    --dbname "restored-$now" --exit-on-error --no-owner --no-privileges \
    <"$backup/database.dump"
  $engine exec --interactive "$postgres" psql --username "$owner" \
    --dbname "restored-$now" --set ON_ERROR_STOP=1 --single-transaction --file - <<'SQL'
INSERT INTO settings (id, kill_switch) VALUES (1, true)
  ON CONFLICT (id) DO UPDATE SET kill_switch = true;
UPDATE actions
  SET status = (CASE status WHEN 'executing' THEN 'failed' ELSE 'cancelled' END)::action_status,
    status_reason = 'restored from a backup', finished_at = now(), updated_at = now(),
    params_ciphertext = NULL, params_nonce = NULL, key_version = NULL,
    dedupe_key = NULL, lease_expires_at = NULL
  WHERE status IN ('staged', 'pending_approval', 'approved', 'executing');
DELETE FROM auth_session;
DO $$ BEGIN
  IF to_regclass('public.trust') IS NOT NULL THEN DELETE FROM trust; END IF;
END $$;
SQL

  $engine exec --interactive "$postgres" psql --username "$owner" --dbname postgres \
    --set ON_ERROR_STOP=1 --single-transaction --file - \
    --set "name=$database" --set "old=before-$now" --set "new=restored-$now" <<'SQL'
ALTER DATABASE :"name" RENAME TO :"old";
ALTER DATABASE :"new" RENAME TO :"name";
SQL
  [ ! -e "$log" ] || mv "$log" "$log.before-$now"
  cp -p "$backup/audit-checkpoints.log" "$log"

  $engine stop "$postgres"
  $engine rm "$postgres"
  "$keys/bin/consent-layer" up
)
```

It fills a new database, and only then changes the names of the two. `up` makes a new backup of the restored data, because it gives the API its rights again.

Then look before agents may act again:

1. Run `consent-layer audit`. It must say that the log is valid: always restore the database and the log together.
2. Run `consent-layer passkeys list`. A phone or passkey that you removed after the backup works again. Remove it again. If you have a [team](./teams.md), run `consent-layer team` too: a person whom you removed since is in it again.
3. Run `consent-layer revisions` and `consent-layer gateways`: these are the rules of that time. Restart your MCP clients, so that they send their rules again. The restore removes your [learned trust](./policies.md#learned-trust), because you can have ended some of it since.
4. Turn the kill switch off: `consent-layer kill-switch off`, or on your paired phone.

The database of before is still in the volume as `before-…`, and its log is next to the new one.

- **It stopped:** correct the problem and paste the block again. That is safe at every point. If it stopped before `ALTER DATABASE`, your data is as it was, and you can also run `up` to go on with it. If it now says that `about.txt` is not there, the restore was complete, and only its `up` was not: that made a new backup and removed the oldest, the one you restored. Run `up`.
- **You go back to v0.1.0:** leave out the line with `up`. Run `pnpm infra:up` in its checkout, then start its API and app. If you run `consent-layer up` later, it asks again and makes a new backup.
- **The volume is gone,** for example after [`delete-data`](#delete-your-data): if there is still an `audit-checkpoints.log` in the key directory, rename it. Run `up` once. It makes an empty database. If it stops because of the volume `consent-layer_redisdata`, remove that one as it says: it holds only timers. Then do the steps above.
- **You moved the log** with `CONSENT_AUDIT_ANCHOR_FILE`: change the line `log=…` to that path.

## See and stop it

```sh
~/.config/consent-layer/bin/consent-layer status
~/.config/consent-layer/bin/consent-layer down
```

`status` exits with 0 only if everything runs and answers.

`down` stops and removes the containers. To delete your data, see [below](#delete-your-data). Your data, keys, rules and held actions stay. Each container has a time limit to stop, then it is killed, so `down` also ends if Redis hangs. `down` does not stop a tool call that is running. It names the calls that had not reported a result: check those in the tool itself.

While Consent Layer is stopped, only reads run.

**After a restart of the computer:** Docker starts everything again. Podman does not: run `up`. `status` says which of the two you have. Podman can also stop your containers when you log out. `loginctl enable-linger` prevents that.

## Change a password

Three passwords are only for the servers that `up` runs: `postgres.password` (the owner of the database), `postgres-app.password` (the API) and `redis.password`. Change one in a terminal:

```sh
~/.config/consent-layer/bin/consent-layer setup --rotate postgres-app.password
```

It shows the role and the database, and asks you to type `rotate`. Then it stops the API, gives Postgres or Redis the new password, puts it in your files, ends every session that used the old one, and starts everything again. Until then only reads run. Your data and the actions that wait stay. You never see or type the password, and it is on no command line and in no log.

**If it stops halfway,** run `up`, or the same command again. For Postgres, the new password waits in `postgres.password.next` or `postgres-app.password.next` in the key directory. While that file is there, `up` finishes the change first, and `status` and `doctor` tell you about it. Do not remove it, unless a command says that it did not write it: Postgres may have that password already.

**If Postgres does not accept the password in your files,** `up` changes nothing and names the files. If you have the old password, put it back. If not, `setup --rotate` with that name repairs it. If two passwords are wrong, do one after the other. If you lost the password files, `setup` makes them again, and then the same repair works. But if the database is not from this installation, stop and find yours first.

With data of v0.1.0 that `up` has not taken over yet, the command first does [the same as `up`](#upgrade-from-v010): it asks for the volumes and makes a checked backup. Only then does your database get the new password.

After you rotate any other key file, run `up`: it starts the containers that use the file again.

## Delete your data

```sh
~/.config/consent-layer/bin/consent-layer delete-data
```

It runs only in a terminal. It shows the engine, the exact names of the volumes, and who made them: `up`, v0.1.0, or a `delete-data` that did not finish. Then it asks you to type `delete data`. **You cannot undo this.** It deletes the audit log, your passkeys and paired phones, the confirmed rules and gateways, and every action, also those that wait.

It refuses if:

- another container has one of these volumes, also a stopped one, in Docker or in Podman. A container that has a whole folder above them, such as `/`, does not count. With Docker, neither does one that reaches them through a link: your user cannot look into Docker's folder;
- Docker or Podman is on this machine and is stopped, or does not let your user in. Nobody can see then whether a container there uses your data. This is also so if you have only the `docker` command and no Docker: start Docker, or uninstall that command;
- the data is not in the engine that `settings.json` names, or both engines have such volumes and there is no `settings.json`.

These stay:

- your keys and `settings.json`;
- **your backups**, in `~/.config/consent-layer/backups`. They still hold private data: the audit log, and actions with their contents. If you do not need them, delete them by hand: `rm -r ~/.config/consent-layer/backups`;
- the audit checkpoint log, under a new name (`audit-checkpoints.log.deleted-<time>`). The next database starts a new one. If there was no database, the log stays where it is: it belongs to a database that is somewhere else.

If the other engine still has a database, `up` does not start an empty one. The command then says how to delete that one by hand.

To start again, run `up` and `enroll`, restart your MCP clients, and confirm your rules and gateways again.

**If it stops halfway,** run it again, or run `up`. If Docker or Podman still lists the database volume, both always ask you for the words again (so does `setup --rotate`), and without a terminal they stop: nothing deletes a listed database without the words. To keep it instead, remove `delete-data.json` from the key directory, then run `up`. With Docker, a part of it can be gone already. If that part has the file `consent-layer.ready` in it and the database had no audit checkpoint yet, `up` takes the database for a first start that was cut off, and starts it over without a question. If the database volume is not listed any more, they delete the rest without a question, and `up` makes an empty one. The rest can be files that Podman left on the disk when it was killed: of the volumes, or of the copies that `up` makes for a backup. They look for those too.

## If it stops halfway

`up` says what it did, what still runs and what to do next. Correct the problem and run it again: it goes on from there. The same is true after Ctrl-C or a power cut. Press Ctrl-C twice to stop at once.

Only one of `up`, `down`, `setup --rotate` and `delete-data` runs at a time. Another one stops and says so, also if it has another key directory. The lock is `~/.local/state/consent-layer/consent-layer.lock`. It holds nothing, and it is free as soon as the program ends.

If the very first start of Postgres was cut off, for example by a power cut, `up` says so and starts it over. If only `up` was stopped and Postgres is still at work, `up` waits for it. As soon as the database answers, and before the first table is made, `up` puts a file next to the database's own files. It never starts over a volume that has this file, that `up` did not make, or that has audit checkpoints.

## settings.json

`up` saves the engine, the ports, the origins and the paths of moved key files in `settings.json` in the key directory. The other commands use these values too, unless you set the variable yourself. While Consent Layer runs, new ports are saved only when the containers change to them.

It is read like a key file: it must be yours and `chmod 600`. A field or value that `up` does not know stops the commands, because someone else may have written it. Only `down`, `uninstall` and `doctor` go on.

## Only on this machine

The containers get your key files, so `up` refuses an engine on another machine. `DOCKER_HOST`, `CONTAINER_HOST` and the active Docker context must name a local unix socket (`unix:///…`). `tcp://` and `ssh://` are refused, also if `up` would use the other engine.

What a program running as you can still do is in the [threat model](./THREAT_MODEL.md#consent-layer-in-containers).
