import { spawn } from "node:child_process";
import { connect } from "node:net";
import { z } from "zod";

/** Its message is written for the terminal and holds no secret. */
export class StackError extends Error {}

export type Kind = "docker" | "podman";
export interface Result {
  /** null: it did not end in time, or it was stopped. */
  status: number | null;
  stdout: string;
  stderr: string;
}
export interface Engine {
  kind: Kind;
  /** The address of its socket, to know it again. Empty: Podman without one. */
  host: string;
  version: string;
  /** Mounted files need a label first. Podman's mount option sets it, Docker's cannot. */
  selinux: boolean;
  run(args: string[], options?: RunOptions): Promise<Result>;
}
/** What is there: no engine, one that is stopped, one that does not let you in, or one to use. */
export type Found =
  | { state: "absent" }
  | { state: "stopped" }
  | { state: "refused"; why: string }
  | { state: "ready"; engine: Engine; unsupported?: string };

export const TITLE = { docker: "Docker", podman: "Podman" } as const;

/**
 * All an engine gets of your environment. Others can change what a command does: another platform
 * (DOCKER_DEFAULT_PLATFORM), or mounts of their own in every container (CONTAINERS_CONF).
 */
const PASSED = [
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR",
  "XDG_RUNTIME_DIR", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "DBUS_SESSION_BUS_ADDRESS",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
]; // prettier-ignore
const pass = (env: NodeJS.ProcessEnv, more: string[] = []) =>
  Object.fromEntries(
    [...PASSED, ...more].flatMap((name) =>
      env[name] ? [[name, env[name]]] : [],
    ),
  );

/** The most that is kept of a command's output: the end, where the reason is. */
const KEPT = 4 * 1024 * 1024;
export interface RunOptions {
  /** The time limit. After it the program gets SIGTERM, and SIGKILL 5 seconds later. */
  ms?: number;
  /** Ends it early. Only for commands that can be cut off anywhere (a download, a question). */
  signal?: AbortSignal;
  /** Its input: a text, or an open file. */
  input?: number | string;
  /** An open file to write its output to. Then stdout stays empty. */
  output?: number;
}

/**
 * Runs a program without a shell. `missing` if there is no such program. It gets a session of its
 * own, so Ctrl-C reaches only this process, which decides what may be cut off.
 */
export function execute(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  { ms = 60_000, signal, input, output }: RunOptions = {},
): Promise<Result & { missing?: true }> {
  return new Promise((resolve) => {
    const child = spawn(file, args, {
      env,
      detached: true,
      stdio: [
        typeof input === "string" ? "pipe" : (input ?? "ignore"),
        output ?? "pipe",
        "pipe",
      ],
    });
    // It may end before it has read everything. Its status says enough.
    child.stdin?.on("error", () => {}).end(input);
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (text: string) => {
      stdout = (stdout + text).slice(-KEPT);
    });
    child.stderr!.setEncoding("utf8").on("data", (text: string) => {
      stderr = (stderr + text).slice(-KEPT);
    });
    let last: NodeJS.Timeout | undefined;
    const end = () => {
      child.kill("SIGTERM");
      last ??= setTimeout(() => {
        child.kill("SIGKILL");
        // What it started may still hold the pipes: do not wait for that.
        child.stdout?.destroy();
        child.stderr!.destroy();
      }, 5000);
    };
    const limit = setTimeout(end, ms);
    signal?.addEventListener("abort", end, { once: true });
    if (signal?.aborted) end();
    const finish = (result: Result & { missing?: true }) => {
      clearTimeout(limit);
      clearTimeout(last);
      signal?.removeEventListener("abort", end);
      resolve(result);
    };
    child.on("error", (error: NodeJS.ErrnoException) =>
      finish({
        status: null,
        stdout,
        stderr: error.message,
        ...(error.code === "ENOENT" ? { missing: true } : {}),
      }),
    );
    child.on("close", (status) => finish({ status, stdout, stderr }));
  });
}

