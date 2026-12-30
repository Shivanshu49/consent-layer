import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
} from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  ABORTED_EXIT,
  consentCommand,
  readSecretFile,
} from "@consent-layer/core";
import { z } from "zod";
import {
  findEngines,
  StackError,
  TITLE,
  type Engine,
  type Found,
  type Kind,
} from "./engine.js";

import type { Password } from "./rotate.js";
import { keyFiles, type Settings } from "./settings.js";

export const SERVICES = ["postgres", "redis", "api", "web"] as const;
export type Service = (typeof SERVICES)[number];
export const NAMES: Record<Service, string> = {
  postgres: "Postgres",
  redis: "Redis",
  api: "the API",
  web: "the approvals app",
};

/**
 * packages/cli/stack.json, which build.ts writes into the package. Nothing that runs can change it:
 * whoever picks the image gets your keys. The volumes are `<name>_pgdata` and `<name>_redisdata`.
 */
export interface Stack {
  name: string;
  images: Record<Service, string | null>;
}

/**
 * Postgres and Redis are called what the compose file of v0.1.0 calls them. An engine allows a name
 * only once, so while ours exist, `pnpm infra:up` in an old checkout fails and cannot start a second
 * server on the same volume. Never change these two names.
 */
export const containerName = (stack: Pick<Stack, "name">, name: string) =>
  `${stack.name}-${name}${name === "postgres" || name === "redis" ? "-1" : ""}`;

/**
 * What compose calls them with COMPOSE_COMPATIBILITY=true, and podman-compose always. `up` makes
 * containers with these names too, which never start, for the same reason.
 */
export const reservedNames = (stack: Pick<Stack, "name">) =>
  ["postgres", "redis"].map((name) => `${stack.name}_${name}_1`);
/**
 * Our Postgres is started with this, and v0.1.0's is not. Postgres writes its options into the
 * volume at each start, so the volume says whether the last server on it was ours.
 */
export const OUR_POSTGRES = "cluster_name=consent-layer";

export const MARK = "consent-layer.stack";
export const CONFIG = "consent-layer.config";
export const PORT = "consent-layer.port";
export const MADE_BY = "consent-layer.made-by";
export const AUDIT_LOG = "audit-checkpoints.log";
export const PG_DATA = "pgdata";
export const REDIS_DATA = "redisdata";
export const DATA = [PG_DATA, REDIS_DATA] as const;
/** In the key directory while `delete-data` deletes: it has begun, and did not end. */
export const DELETION = "delete-data.json";
export const deletionBegan = (keys: string) => existsSync(join(keys, DELETION));

/** Your chat bots and the login of your organisation, if you have any. The API gets them like key files. */
export const YOURS = ["chat.json", "sso.json"] as const;

/** The key files each container gets, one mount each. Never approver.key. */
const MOUNTS: Record<Service | "migrate", readonly string[]> = {
  postgres: ["postgres.password"],
  redis: ["redis.password"],
  // The only container with the owner's URL. It ends before the API starts.
  migrate: ["migration-database.url", "database.url"],
  api: [
    "approver.pub",
    "audit.key",
    "data.key",
    "database.url",
    "forwarder.key",
    "redis.password",
    "service.key",
    "session.key",
    "vapid.key",
    AUDIT_LOG,
  ],
  web: ["forwarder.key"],
};

export const mountsOf = (
  name: Service | "migrate",
  { files }: Pick<Plan, "files">,
): readonly string[] =>
  name === "api"
    ? [...MOUNTS.api, ...YOURS.filter((file) => files[file])]
    : MOUNTS[name];
/** Every file that some container gets. */
export const mountedFiles = (plan: Pick<Plan, "files">) => [
  ...new Set([...Object.values(MOUNTS).flat(), ...mountsOf("api", plan)]),
];

export interface Plan {
  stack: { name: string; images: Record<Service, string> };
  kind: Kind;
  uid: number;
  gid: number;
  apiPort: number;
  webOrigins: string[];
  /** Where each key file is, by its name, the audit checkpoint log, and those of YOURS that are there. */
  files: Record<string, string>;
  database: { owner: string; name: string };
  /** The installed command, if it is not at its usual place. */
  hostCommand?: string;
}

