# The Consent Layer API

`apps/api` (NestJS, Postgres, BullMQ on Redis) decides every tool call the gateway sees, holds the ones that wait (approval or an undo window), runs the timers, and hands due actions back to the gateway to run. It follows the action lifecycle in [PLAN.md section 4](../PLAN.md#action-lifecycle-state-machine).

## Six keys, kept apart

| Key             | Who holds it                  | Where                                                                                                                                                                                                                 |
| --------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| data key        | the API only                  | a `chmod 600` file, default `~/.config/consent-layer/data.key` (`CONSENT_DATA_KEY_FILE`). Encrypts held actions' params                                                                                               |
| gateway secret  | the API and the gateway       | a `chmod 600` file outside the workspace, default `~/.config/consent-layer/service.key` (`CONSENT_SERVICE_SECRET_FILE` to move it). Gateway-scope tokens: propose, claim, report, kill switch **on**                  |
| approver secret | the API and you, only         | a `chmod 600` file outside the workspace, default `~/.config/consent-layer/approver.key` (`CONSENT_APPROVER_SECRET_FILE`). Approver-scope tokens: approve, deny, cancel, read, kill switch **off**                    |
| audit key       | the API only                  | a `chmod 600` file, default `~/.config/consent-layer/audit.key` (`CONSENT_AUDIT_KEY_FILE`). Signs audit checkpoints; never stored in the database                                                                     |
| session key     | the API only                  | a `chmod 600` file, default `~/.config/consent-layer/session.key` (`CONSENT_SESSION_SECRET_FILE`). Signs the approvals app's session cookies (Better Auth's secret)                                                   |
| forwarder key   | the API and the approvals app | a `chmod 600` file, default `~/.config/consent-layer/forwarder.key` (`CONSENT_FORWARDER_SECRET_FILE`). The app signs every request it forwards to the API with it, so the API can check the browser's host it reports |