const REMOTE =
  "Consent Layer runs on this machine only, because the containers get your key files";
/** The path of a local socket. The value is not shown: an address can hold a password. */
function localSocket(what: string, value: string, fix: string): string {
  const path = /^unix:\/\/(\/[^?#]+)$/.exec(value)?.[1];
  if (path === undefined)
    throw new StackError(
      `${what} does not name a local unix socket (unix:///...). ${REMOTE}. ${fix}`,
    );
  return path;
}

/** Refuses an engine on another machine, also if `up` would use the other one of the two. */
function checkAddresses(env: NodeJS.ProcessEnv) {
  for (const name of ["DOCKER_HOST", "CONTAINER_HOST"])
    if (env[name]) localSocket(name, env[name], `Unset ${name}.`);
  if (env.CONTAINER_CONNECTION)
    throw new StackError(
      `CONTAINER_CONNECTION names another Podman service. ${REMOTE}. Unset CONTAINER_CONNECTION.`,
    );
}

/** Whether something answers on a socket, without asking it anything. */
const reach = (path: string) =>
  new Promise<"open" | "closed" | "refused">((resolve) => {
    const socket = connect(path);
    socket.setTimeout(5000, () => {
      socket.destroy();
      resolve("refused");
    });
    socket.on("connect", () => {
      socket.destroy();
      resolve("open");
    });
    socket.on("error", (error: NodeJS.ErrnoException) =>
      resolve(
        ["ENOENT", "ECONNREFUSED", "ENOTDIR"].includes(error.code ?? "")
          ? "closed"
          : "refused",
      ),
    );
  });

function parse<T>(schema: z.ZodType<T>, text: string): T | undefined {
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    return undefined;
  }
}

const older = (version: string, least: string) => {
  const parts = (v: string) => v.split(/[.+-]/, 3).map(Number);
  const [a, b] = [parts(version), parts(least)];
  const at = b.findIndex((n, i) => a[i] !== n);
  return at >= 0 && !((a[at] ?? 0) > b[at]!);
};

const DockerServer = z.object({
  Version: z.string(),
  Components: z.array(z.object({ Name: z.string() })).nullish(),
});
const DockerInfo = z.object({
  SecurityOptions: z.array(z.string()).nullish(),
});

async function findDocker(env: NodeJS.ProcessEnv): Promise<Found> {
  const cli = await execute("docker", ["--version"], pass(env), { ms: 10_000 });
  // `docker` can be a script that runs Podman (podman-docker).
  if (cli.missing || /podman/i.test(cli.stdout)) return { state: "absent" };
  let host = env.DOCKER_HOST;
  if (!host) {
    const context = await execute(
      "docker",
      ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
      pass(env, ["DOCKER_CONFIG", "DOCKER_CONTEXT"]),
      { ms: 10_000 },
    );
    host = context.stdout.trim();
    if (context.status !== 0)
      return {
        state: "refused",
        why: "Docker does not say which engine it uses (docker context inspect).",
      };
  }
  const socket = localSocket(
    "The active Docker context",
    host,
    "Run: docker context use default (and unset DOCKER_CONTEXT).",
  );
  const answer = await reach(socket);
  if (answer === "closed") return { state: "stopped" };
  // From here on this address only, whatever the context is by then.
  const own = { ...pass(env, ["DOCKER_CONFIG"]), DOCKER_HOST: host };
  const run: Engine["run"] = (args, options) =>
    execute("docker", args, own, options);
  const why = "Docker is running, but it does not answer you.";
  if (answer === "refused") return { state: "refused", why };
  const [version, info] = await Promise.all([
    run(["version", "--format", "{{json .Server}}"], { ms: 10_000 }),
    run(["info", "--format", "{{json .}}"], { ms: 20_000 }),
  ]);
  const server = parse(DockerServer, version.stdout);
  const security = parse(DockerInfo, info.stdout)?.SecurityOptions ?? [];
  if (!server || info.status !== 0) return { state: "refused", why };
  if (server.Components?.some(({ Name }) => /podman/i.test(Name)))
    return { state: "absent" };
  const has = (name: string) =>
    security.some((option) => option.split(",").includes(`name=${name}`));
  return {
    state: "ready",
    engine: {
      kind: "docker",
      host,
      version: server.Version,
      selinux: has("selinux"),
      run,
    },
    ...(has("rootless")
      ? { unsupported: "Rootless Docker is not supported yet." }
      : // Before 28.0 your network could reach ports on 127.0.0.1; 28.2 to 28.3.2 had it again.
        older(server.Version, "28.3.3")
        ? {
            unsupported: `Docker ${server.Version} is too old: other machines could reach the ports that Consent Layer opens for this machine only. Update it to 28.3.3 or newer.`,
          }
        : {}),
  };
}

const PodmanInfo = z.object({
  host: z.object({
    serviceIsRemote: z.boolean(),
    security: z.object({ rootless: z.boolean(), selinuxEnabled: z.boolean() }),
  }),
  store: z.object({ volumePath: z.string().min(1) }),
  version: z.object({ Version: z.string() }),
});

async function findPodman(env: NodeJS.ProcessEnv): Promise<Found> {
  const own = {
    ...pass(env),
    ...(env.CONTAINER_HOST ? { CONTAINER_HOST: env.CONTAINER_HOST } : {}),
  };
  const run: Engine["run"] = (args, options) =>
    execute("podman", args, own, options);
  const asked = await execute("podman", ["info", "--format", "json"], own, {
    ms: 20_000,
  });
  if (asked.missing) return { state: "absent" };
  const info = parse(PodmanInfo, asked.stdout);
  if (!info)
    return { state: "refused", why: "Podman does not answer (podman info)." };
  const { serviceIsRemote, security } = info.host;
  const version = info.version.Version;
  return {
    state: "ready",
    engine: {
      kind: "podman",
      host: env.CONTAINER_HOST || info.store.volumePath,
      version,
      selinux: security.selinuxEnabled,
      run,
    },
    ...(serviceIsRemote && !env.CONTAINER_HOST
      ? {
          unsupported: `Podman uses a service that is not a local unix socket (podman system connection list). ${REMOTE}.`,
        }
      : !security.rootless
        ? { unsupported: "Podman as root is not supported yet." }
        : older(version, "4.9.0")
          ? {
              unsupported: `Podman ${version} is too old. Update it to 4.9 or newer.`,
            }
          : {}),
  };
}

/** Both engines. Your data can be in either one, so `up` looks at the one it does not use too. */
export async function findEngines(
  env: NodeJS.ProcessEnv,
): Promise<Record<Kind, Found>> {
  checkAddresses(env);
  const [docker, podman] = await Promise.all([
    findDocker(env),
    findPodman(env),
  ]);
  return { docker, podman };
}

/** The engine to use: the one asked for, else Docker, else Podman. */
export function pick(found: Record<Kind, Found>, wanted?: Kind): Engine {
  const kind =
    wanted ??
    (["docker", "podman"] as const).find((k) => found[k].state === "ready") ??
    (found.docker.state === "absent" ? "podman" : "docker");
  const it = found[kind];
  const other = kind === "docker" ? "podman" : "docker";
  const instead =
    wanted === undefined && found[other].state === "ready"
      ? ` Or use ${TITLE[other]}: add --engine ${other}.`
      : "";
  if (it.state === "ready" && !it.unsupported) return it.engine;
  throw new StackError(
    it.state === "ready"
      ? it.unsupported! + instead
      : it.state === "refused"
        ? `${it.why} Check that your user may use it.${instead}`
        : it.state === "stopped"
          ? `${TITLE[kind]} is not running. Start it, then try again.${instead}`
          : wanted === undefined
            ? "Install Docker or Podman first."
            : `${TITLE[kind]} is not installed.${instead}`,
  );
}