/** The app is published where its localhost origin says, else (a phone's https origin) on 3000. */
export function webPort(origins: readonly string[]): number {
  const local = origins.find((origin) => origin.startsWith("http://"));
  return local ? Number(new URL(local).port || 80) : 3000;
}

export const bind = (plan: Plan, src: string, dst: string, writable = false) =>
  `--mount=type=bind,src=${src},dst=${dst}${writable ? "" : ",readonly"}${
    plan.kind === "podman" ? ",relabel=shared" : ""
  }`;

/** Engines copy your proxy settings into containers, and those can hold a password. */
export const withoutProxy = (kind: Kind) =>
  kind === "podman"
    ? ["--http-proxy=false"]
    : ["http_proxy", "https_proxy", "ftp_proxy", "all_proxy", "no_proxy"]
        .flatMap((name) => [name, name.toUpperCase()])
        .map((name) => `--env=${name}=`);

/** What our own images get: your user id, nothing writable and no capabilities. */
export const confined = ({ kind, uid, gid }: Plan) => [
  `--user=${uid}:${gid}`,
  "--read-only",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  ...(kind === "podman"
    ? // Podman's --read-only alone leaves a writable /tmp and /run.
      ["--userns=keep-id", "--read-only-tmpfs=false"]
    : []),
];

/** The arguments of `run` for one container, its image, and the command in it. */
export function container(
  name: Service | "migrate",
  plan: Plan,
): { args: string[]; image: string; command: string[] } {
  const { stack, kind, files, database } = plan;
  const ours = name === "api" || name === "web" || name === "migrate";
  const env: Record<string, string> = {
    postgres: {
      POSTGRES_USER: database.owner,
      POSTGRES_DB: database.name,
      POSTGRES_PASSWORD_FILE: "/run/secrets/postgres.password",
    },
    redis: {},
    migrate: {},
    api: {
      REDIS_URL: "redis://consent-layer-redis:6379",
      CONSENT_WEB_ORIGINS: plan.webOrigins.join(","),
    },
    web: {
      CONSENT_API_URL: "http://consent-layer-api:3001",
      CONSENT_WEB_ORIGINS: plan.webOrigins.join(","),
    },
  }[name];
  if (ours && plan.hostCommand) env.CONSENT_HOST_COMMAND = plan.hostCommand;
  const command = {
    postgres: ["-c", OUR_POSTGRES],
    // The password goes in on stdin, not on the command line. `exec` makes Redis process 1, which
    // gets the signal to stop; a shell there would ignore it.
    redis: [
      "sh",
      "-c",
      "exec docker-entrypoint.sh redis-server --maxmemory-policy noeviction --appendonly yes - <<EOF\nrequirepass $(cat /run/secrets/redis.password)\nEOF",
    ],
    migrate: ["dist/consent-migrate.mjs"],
    api: [],
    web: [],
  }[name];
  const data = {
    postgres: [PG_DATA, "/var/lib/postgresql/data"],
    redis: [REDIS_DATA, "/data"],
  }[name as string];
  const published = {
    api: [plan.apiPort, 3001],
    web: [webPort(plan.webOrigins), 3000],
  }[name as string];
  return {
    args: [
      `--name=${containerName(stack, name)}`,
      `--label=${MARK}=${stack.name}`,
      `--network=${stack.name}`,
      // The fixed names in our images, whatever the stack is called.
      `--network-alias=consent-layer-${name}`,
      "--pull=never",
      ...(name === "migrate" ? ["--rm"] : ["--restart=unless-stopped"]),
      // Docker's default log grows without a limit.
      ...(kind === "docker" ? ["--log-driver=local"] : []),
      ...(ours ? confined(plan) : ["--security-opt=no-new-privileges"]),
      ...withoutProxy(kind),
      ...(published
        ? [
            `--publish=127.0.0.1:${published.join(":")}`,
            `--label=${PORT}=${published[0]}`,
          ]
        : []),
      ...(data
        ? [`--mount=type=volume,src=${stack.name}_${data[0]},dst=${data[1]}`]
        : []),
      ...mountsOf(name, plan).map((file) =>
        bind(
          plan,
          files[file]!,
          `${ours ? "/etc/consent-layer" : "/run/secrets"}/${file}`,
          file === AUDIT_LOG,
        ),
      ),
      ...Object.entries(env).map(([key, value]) => `--env=${key}=${value}`),
    ],
    image: stack.images[name === "migrate" ? "api" : name],
    command,
  };
}