None of them goes in the repo `.env`, in `consent.config.json` or anywhere else an agent can read. Every key file is a [protected path](./policies.md#protected-paths), so tools may not touch it. A key file that is not yours, or that others can read, is refused.

The approver secret, the audit key, the session key and the forwarder key are never read from the environment. The gateway secret and the data key are read from it only with `CONSENT_DEV_SECRETS_IN_ENV=1`, for development, with a warning. The gateway refuses to start if `CONSENT_APPROVER_SECRET` is in its environment.

All six are 32 random bytes, base64, and must differ. The API refuses to start if one is missing, malformed or weak. What this does and does not protect against: [threat model](./THREAT_MODEL.md).

## Credentials, kept the same way

The database URLs and the Redis password are `chmod 600` files in the same directory, under the same rules: refused if they are not yours or others can read them, protected paths for tools, and refused from the environment (`DATABASE_URL`, `MIGRATION_DATABASE_URL`, a password in `REDIS_URL`) unless `CONSENT_DEV_SECRETS_IN_ENV=1`, which logs a warning for each.

| File (default in `~/.config/consent-layer`) | Variable that moves it                | Read by                                                                              |
| ------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------ |
| `database.url`                              | `CONSENT_DATABASE_URL_FILE`           | the API: the runtime role                                                            |
| `migration-database.url`                    | `CONSENT_MIGRATION_DATABASE_URL_FILE` | the API: the migration role (missing: one role does both, warned)                    |
| `redis.password`                            | `CONSENT_REDIS_PASSWORD_FILE`         | the API, and `pnpm infra:up` (`requirepass`). Required: Redis without one is refused |
| `postgres.password`                         | (compose: `CONSENT_CONFIG_DIR`)       | `pnpm infra:up` only: the owner role's password                                      |
| `postgres-app.password`                     | (compose: `CONSENT_CONFIG_DIR`)       | `pnpm infra:up` only: the runtime role's password                                    |

**Your tool servers' tokens** go in the same directory, one file each under any plain name (`github.token`), and `consent.config.json` names them instead of holding them: `"env": { "GITHUB_PERSONAL_ACCESS_TOKEN": { "file": "github.token" } }`. The gateway reads each at startup under the same rules (refused if it is not yours, others can read it or it is empty; a protected path, like everything in the directory) and hands it to that server only ([Claude Desktop](./claude-desktop.md)).

`REDIS_URL` itself (where Redis is) stays in the environment. Without a password, any process on the machine could change the timers that release held actions. `pnpm infra:up` reads all three of its files from `CONSENT_CONFIG_DIR` (default `$XDG_CONFIG_HOME/consent-layer`, else `~/.config/consent-layer`). The repo `.env` holds only names, ports and origins.

## Two database roles

The API connects as a **runtime role** that owns nothing. It may read and write the lifecycle tables, but on `audit_events` and `audit_checkpoints` it has only `INSERT` and `SELECT`. Not being the owner, it cannot disable the triggers that refuse `UPDATE`, `DELETE` and `TRUNCATE` there (those stop even the owner). Migrations run as the **migration role**, the owner, from `MIGRATION_DATABASE_URL`. After migrating, the API grants the runtime role exactly those privileges.

- **Preferred: a unix socket with peer auth.** No password exists to leak: Postgres checks which OS user connects. Map your user to the two roles and nothing else, in `pg_hba.conf` (`local consent consent_app peer map=consent` and `local consent consent peer map=consent`) and `pg_ident.conf` (`consent <you> consent_app` and `consent <you> consent`), then `database.url` is `postgresql://consent_app@%2Frun%2Fpostgresql/consent` and `migration-database.url` is `postgresql://consent@%2Frun%2Fpostgresql/consent` (the socket directory, percent-encoded, as the host). The agent's OS user is not in the map, so it cannot connect however it reaches the socket. Keep Postgres off TCP (`listen_addresses = ''`), or require passwords there.
- With `pnpm infra:up` (TCP on loopback, for development): the first start of the Postgres volume creates the runtime role (`infra/postgres-init/10-runtime-role.sh`, `CONSENT_DB_APP_USER` from `.env`, its password from `postgres-app.password`). `database.url` uses that role, and `migration-database.url` uses `POSTGRES_USER` with `postgres.password`. A volume created before these files existed keeps the passwords it was created with: put those in the files.
- Elsewhere: `CREATE ROLE consent_app LOGIN PASSWORD '...'` as an admin, then point the two URL files at the two roles.
- Without `migration-database.url`, one role does both and the API warns at startup. That is for development only, because an owner could switch the triggers off.

## Run it

```bash
pnpm install && pnpm build
cp .env.example .env          # names, ports and origins only: no secrets
pnpm consent:setup            # step 1: the key directory and every key and credential file
pnpm infra:up                 # Postgres + Redis (docker compose), passwords from those files
set -a; . ./.env; set +a
node apps/api/dist/main.js    # applies migrations, listens on 127.0.0.1:3001
```

**Step 1, `pnpm consent:setup`,** creates the key directory (`chmod 700`, tightened if it exists) and each of the eleven files above that is missing, `chmod 600`, in the format its reader expects: the six keys (32 random bytes, base64), the three passwords (32 random bytes, hex, so no escaping in a URL or `redis.conf`), and the two database URLs built from the Postgres passwords and `POSTGRES_USER`, `CONSENT_DB_APP_USER`, `POSTGRES_DB` and `POSTGRES_PORT` (from the environment, then `.env`, as compose reads them). It honours `$XDG_CONFIG_HOME` and every `CONSENT_*_FILE`, as the API does; compose reads only `CONSENT_CONFIG_DIR` (then `$XDG_CONFIG_HOME`), so if you move the files, point that at the same directory. It prints paths, never values, and ends with `pnpm consent:doctor`.

- **It never overwrites a file.** An existing one is checked instead, as its reader checks it: a file that is not a regular file, not yours, readable or writable by others or empty, a malformed key, a URL that is not `postgres://`, or two files holding the same value is reported (with what to do) and left alone, and setup exits 1. `pnpm consent:setup --rotate <file name>` replaces one and says what else has to change. Every file is written whole, so a reader never sees half of one: to a temp file in the same directory, fsync'd, then linked to its name (a new file, which fails rather than replace one that appeared meanwhile) or renamed over it (a rotation). `data.key` and `audit.key` first ask you to type `rotate`, since held actions and signed checkpoints depend on the old key; any other answer, or no terminal, and nothing at all changes. What else has to change: restarts, and for a Postgres password, setting it in Postgres too (the volume keeps the old one). A URL holding the old password gets the new one; a socket URL is left alone.
- **A key directory that is not yours** (docker creates it, owned by root, when a file it mounts from it is missing) stops setup with the `chown` to run. **Temp files an interrupted setup left** in the key directory (its own names only, and only yours) are removed first.
- **A directory where a file should be** (docker creates one, owned by root, when a file it bind-mounts is missing) is reported. If it is empty, setup offers to remove it (`y`); with files in it, or without a terminal, it is never touched.
- **`pnpm infra:up` refuses to start** until `postgres.password`, `postgres-app.password` and `redis.password` are regular files where compose mounts them (`infra/check-secrets.sh` asks `docker compose config` for the paths, so `.env` and the environment are read by compose itself). For each one missing it names the path it checked and where `pnpm consent:setup` writes that file; if the two differ (a `CONSENT_CONFIG_DIR` pointing elsewhere, a relative `XDG_CONFIG_HOME`), it says so.

Coming from an older `.env` with `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `CONSENT_DATA_KEY`, `POSTGRES_PASSWORD` and `CONSENT_DB_APP_PASSWORD` in it: write the two URLs to `database.url` and `migration-database.url` and the data key to `data.key`, delete those lines, then run `pnpm consent:setup`. It takes each missing Postgres password from its URL, so the files match what the volume was created with, and adds a Redis password (`pnpm infra:down && pnpm infra:up` applies it; Redis keeps its data).

| Variable                              | Default                                          | Meaning                                                                 |
| ------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------- |
| `REDIS_URL`                           | required                                         | Where Redis is (BullMQ timers), without its password                    |
| `CONSENT_DATABASE_URL_FILE`           | `~/.config/consent-layer/database.url`           | The runtime role's URL                                                  |
| `CONSENT_MIGRATION_DATABASE_URL_FILE` | `~/.config/consent-layer/migration-database.url` | The migration role's URL (missing: one role does both, dev only)        |
| `CONSENT_REDIS_PASSWORD_FILE`         | `~/.config/consent-layer/redis.password`         | Redis's password (required)                                             |
| `CONSENT_DATA_KEY_FILE`               | `~/.config/consent-layer/data.key`               | Encrypts held actions' params                                           |
| `CONSENT_SERVICE_SECRET_FILE`         | `~/.config/consent-layer/service.key`            | Gateway secret file                                                     |
| `CONSENT_APPROVER_SECRET_FILE`        | `~/.config/consent-layer/approver.key`           | Approver secret file                                                    |
| `CONSENT_AUDIT_KEY_FILE`              | `~/.config/consent-layer/audit.key`              | Audit key file                                                          |
| `CONSENT_AUDIT_ANCHOR_FILE`           | `~/.config/consent-layer/audit-checkpoints.log`  | Every checkpoint is also appended here                                  |
| `CONSENT_SESSION_SECRET_FILE`         | `~/.config/consent-layer/session.key`            | Session key file                                                        |
| `CONSENT_FORWARDER_SECRET_FILE`       | `~/.config/consent-layer/forwarder.key`          | Forwarder key file (the API and the approvals app)                      |
| `CONSENT_WEB_ORIGINS`                 | `http://localhost:3000`                          | Where the approvals app is served (comma-separated, one hostname)       |
| `CONSENT_BROWSER_APPROVALS`           | `off`                                            | `on`: step-up operations from a browser session (warned and audited)    |
| `API_HOST`, `API_PORT`                | `127.0.0.1`, `3001`                              | Loopback only by default: these endpoints approve actions               |
| `ASK_EXPIRY_SEC`                      | `3600`                                           | An unanswered ASK expires after this                                    |
| `EXECUTION_LEASE_SEC`                 | `600`                                            | A due action a gateway has not reported on within this is marked failed |

`$XDG_CONFIG_HOME` is honoured for every key and credential file when it is a non-empty absolute path, as the XDG spec says; an empty or relative one is ignored (`~/.config` is used).

## What it stores

One `actions` row per tool call: who asked, the action, the decision and its reason, the status, and the **redacted** params (`params_preview`). The real params of a held action are stored only encrypted (AES-256-GCM, random 96-bit nonce, the action id bound as associated data, `key_version` for rotation) and deleted as soon as the action reaches `done`, `failed`, `cancelled`, `denied` or `expired`. A sweep every minute also catches anything a lost timer missed. Params and ciphertext are never logged.

## Signing in to the approvals app

The approvals app signs you in with a **passkey** (Touch ID, Windows Hello, a phone, a security key or a password manager), through [Better Auth](https://better-auth.com) running inside the API. There is one user, you, and no sign-up.

**Adding a passkey takes the approver key, and your yes in the terminal.** From your own shell (never one an agent controls), and open the link in a browser profile no agent controls (not one Claude in Chrome, Playwright or another automation tool drives):

```bash
pnpm consent:enroll            # prints http://localhost:3000/enroll#<code> (once, 10 minutes, one use), then waits
pnpm consent:enroll --reset    # a lost or stolen device: type "reset", then every passkey and session is removed first
pnpm consent:passkeys list     # every passkey: active or WAITING, provider, AAGUID, when it was added
pnpm consent:passkeys revoke <id>   # removes one passkey and ends every session
```

A new passkey is **inactive**: it cannot sign in or confirm anything. `consent:enroll` waits until the browser has added it, prints when it was added and what it says it is (its AAGUID and, for a few well-known providers, a name), and asks `Activate this passkey? [y/N]`. Only `y` activates it; anything else deletes it. For an authenticator it does not recognise (no AAGUID, or one not in its table) it prints a loud warning ("Unknown authenticator. If you didn't just see your OS biometric/security-key prompt, answer N") and asks you to type `activate` instead; `y` then deletes it. It always reminds you that you should have just approved with your own device. Unanswered, it is deleted by the minute sweep after ten minutes; Ctrl-C (while waiting or at the question) or EOF at the question stops with exit code 130 and leaves it to that sweep. Whoever controls the browser you open the link in could make that passkey instead of you (a CDP virtual authenticator answers silently), and an authenticator reports its own AAGUID, so it can claim to be anything: say yes only if you just made exactly this passkey yourself, and no if your browser said the link was used or had expired. **This check cannot catch a swap:** an agent that controls that browser can let your real prompt run and send its own key with your authenticator's details, and the terminal then shows exactly what you expect ([threat model](./THREAT_MODEL.md)). Open the link only in a browser profile no agent controls; enrolment on your phone is milestone P2.1b2b. Registration never opens a session; sign in once it is active. A registration whose `transports` are not WebAuthn's own (`ble`, `cable`, `hybrid`, `internal`, `nfc`, `smart-card`, `usb`; at most seven) is refused with `400` before the passkey exists. A passkey whose credential id is already stored, or was ever claimed by another enrolment, is refused (`401`), so the terminal only ever reports the passkey its own link added.

The enrolment page removes the code from the address bar once it has loaded (it keeps it in memory only), but the browser's history can keep the full link: the code is used up by the first press and lasts 10 minutes, so a copy found later is worthless. Enrolment by a pasted code instead of a link is in the backlog.

The CLI signs an approver token and calls `POST /enrollments`. The enrolment page trades the link's code for a handle valid five minutes (`POST /enrollments/redeem {"code"}`, which spends the code) and the passkey ceremony carries only the handle: Better Auth sends its `context` in a query string and keeps it in plain text until the ceremony ends, so the code never goes there. Codes, handles and tokens are redacted from the API's logs, Better Auth's included (its errors are logged by the API, first line only). Every new passkey needs such a code, even from a browser that is already signed in, and your yes in the terminal before it counts. `CONSENT_API_URL` tells the CLI where the API is (default `http://127.0.0.1:3001`). Everything the CLIs print that came from the API or an authenticator (provider, AAGUID, transports, ids, error messages) goes through core's `forTerminal()`: no escape sequence, control character or bidi override reaches your terminal, and a field is cut at 200 characters.

**A session is the approver, with limits.** The session cookie (`__Secure-consent.session_token`: `HttpOnly`, `Secure`, `SameSite=Lax`, no `Domain`, 7 days from sign-in and never extended by use) is accepted on approver routes only, never on the gateway's, and never on `POST /enrollments`. A request that changes something also needs an `Origin` from `CONSENT_WEB_ORIGINS`, `Sec-Fetch-Site: same-origin` when the browser sends it, and the header `x-consent-csrf: 1`. Cookies are not separated by port: the browser sends this one to every `localhost` server you visit (`localhost:5173`, `localhost:8080`, ...), not only to the app and the API. Don't open pages from local servers you don't trust in the browser profile you approve in; a cookie taken that way still cannot loosen anything.

**Loosening needs a fresh passkey tap (step-up).** Anything whose result can loosen something needs, when done with a session, a proof made for exactly that operation: approving, turning the kill switch off, confirming a policy revision or a gateway, rejecting a pending revision (its denies and limits apply at once, so dismissing it drops them and brings back any delay it removed) and revoking a gateway (it then gets limit counters of its own instead of sharing yours):

1. `POST /step-up {"op": "approve", "target": "<action id>"}` returns `{id, options}`: a WebAuthn challenge for your passkeys, user verification required. `op` is one of `approve`, `kill_switch_off` (target `kill-switch`), `confirm_revision` (also send that revision's `content_hash`), `confirm_gateway`, `reject_revision` and `revoke_gateway`.
2. Answer it with the passkey (`navigator.credentials.get`) and send the result with the operation: `POST /actions/<id>/approve {"step_up": {"id": "...", "response": {...}}}`.

**Browser approvals are off by default.** A step-up proves you tapped, not what you meant: the passkey prompt names no action, so an agent that controls the browser you approve in (CDP, Playwright, an extension) can show you one action and send your tap's proof for another, and one that drove the enrolment page can keep a passkey of its own ([threat model](./THREAT_MODEL.md)). So by default (`CONSENT_BROWSER_APPROVALS=off`) every session, however it was opened (the app, curl, any client), gets `403` on every step-up operation and on `POST /step-up`, even with a valid proof; sessions keep reads and tightening, and you approve from your own terminal (`pnpm consent:approve <id>`, [above](#from-your-terminal)). `CONSENT_BROWSER_APPROVALS=on` turns browser approvals on: the API logs a warning at startup and records `settings.browser_approvals` in the audit log every time it starts that way. Turn it on only if no agent can drive the browser profile you approve in. You approve in the terminal ([above](#from-your-terminal)); a paired phone is milestone P2.1b2b, which removes this setting.

A challenge works once, for two minutes, only in the session that asked for it, and only for its operation and target. The first attempt uses it up, right or wrong. A session may ask for ten challenges a minute; past that it gets `429`, and nothing is created or dropped. Within that budget it keeps its five newest unanswered challenges; asking for a sixth drops the oldest. A correct proof is never refused. Failed proofs are counted per session: the first ten a minute are recorded one by one (`auth.step_up.failed`), the rest get `429` and one `auth.step_up.failures` summary. The budget only bounds how many rows asking can write; it does not protect your ability to confirm. An agent sharing your session can keep you from confirming there (availability only; it can never forge a confirmation). Use a session or browser profile it doesn't control, or the terminal (`pnpm consent:approve`). Eviction is per session: no other session's asking drops your challenge. The minute sweep deletes used and expired challenges. Only reads, denying, cancelling and turning the kill switch on need just the session. Every approver route says which it is (`@Effect("none")`, `@Effect("tightens")` or `@StepUp`); a route that says neither is refused to sessions, and `session-routes.int.test.ts` runs every route a session can call without a proof and checks that the rules in force, the confirmed gateways, the kill switch and held actions never loosen. The audit log records how every approver action was authorised: `via: "passkey"` with a short hash of the passkey's id, `via: "session"` (a session without a proof: reads and tightening only) or `via: "token"` (the approver key).

**What else is hardened.** The API answers only requests whose `Host` is a loopback name or the approvals app's hostname (DNS rebinding gets `421`). Only the Better Auth endpoints the app uses exist: the passkey ceremonies, `get-session` and `sign-out`. Everything else under `/auth` is a 404. Bodies sent to `/auth` are limited to 100 KB, and must carry a `Content-Length`. Better Auth's own rate limiter is off: it keys on the client's IP, which here is always `127.0.0.1` (one bucket anyone local could fill and lock you out with) unless it reads `X-Forwarded-For`, which anyone can forge. On one machine a trusted forwarder cannot be told apart by its address, so the approvals app authenticates itself: it sends each request it forwards with a one-minute token signed with the forwarder key (`x-consent-forwarder`). A request with a token that does not verify gets `401` (`Invalid forwarder token`: after rotating `forwarder.key`, restart the API and the app). With a valid one, the API checks the browser's own host (`x-forwarded-host`, which the app's proxy sets) against `CONSENT_WEB_ORIGINS` (`421` otherwise). That is the only forwarded header it reads: every `X-Forwarded-*`, `Forwarded` and `X-Real-IP` header is removed before anything else (Better Auth included) sees the request, verified or not, and nothing is keyed by address. Failed sign-ins are counted per passkey instead and recorded as one `auth.sign_in.failures` summary a minute; a correct sign-in always works. Starting a sign-in needs no session and writes a challenge row, so only the app's own page may: `GET /auth/passkey/generate-authenticate-options` needs `Sec-Fetch-Site: same-origin` when the browser sends it, an `Origin` from `CONSENT_WEB_ORIGINS` when one is sent, and at least one of the two (`403` otherwise), so another web page (an `<img>`, a `fetch`) cannot reach it; the approvals app passes both headers through. Better Auth keeps at most 100 passkey challenges at once, table-wide: starting a ceremony deletes the oldest past that, so a flood from a local process can cost an unfinished sign-in or enrolment a retry, but cannot grow the table. Unfinished passkey ceremonies are deleted by the minute sweep. Every response is `Cache-Control: no-store`. Better Auth's telemetry is off, and the API refuses to start with `BETTER_AUTH_TELEMETRY` set. A passkey is bound to one hostname, so all of `CONSENT_WEB_ORIGINS` must share one, and it cannot be an IP address: open the app as `localhost`, not `127.0.0.1`.

## The approvals app

```bash
set -a; . ./.env; set +a
pnpm --filter @consent-layer/web start   # listens on 127.0.0.1:3000; open http://localhost:3000
```

**What it does.** Sign in with a passkey, add one with a link from `pnpm consent:enroll` (the page then tells you to go back to the terminal and type `activate`), see the kill switch, turn it on ("Stop everything", which also cancels what is waiting), and sign out. It never turns the kill switch off and never approves: the bar shows `pnpm consent:kill-switch off` with a copy button, and the home page `pnpm consent:approve`. The inbox and timeline (view, deny, cancel) are milestone P2.1c. Without a session every page sends you to sign in; the API decides what a session may do, the app only keeps the screens tidy.

**What it reads.** `CONSENT_API_URL` (default `http://127.0.0.1:3001`; only `http://127.0.0.1:<port>`, no path), `CONSENT_WEB_ORIGINS` (the hosts it answers, as the API reads it) and the forwarder key (`CONSENT_FORWARDER_SECRET_FILE`, default `~/.config/consent-layer/forwarder.key`). It holds no other secret. `CONSENT_FORWARDER_SECRET` in its environment is refused. If any of these is missing or wrong, every request gets `503` with `The approvals app is not configured. Run pnpm consent:doctor.` and nothing more (that answer goes to any client, so it never names a file); the reason is in the app's log, for example `forwarder.key is missing. Run pnpm consent:setup.`

**How it forwards.** Its `proxy.ts` sends `/api/<path>` to the API as `/<path>`, setting only the path and query on the API's own address, so no path can send a request elsewhere (`400 Bad path` otherwise). A body must carry a `Content-Length` (`411`) and be at most 128 KB (`413`). The API receives exactly these headers and no others:

- from the browser, when it sent them: `accept`, `content-length`, `content-type`, `cookie`, `origin`, `sec-fetch-site`, `user-agent`, `x-consent-csrf`;
- from the app: `host` (the API's own address), `x-forwarded-host` (the browser's `Host`, already checked against `CONSENT_WEB_ORIGINS`), a new one-minute forwarder token in `x-consent-forwarder` (one the client sent is replaced) and `connection`;
- the app's own security headers (`cache-control`, `x-frame-options`, `x-content-type-options`, `referrer-policy`, `cross-origin-opener-policy`, `cross-origin-resource-policy`, `permissions-policy`, and `strict-transport-security` over https): Next copies the proxy's response headers onto the request it forwards. The API ignores them.

Never `Authorization`, so through the app the API sees a session or nothing, and never `X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `Referer` or any other header a client sends. The API uses `x-forwarded-host` for one thing: a request whose host is not an origin of the app gets `421`. It then removes that header with every other forwarded one; nothing else reads it.

**Which paths skip the proxy.** Paths that start with `/_next/static` (the build's public files, which never change; Next serves them with its own long-lived cache headers) or `/_next/image` (Next's image optimizer, which the app turns off with `images.unoptimized`, so it answers `404`). They get no Host check and none of the headers below. Every other path, pages and `/api/*`, goes through `proxy.ts`.

**What every response carries.** A request whose `Host` is not in `CONSENT_WEB_ORIGINS` gets `421`. Pages get a Content Security Policy with a fresh nonce per request (`default-src 'self'; script-src 'nonce-…' 'strict-dynamic'; style-src 'self' 'nonce-…'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`, and `upgrade-insecure-requests` over https); a nonce or CSP header sent by the client is dropped first. Every response through the proxy also gets `Cache-Control: no-store`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, a `Permissions-Policy` that allows only passkeys and the clipboard to the app itself, and HSTS over https. Fonts are the system's and icons are the app's own files: no CDN, no third-party script. Messages from the API are shown as plain text, at most 300 characters.

## From your terminal

The terminal is the trusted display: it is where you approve, and where anything else that loosens is done. The desktop browser views and tightens only (see [the threat model](./THREAT_MODEL.md)). Run these from your own shell, never one an agent controls; each call signs a one-minute token with the approver key (`CONSENT_APPROVER_SECRET_FILE`), never a browser session, and the audit log records `via: "token"`. `CONSENT_API_URL` says where the API is (default `http://127.0.0.1:3001`). Build first (`pnpm build`).

```bash
pnpm consent:approve                  # what is waiting for approval (200 at a time; --after <id> for more)
pnpm consent:approve <id> [--full]    # every param, decrypted, then: type "approve"
pnpm consent:deny <id> [--full]       # every param, decrypted, then: type "deny"
pnpm consent:kill-switch [status|on|off]   # on asks nothing; off: type "off"
pnpm consent:revisions                # policy revisions
pnpm consent:revisions <id>           # its rules, and what confirming it changes, item by item
pnpm consent:revisions <id> confirm   # type "confirm"; sends the content hash it showed
pnpm consent:revisions <id> reject    # type "reject"
pnpm consent:gateways                 # gateways seen
pnpm consent:gateways <id> confirm|revoke   # type "confirm" or "revoke"
pnpm consent:doctor                   # checks the recommended setup (modes, .env, Redis, tool servers)
```

**What it shows** is the action, its server and tool, the agent, the status and when it expires, the risk in words, who asked (you, the agent, or content the agent read, with the detail), the reason, the rule and the decision, then **every param of the held action**, decrypted by the API (`GET /actions/:id/params`, approver key only), whatever its manifest lists: the command a shell tool would run, the text a write puts on disk, the body of an email. Nothing is redacted there except credentials in a known format (GitHub `ghp_`/`github_pat_` tokens, `sk-` keys, AWS `AKIA`/`ASIA` ids, Slack `xox?-` tokens, PEM private keys), shown as their kind and length (`[secret: ghp_… 40 chars]`); assignments, passwords and long tokens of other kinds are shown as they are, since hiding them would hide what runs. A value with line breaks is shown line by line. Values and lines are cut at 400 characters and the view at 200 lines, and it says so; `--full` (`pnpm consent:approve <id> --full`) cuts nothing. A write to a secrets file (`.env*`, keys, `.npmrc`, `.netrc`, `~/.ssh/...`, ...) is shown in full under a warning banner: approving it blind would be worse. Everything printed goes through core's `forTerminal()`, so no escape sequence, control character or bidi override reaches your terminal. Anything outside plain ASCII also gets a line spelling it out as code points (`p<U+0430>ypal.com`), including a line break (`<U+000A>`) and a `⏎` or `…` typed into a value, so a look-alike address, or text made to look cut, stands out. Only an action that has already ended (its params gone) falls back to the redacted preview the actions table keeps.

**Confirming** means typing the operation's word (`approve`, `deny`, `off`, `confirm`, `reject` or `revoke`; case and spaces around it do not matter). Anything else, or stdin that is not a terminal (piped input), sends nothing. If the action expired, was decided elsewhere, or the kill switch went on while you were reading, the API refuses and the CLI says why: nothing changed, exit code 1. Exit code 2 is a usage error (an id that is not one). Ctrl-C at any point, and EOF (Ctrl-D) at a question, stops the run with exit code 130; if a request was already on its way it says so (it may have gone through). A request the API does not answer within 30 seconds fails the same way. Every line the CLI prints goes through `forTerminal()` twice: each field with its own length cap, then the whole line. `consent:revisions <id>` prints the revision's own policies and limits, then works out what confirming it changes itself, from the revision and the confirmed one (`GET /policies/effective` names it), never from the API's `diff`. A revision whose content does not match its `content_hash` is neither shown nor confirmed, and neither is anything when the confirmed revision does not match its own.

**The typed word is not a barrier against code running as you.** It stops accidents and piped input. A program can fake a terminal (a pty, `script`, `expect`) and type the word, and code running as your user can read the approver key and sign tokens without the CLI. [Protected commands](./policies.md#protected-commands) refuse tool calls that literally run these CLIs or name the key files, and catch literal mentions only. Run agents as another OS user or in a container ([recommended setup](./THREAT_MODEL.md#recommended-setup)).

## Endpoints

Everything but the routes marked `none` (`GET /health`, `POST /enrollments/redeem` with a code, and Better Auth's passkey ceremonies, which need an enrolment handle or a passkey) needs `Authorization: Bearer <token>` of the right scope, or the approvals app's session where the table says so: a valid token of the other scope gets `403`, anything else `401`. Tokens live one minute. For approving, use [the CLI](#from-your-terminal); scripts can still mint an approver token by hand, from a shell the agent does not control:

```bash
TOKEN=$(node -e 'import("./packages/core/dist/index.js").then(m => console.log(m.signServiceToken(m.readKeyFile("approver", m.approverSecretFile()), "approver")))')
curl -s -H "authorization: Bearer $TOKEN" 'http://127.0.0.1:3001/actions?status=pending_approval'
curl -s -X POST -H "authorization: Bearer $TOKEN" http://127.0.0.1:3001/actions/<id>/approve
```

| Endpoint                                                        | Scope               | For                                                                                                                                                 |
| --------------------------------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                                                   | none                | 200 while Postgres answers, else 503                                                                                                                |
| `GET /actions?status=&agent=&limit=&after=`, `GET /actions/:id` | approver            | Read actions (never params), newest first; `agent` is an exact match; `after` is the last id of the previous page                                   |
| `GET /agents`                                                   | approver            | Every agent that has an action, sorted: `{"agents": [the first 200], "truncated": true if there are more}`; the approvals app's filter              |
| `GET /actions/:id/params`                                       | approver token only | A held action's params, decrypted: every one, only known credential formats masked, with the secrets files it writes (`held: false` once it ended)  |
| `POST /actions/:id/approve`                                     | approver            | `pending_approval -> executing`; refused once expired or while the kill switch is on                                                                |
| `POST /actions/:id/deny`                                        | approver            | `pending_approval -> denied`                                                                                                                        |
| `POST /actions/:id/cancel`                                      | approver            | `staged` (or `pending_approval`) `-> cancelled`: the undo                                                                                           |
| `GET /kill-switch`                                              | both                | The API's kill switch                                                                                                                               |
| `POST /kill-switch {"on": true}`                                | both                | On: cancels every held action                                                                                                                       |
| `POST /kill-switch {"on": false}`                               | approver            | Off: revives nothing                                                                                                                                |
| `POST /actions`                                                 | gateway             | Decide and record a call. `hold_for_review` (the gateway's own rules could not read a value) turns ALLOW or DELAY into ASK; it never loosens        |
| `POST /executions/claim`                                        | gateway             | Long-poll for due actions; each is handed out once, only to the gateway that proposed it, with how it came due (`via`: `approval` or `undo_window`) |
| `POST /actions/:id/result`                                      | gateway             | `executing -> done / failed`                                                                                                                        |
| `POST /actions/:id/withdraw {"reason"?}`                        | gateway             | Cancel a held proposal it will not run (the agent was told so): `lost_reply` (default), `not_recorded` or `local_deny`; the reason is recorded      |
| `POST /actions/cancel-held`                                     | gateway             | Its file kill switch went on                                                                                                                        |
| `POST /actions/replay`                                          | gateway             | What it decided while the API was unreachable                                                                                                       |
| `POST /policies/revisions`                                      | gateway             | Upload the config's policies and limits as a pending revision (no-op if unchanged)                                                                  |
| `GET /policies/effective`                                       | both                | The rules in force: confirmed, tightened by every pending revision (one per gateway)                                                                |
| `GET /policies/revisions`, `GET /policies/revisions/:id`        | approver            | Revisions; one with what confirming it changes (`diff`, each item `now` or `on_confirm`)                                                            |
| `POST /policies/revisions/:id/confirm {"content_hash": ...}`    | approver            | Confirm exactly that content; also confirms the gateway that uploaded it                                                                            |
| `POST /policies/revisions/:id/reject`                           | approver            | Dismiss a pending revision                                                                                                                          |
| `GET /gateways`, `POST /gateways/:id/confirm`                   | approver            | Gateways seen; confirmed ones share your limits                                                                                                     |
| `POST /gateways/:id/revoke`                                     | approver            | Un-confirm a gateway: cancels its held actions, stops its due ones, and it falls back to unconfirmed rate limits and its own counters               |
| `GET /audit?agent=&from=&to=&after=&limit=`                     | approver            | The audit log, oldest first; `next_after` is the cursor for the next page                                                                           |
| `GET /audit/verify`                                             | approver            | Recompute the hash chain and check the signed checkpoints                                                                                           |
| `POST /enrollments`, `POST /enrollments/reset`                  | approver token only | A one-time passkey enrolment link; reset removes every passkey and session                                                                          |
| `POST /enrollments/redeem {"code"}`                             | none                | Trades an enrolment code (once) for a handle valid five minutes, which the passkey ceremony carries                                                 |
| `GET /enrollments/:id`                                          | approver token only | What `consent:enroll` polls: `waiting`, `registered` (with the new passkey), `active`, `removed`, `expired` or `void`                               |
| `POST /enrollments/:id/activate`, `.../discard`                 | approver token only | The terminal's answer: activate the link's new passkey (within ten minutes) or delete it                                                            |
| `GET /passkeys`, `POST /passkeys/:id/revoke`                    | approver token only | List passkeys; revoke one (and end every session)                                                                                                   |
| `POST /step-up {op, target, content_hash?}`                     | session only        | A passkey challenge for one loosening operation                                                                                                     |
| `/auth/passkey/*`, `/auth/get-session`, `/auth/sign-out`        | none / session      | Better Auth: passkey registration (with an enrolment code) and sign-in, the current session, sign-out                                               |

Approver routes accept the approvals app's session too (with the CSRF checks above). Approving, `kill-switch` off, confirming or rejecting a revision and confirming or revoking a gateway also need a step-up proof when called with a session.

Everything the gateway scope can do either records, runs what was already decided, or stops things: it cannot approve, deny, read actions or turn the kill switch off.

A move the lifecycle does not allow is a `409` with the current `status`. Every transition happens under the action's row lock, and approve, fire, claim and propose also take the settings row that the kill switch locks exclusively, so cancel vs. timer, approve vs. expiry and double execution cannot race (`apps/api/src/races.int.test.ts`).

## The audit log

Every change is recorded in the same transaction that makes it, so nothing changes without its record. That covers each action's proposal (with the decision), every status change, claims and results, the kill switch, policy revisions, gateway confirmations and revocations, and offline replays. Each event says who did it (`actor`: `agent`, `user`, or `system` for timers), which action and agent it concerns, and a redacted summary (`payload`): the parameter preview, never params or bodies. Offline replays keep their original times and are marked `source: "offline_replay"`.

**The chain.** Events form one chain:

- `hash = sha256(prev_hash + JCS(event))`, where JCS is RFC 8785, the canonical JSON;
- `seq` runs 1, 2, 3 with no gaps;
- appends are serialised by a Postgres advisory lock, so concurrent writers cannot fork the chain.

**Checkpoints.** Every 100 events, or 5 minutes after the last checkpoint if the head has moved, the API stores `HMAC(audit key, seq + head hash)`. The key is never in the database.

`GET /audit/verify` recomputes the chain from the genesis hash and checks every checkpoint. It reports:

- **edits, deletions and reordering**, as the first broken link;
- **truncation**: the chain ends before a signed checkpoint;
- **whole-chain rewrites**: a signed head no longer matches, a checkpoint signature is not the audit key's, or checkpoints are missing.

**The anchor file.** Every checkpoint is also appended, after it commits, to `~/.config/consent-layer/audit-checkpoints.log` (`CONSENT_AUDIT_ANCHOR_FILE`). The file is opened for append only, created `chmod 600`, and is a protected path. `verify` compares it with the database. A checkpoint in the file but missing from the database is reported as truncation: someone deleted the newest events together with their checkpoints. A file line not signed with the audit key is reported too.

**Rate-limited proposals** are recorded as one `proposal.rate_limited` summary per gateway id per minute, with a count and the first and last time. At most 20 ids get their own summary each minute; the rest share one `proposal.rate_limited.others` summary. A flood cannot flood the log. Duplicate proposals are not recorded.

**Limits.** The anchor file lives on the same machine. Someone with a shell as your user could edit it along with the database, and only a remote anchor (checkpoints sent to the approver, or published) would catch that. That is in the backlog.
