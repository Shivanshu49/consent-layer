# The Consent Layer API

`apps/api` (NestJS, Postgres, BullMQ on Redis) decides every tool call the gateway sees, holds the ones that wait (approval or an undo window), runs the timers, and hands due actions back to the gateway to run. It follows the action lifecycle in [PLAN.md section 4](../PLAN.md#action-lifecycle-state-machine).

## Three keys, kept apart

| Key                | Who holds it            | Where                                                                                                                                                                                                |
| ------------------ | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONSENT_DATA_KEY` | the API                 | the API's environment (`.env`). Encrypts held actions' params                                                                                                                                        |
| gateway secret     | the API and the gateway | a `chmod 600` file outside the workspace, default `~/.config/consent-layer/service.key` (`CONSENT_SERVICE_SECRET_FILE` to move it). Gateway-scope tokens: propose, claim, report, kill switch **on** |
| approver secret    | the API and you, only   | a `chmod 600` file outside the workspace, default `~/.config/consent-layer/approver.key` (`CONSENT_APPROVER_SECRET_FILE`). Approver-scope tokens: approve, deny, cancel, read, kill switch **off**   |

Neither secret goes in the repo `.env`, in `consent.config.json` or anywhere else an agent can read. Both key files are [protected paths](./policies.md#protected-paths), so tools may not touch them. A key file that others can read is refused.

The approver secret is never read from the environment. The gateway secret is read from it only with `CONSENT_DEV_SECRETS_IN_ENV=1`, for development, and both processes log a warning. The gateway refuses to start if `CONSENT_APPROVER_SECRET` is in its environment.

All three are 32 random bytes, base64, and must differ. The API refuses to start if one is missing, malformed or weak. What this does and does not protect against: [threat model](./THREAT_MODEL.md).

## Run it

```bash
cp .env.example .env          # fill in CONSENT_DATA_KEY: openssl rand -base64 32
mkdir -p ~/.config/consent-layer && chmod 700 ~/.config/consent-layer
(umask 077; openssl rand -base64 32 > ~/.config/consent-layer/service.key)
(umask 077; openssl rand -base64 32 > ~/.config/consent-layer/approver.key)
pnpm infra:up                 # Postgres + Redis (docker compose)
pnpm build
set -a; . ./.env; set +a
node apps/api/dist/main.js    # applies migrations, listens on 127.0.0.1:3001
```

| Variable                       | Default                                | Meaning                                                                 |
| ------------------------------ | -------------------------------------- | ----------------------------------------------------------------------- |
| `DATABASE_URL`                 | required                               | Postgres                                                                |
| `REDIS_URL`                    | required                               | Redis (BullMQ timers)                                                   |
| `CONSENT_DATA_KEY`             | required                               | Encrypts held actions' params                                           |
| `CONSENT_SERVICE_SECRET_FILE`  | `~/.config/consent-layer/service.key`  | Gateway secret file                                                     |
| `CONSENT_APPROVER_SECRET_FILE` | `~/.config/consent-layer/approver.key` | Approver secret file                                                    |
| `API_HOST`, `API_PORT`         | `127.0.0.1`, `3001`                    | Loopback only by default: these endpoints approve actions               |
| `ASK_EXPIRY_SEC`               | `3600`                                 | An unanswered ASK expires after this                                    |
| `EXECUTION_LEASE_SEC`          | `600`                                  | A due action a gateway has not reported on within this is marked failed |

`$XDG_CONFIG_HOME` is honoured for both key files.

## What it stores

One `actions` row per tool call: who asked, the action, the decision and its reason, the status, and the **redacted** params (`params_preview`). The real params of a held action are stored only encrypted (AES-256-GCM, random 96-bit nonce, the action id bound as associated data, `key_version` for rotation) and deleted as soon as the action reaches `done`, `failed`, `cancelled`, `denied` or `expired`. A sweep every minute also catches anything a lost timer missed. Params and ciphertext are never logged.

## Endpoints

Everything but `GET /health` needs `Authorization: Bearer <token>` of the right scope: a valid token of the other scope gets `403`, anything else `401`. Tokens live one minute. Until the approvals app (P2.1), mint an approver token by hand, from a shell the agent does not control:

```bash
TOKEN=$(node -e 'import("./packages/core/dist/index.js").then(m => console.log(m.signServiceToken(m.readKeyFile("approver", m.approverSecretFile()), "approver")))')
curl -s -H "authorization: Bearer $TOKEN" 'http://127.0.0.1:3001/actions?status=pending_approval'
curl -s -X POST -H "authorization: Bearer $TOKEN" http://127.0.0.1:3001/actions/<id>/approve
```

| Endpoint                                                     | Scope    | For                                                                                                                                                 |
| ------------------------------------------------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                                                | none     | 200 while Postgres answers, else 503                                                                                                                |
| `GET /actions?status=&limit=`, `GET /actions/:id`            | approver | Read actions (never params)                                                                                                                         |
| `POST /actions/:id/approve`                                  | approver | `pending_approval -> executing`; refused once expired or while the kill switch is on                                                                |
| `POST /actions/:id/deny`                                     | approver | `pending_approval -> denied`                                                                                                                        |
| `POST /actions/:id/cancel`                                   | approver | `staged` (or `pending_approval`) `-> cancelled`: the undo                                                                                           |
| `GET /kill-switch`                                           | both     | The API's kill switch                                                                                                                               |
| `POST /kill-switch {"on": true}`                             | both     | On: cancels every held action                                                                                                                       |
| `POST /kill-switch {"on": false}`                            | approver | Off: revives nothing                                                                                                                                |
| `POST /actions`                                              | gateway  | Decide and record a call                                                                                                                            |
| `POST /executions/claim`                                     | gateway  | Long-poll for due actions; each is handed out once, only to the gateway that proposed it, with how it came due (`via`: `approval` or `undo_window`) |
| `POST /actions/:id/result`                                   | gateway  | `executing -> done / failed`                                                                                                                        |
| `POST /actions/:id/withdraw`                                 | gateway  | Cancel a held proposal whose reply it lost (the agent was told it did not run)                                                                      |
| `POST /actions/cancel-held`                                  | gateway  | Its file kill switch went on                                                                                                                        |
| `POST /actions/replay`                                       | gateway  | What it decided while the API was unreachable                                                                                                       |
| `POST /policies/revisions`                                   | gateway  | Upload the config's policies and limits as a pending revision (no-op if unchanged)                                                                  |
| `GET /policies/effective`                                    | both     | The rules in force: confirmed, tightened by every pending revision (one per gateway)                                                                |
| `GET /policies/revisions`, `GET /policies/revisions/:id`     | approver | Revisions; one with what confirming it changes (`diff`, each item `now` or `on_confirm`)                                                            |
| `POST /policies/revisions/:id/confirm {"content_hash": ...}` | approver | Confirm exactly that content; also confirms the gateway that uploaded it                                                                            |
| `POST /policies/revisions/:id/reject`                        | approver | Dismiss a pending revision                                                                                                                          |
| `GET /gateways`, `POST /gateways/:id/confirm`                | approver | Gateways seen; confirmed ones share your limits                                                                                                     |
| `POST /gateways/:id/revoke`                                  | approver | Un-confirm a gateway: cancels its held actions, stops its due ones, and it falls back to unconfirmed rate limits and its own counters               |

Everything the gateway scope can do either records, runs what was already decided, or stops things: it cannot approve, deny, read actions or turn the kill switch off.

A move the lifecycle does not allow is a `409` with the current `status`. Every transition happens under the action's row lock, and approve, fire, claim and propose also take the settings row that the kill switch locks exclusively, so cancel vs. timer, approve vs. expiry and double execution cannot race (`apps/api/src/races.int.test.ts`).