/**
 * Changes when the container must be made again: other arguments, or another file under a mount (a
 * running container keeps the file it started with). The API writes to its log, so only that one's
 * identity counts.
 */
export function configuration(name: Service, plan: Plan): string {
  const files = mountsOf(name, plan).map((file) => {
    const { ino, mtimeNs } = statSync(plan.files[file]!, { bigint: true });
    return file === AUDIT_LOG ? `${ino}` : `${ino} ${mtimeNs}`;
  });
  return createHash("sha256")
    .update(JSON.stringify([container(name, plan), files]))
    .digest("hex");
}

/** An engine's answer, or an error with the last thing it said: for `run`, the program in it too. */
export async function ask(
  engine: Engine,
  what: string,
  args: string[],
  options?: Parameters<Engine["run"]>[1],
): Promise<string> {
  const { status, stdout, stderr } = await engine.run(args, options);
  if (status === 0) return stdout;
  const said = [
    ...lines(stderr).slice(-3),
    ...(args[0] === "run" && !args.includes("--detach")
      ? lines(stdout).slice(-1)
      : []),
  ].join(" ");
  throw new StackError(
    `${what}: ${
      status === null
        ? `${TITLE[engine.kind]} did not answer in time. ${said}`
        : said || "no reason was given"
    }`.trim(),
  );
}

const Labels = z
  .record(z.string(), z.string())
  .nullish()
  .transform((labels) => labels ?? {});
const Container = z.object({
  id: z.string(),
  name: z.string().transform((name) => name.replace(/^\//, "")),
  status: z.string(),
  labels: Labels,
  mounts: z
    .array(
      z.object({ Name: z.string().nullish(), Source: z.string().nullish() }),
    )
    .nullish()
    .transform((mounts) => mounts ?? []),
});
export type Container = z.infer<typeof Container>;
const Volume = z.object({
  name: z.string(),
  labels: Labels,
  path: z.string(),
  created: z.string(),
});
export type Volume = z.infer<typeof Volume>;

export const lines = (text: string) => text.split("\n").filter(Boolean);
const parsed = <T>(schema: z.ZodType<T>, text: string) =>
  lines(text).map((line) => schema.parse(JSON.parse(line)));

/** Every container of an engine. Only these fields: the environment of the others is not ours. */
export async function containers(engine: Engine): Promise<Container[]> {
  const what = "Cannot list the containers";
  for (let left = 10; ; left--) {
    try {
      const ids = lines(
        await ask(engine, what, ["ps", "--all", "--quiet", "--no-trunc"]),
      );
      if (!ids.length) return [];
      return parsed(
        Container,
        await ask(engine, what, [
          "inspect",
          "--type=container",
          '--format={"id":{{json .ID}},"name":{{json .Name}},"status":{{json .State.Status}},"labels":{{json .Config.Labels}},"mounts":{{json .Mounts}}}',
          ...ids,
        ]),
      );
    } catch (error) {
      // Any container of this machine can be removed in between. Podman's `ps` fails then too.
      if (left === 1 || !/no such/i.test(String(error))) throw error;
      await sleep(200);
    }
  }
}

/** The stack's data volumes that exist in an engine. */
export async function volumes(engine: Engine, stack: Stack): Promise<Volume[]> {
  const what = "Cannot list the volumes";
  const wanted = DATA.map((data) => `${stack.name}_${data}`);
  const names = lines(
    await ask(engine, what, ["volume", "ls", "--format={{.Name}}"]),
  )
    .filter((name) => wanted.includes(name))
    .sort();
  if (!names.length) return [];
  return parsed(
    Volume,
    await ask(engine, what, [
      "volume",
      "inspect",
      '--format={"name":{{json .Name}},"labels":{{json .Labels}},"path":{{json .Mountpoint}},"created":{{json .CreatedAt}}}',
      ...names,
    ]),
  );
}

export const runs = ({ status }: Container) =>
  !["created", "configured", "initialized", "exited", "stopped", "dead", "removing"].includes(status); // prettier-ignore
export const isOurs = (stack: Stack) => (container: Container) =>
  container.labels[MARK] === stack.name;

export type Engines = Record<Kind, Found>;
export const KINDS = ["docker", "podman"] as const;
export const ready = (found: Engines) =>
  KINDS.flatMap((kind) => {
    const it = found[kind];
    return it.state === "ready" ? [it.engine] : [];
  });

/** Whether the network with our name is there and ours. It stops if another one has the name. */
export async function ownNetwork(engine: Engine, stack: Stack) {
  const named = async (...filter: string[]) =>
    lines(
      await ask(engine, "Cannot list the networks", [
        ...["network", "ls", ...filter, "--format={{.Name}}"],
      ]),
    ).includes(stack.name);
  if (await named(`--filter=label=${MARK}=${stack.name}`)) return true;
  if (await named())
    throw new StackError(
      `Another network already has the name ${stack.name}. Remove it first: ${engine.kind} network rm ${stack.name}`,
    );
  return false;
}

/**
 * Two Postgres servers on one volume destroy it. So no other container may run on the data, in
 * either engine, by the volume's name or by its path on disk. Ours is known by its label and its
 * name: a renamed one is another one, because `up` would start a second one next to it. With
 * `stopped`, before the data is deleted, one that does not run counts too.
 */
export async function checkUnused(
  found: Engines,
  engine: Engine,
  stack: Stack,
  { stopped = false } = {},
) {
  const engines = ready(found);
  const [all, existing] = await Promise.all([
    Promise.all(engines.map(containers)),
    Promise.all(engines.map((e) => volumes(e, stack))),
  ]);
  const names = DATA.map((data) => `${stack.name}_${data}`);
  // As written, and without links. Docker's own directory is closed to you: then only as written.
  const both = (path: string) => {
    try {
      return [path, realpathSync(path)];
    } catch {
      return [path];
    }
  };
  const paths = existing.flat().flatMap(({ path }) => both(path));
  engines.forEach((e, i) => {
    for (const other of all[i]!) {
      const own =
        e === engine &&
        isOurs(stack)(other) &&
        ["postgres", "redis", ...(stopped ? ["check", "backup"] : [])]
          .map((name) => containerName(stack, name))
          .includes(other.name);
      if (own || (!stopped && !runs(other))) continue;
      const used = other.mounts.find(
        ({ Name, Source }) =>
          (Name && names.includes(Name)) ||
          (Source &&
            both(Source).some((source) =>
              paths.some((p) => source === p || source.startsWith(`${p}/`)),
            )),
      );
      if (used)
        throw new StackError(
          `The container ${other.name} in ${TITLE[e.kind]} uses Consent Layer's data (${used.Name || used.Source}). ${
            stopped
              ? `delete-data never deletes the data of another container. If you do not need that container, stop it and remove it first`
              : `Two database servers on the same data destroy it. Stop that container first: ${e.kind} stop ${other.name}`
          }${
            other.labels["com.docker.compose.project"]
              ? " (or pnpm infra:down in its checkout)"
              : ""
          }`,
        );
    }
  });
}

/** Whether nothing listens on this port of this machine. `localhost` can be either address. */
export async function portIsFree(port: number): Promise<boolean> {
  for (const host of ["127.0.0.1", "::1"]) {
    const free = await new Promise<boolean>((resolve) => {
      const server = createServer();
      server.once("error", (error: NodeJS.ErrnoException) =>
        resolve(!["EADDRINUSE", "EACCES"].includes(error.code ?? "")),
      );
      server.listen(port, host, () => server.close(() => resolve(true)));
    });
    if (!free) return false;
  }
  return true;
}

/** A mount source: a regular file, not a link, yours, chmod 600. Anything else stops `up`. */
export function checkSource(name: string, path: string, uid: number) {
  const found = lstatSync(path, { throwIfNoEntry: false });
  const wrong = !found
    ? "is missing"
    : found.isSymbolicLink()
      ? "is a link. Put the file itself there"
      : !found.isFile()
        ? "is not a file"
        : found.uid !== uid
          ? `is owned by uid ${found.uid}, not by you. Change its owner to you`
          : (found.mode & 0o777) !== 0o600
            ? `has mode ${(found.mode & 0o777).toString(8)}. Run: chmod 600 ${path}`
            : /[,"\r\n]/.test(path)
              ? "has a comma, a quote or a line break in its path. Move it"
              : undefined;
  if (wrong) throw new StackError(`${name} (${path}) ${wrong}.`);
}

/**
 * The names of both roles and of the database, from the URL files. Each password must be the one in
 * its own file too, unless a rotation is about to give them a new one. No password is ever shown.
 */
export function database(
  env: NodeJS.ProcessEnv,
  home: string,
  { rotating = false } = {},
) {
  const files = keyFiles(env, home);
  const read = (file: string, passwordFile: string) => {
    let url;
    try {
      const { hostname, username, password, pathname } = new URL(
        readSecretFile(file, files[file]!),
      );
      url = {
        hostname,
        user: decodeURIComponent(username),
        password: decodeURIComponent(password),
        name: decodeURIComponent(pathname.slice(1)),
      };
    } catch (error) {
      if (error instanceof TypeError || error instanceof URIError)
        throw new StackError(`${file} (${files[file]}) is not a postgres URL.`);
      throw error;
    }
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
      throw new StackError(
        `${file} (${files[file]}) must name this machine (127.0.0.1): up runs its own Postgres.`,
      );
    if (
      !rotating &&
      url.password !== readSecretFile(passwordFile, files[passwordFile]!)
    )
      throw new StackError(
        `The password in ${file} is not the one in ${passwordFile}. Neither was changed. Put the right one in both files (${dirname(files[file]!)}), or set a new one: ${consentCommand(`setup --rotate ${passwordFile}`, { packaged: true, env, home })}`,
      );
    return url;
  };
  const owner = read("migration-database.url", "postgres.password");
  const app = read("database.url", "postgres-app.password");
  if (owner.name !== app.name || owner.user === app.user || !owner.name)
    throw new StackError(
      "database.url and migration-database.url must name the same database and two different users.",
    );
  return { owner: owner.user, app: app.user, name: owner.name };
}

/**
 * Where the locks are: in your home directory as the system's user database has it. So no variable
 * (HOME, XDG_CONFIG_HOME) gives a second lock for the same containers and volumes.
 */
export const locksDirectory = () =>
  join(userInfo().homedir, ".local", "state", "consent-layer");

/**
 * One `up`, `down`, `setup --rotate` or `delete-data` at a time, for each user and stack. The system
 * frees this lock when the process ends, however it ends. The file stays: removing it would let two in.
 */
export async function lock(
  stack: Pick<Stack, "name">,
  directory = locksDirectory(),
): Promise<() => void> {
  const path = join(directory, `${stack.name}.lock`);
  const wrong = (error: unknown) =>
    new StackError(
      `Cannot use the lock file ${path} (${(error as Error).message}). Nothing is kept in it: remove it, then try again.`,
    );
  let db;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    closeSync(openSync(path, "a", 0o600));
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(path);
  } catch (error) {
    throw wrong(error);
  }
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    // 5 is SQLITE_BUSY.
    throw (error as { errcode?: number }).errcode === 5
      ? new StackError(
          "Another command is at work on Consent Layer (up, down, setup --rotate or delete-data). Wait until it ends, or press Ctrl-C there.",
        )
      : wrong(error);
  }
  return () => db.close();
}

export function makeKeyDirectory(keys: string, uid: number) {
  mkdirSync(keys, { recursive: true, mode: 0o700 });
  const found = lstatSync(keys);
  if (!found.isDirectory() || found.uid !== uid)
    throw new StackError(
      `${keys} must be a directory that you own. Change its owner to you, then try again.`,
    );
}

/** Asks one of our published ports itself: Podman can leave an image's own health check out. */
const get = (port: number, path: string, host?: string) =>
  new Promise<string | undefined>((resolve) => {
    const call = request(
      {
        host: "127.0.0.1",
        port,
        path,
        agent: false,
        signal: AbortSignal.timeout(3000),
        ...(host ? { headers: { host } } : {}),
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8").on("data", (text: string) => {
          body = (body + text).slice(0, 1000);
        });
        response.on("end", () =>
          resolve(response.statusCode === 200 ? body : undefined),
        );
        response.on("error", () => resolve(undefined));
      },
    );
    call.on("error", () => resolve(undefined));
    call.end();
  });
const healthy = (body: string | undefined) =>
  body?.replaceAll(/\s/g, "") === '{"status":"ok"}';
export const apiAddress = ({ api_port }: Pick<Settings, "api_port">) =>
  `http://127.0.0.1:${api_port}`;
/** Where the app was asked. A phone's address goes through Tailscale, which nothing here checks. */
export const appAddress = ({ web_origins }: Pick<Settings, "web_origins">) =>
  web_origins[0]!.startsWith("http://")
    ? web_origins[0]!
    : `http://127.0.0.1:${webPort(web_origins)}, for ${web_origins[0]}`;
/** Whether the API answers, or the app and through it the API. */
export const answers = async (
  name: "api" | "web",
  { api_port, web_origins }: Pick<Settings, "api_port" | "web_origins">,
) =>
  healthy(
    name === "api"
      ? await get(api_port, "/health")
      : await get(
          webPort(web_origins),
          "/api/health",
          new URL(web_origins[0]!).host,
        ),
  );

/** Stops a container with a time limit: the engine then kills it. */
export async function halt(
  engine: Engine,
  { id, status }: Container,
  seconds = 10,
) {
  // Podman does not stop a paused container.
  if (status === "paused") await engine.run(["unpause", id]);
  const stopped = await engine.run(["stop", "-t", String(seconds), id], {
    ms: (seconds + 15) * 1000,
  });
  if (stopped.status !== 0) await engine.run(["kill", id], { ms: 15_000 });
}
/**
 * The order to remove them in: Postgres after what uses it, and the names that keep another server
 * away from the data only after Postgres.
 */
export const lastOnes = (stack: Pick<Stack, "name">) => (c: Container) =>
  reservedNames(stack).includes(c.name)
    ? 2
    : c.name === containerName(stack, "postgres")
      ? 1
      : 0;
/** Stops a container and removes it. Never its data. */
export async function remove(
  engine: Engine,
  it: Container,
  seconds = grace(it.name),
) {
  const { id, name } = it;
  // One that never started has nothing to stop.
  if (!/^(?:created|configured)$/.test(it.status)) await halt(engine, it, seconds); // prettier-ignore
  await ask(engine, `Cannot remove ${name}`, ["rm", "--force", id], {
    ms: 30_000,
  });
}
const grace = (name: string) => (name.endsWith("-postgres-1") ? 30 : 10);

/** What works now: not one that is paused, or that stops and starts again and again. */
export const running = (stack: Stack, all: Container[]) =>
  SERVICES.filter((name) =>
    all.some(
      (c) =>
        isOurs(stack)(c) &&
        c.status === "running" &&
        c.name === containerName(stack, name),
    ),
  );
export const list = (names: readonly Service[]) =>
  names.map((name) => NAMES[name]).join(", ");
/** What of the stack runs now, and the lines that say it. Without `now`: the engine does not say. */
export async function stillRuns(
  engine: Engine,
  stack: Stack,
): Promise<{ now?: Service[]; says: string[] }> {
  try {
    const now = running(stack, await containers(engine));
    return {
      now,
      says: [
        now.length
          ? `Still running: ${list(now)}.`
          : "Nothing of Consent Layer runs.",
        ...(now.includes("api")
          ? []
          : ["The API does not run: until it does, only reads run."]),
      ],
    };
  } catch {
    return {
      says: [`Unknown what still runs: ${TITLE[engine.kind]} does not answer.`],
    };
  }
}
export const capital = (text: string) => text[0]!.toUpperCase() + text.slice(1);

/** The first Ctrl-C calls `first`, a second one ends the program. Returns how to undo this. */
export function onInterrupt(first: () => void, second: () => void) {
  let asked = false;
  const handler = () => {
    if (asked) {
      second();
      process.exit(ABORTED_EXIT);
    }
    asked = true;
    first();
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const name of signals) process.on(name, handler);
  return () => {
    for (const name of signals) process.off(name, handler);
  };
}

/** What `up` needs besides the terminal. */
export interface Program {
  stack: Stack | undefined;
  /** This is the installed command itself, not npx's copy. */
  installed: boolean;
  find?: typeof findEngines;
  uid?: number;
  gid?: number;
  /** `setup --rotate <name>`: one of the three passwords gets a new value on the way. */
  rotate?: Password;
  /** Only for the unit tests: where the lock is. */
  locks?: string;
}
