import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** The engine that Testcontainers uses too: Podman if DOCKER_HOST is its socket, else Docker. */
export const ENGINE = process.env.DOCKER_HOST?.includes("podman")
  ? "podman"
  : "docker";
/** This machine's architecture, as image platforms name it: the one the tests run. */
export const ARCH = process.arch === "x64" ? "amd64" : process.arch;
export const imageName = (name: "api" | "web", arch = ARCH) =>
  `localhost/consent-layer-test/${name}:${arch}`;

/** Runs the engine; throws with what it printed if it fails. */
export function engine(...args: string[]): string {
  return execFileSync(ENGINE, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

// chmod 600 files are readable only by their owner. Rootless Podman can give you any user id in
// the container; with Docker you keep your own, which the image does not know either.
const uid =
  ENGINE === "podman"
    ? 10_000 + Math.floor(Math.random() * 40_000)
    : process.getuid!();
const gid = ENGINE === "podman" ? uid : process.getgid!();

/** What the API's container gets (docs/images.md): never approver.key or the owner's URL. */
export const API_FILES = [
  "approver.pub",
  "audit.key",
  "data.key",
  "database.url",
  "forwarder.key",
  "redis.password",
  "service.key",
  "session.key",
  "vapid.key",
];

/**
 * The options every container of ours gets: a user id that is in no /etc/passwd, nothing writable,
 * no capabilities, and each file of `keys` mounted by itself.
 */
export function containerArgs(
  keys: string,
  files: string[],
  env: Record<string, string> = {},
): string[] {
  const relabel = ENGINE === "podman" ? ",relabel=shared" : "";
  const mount = (name: string, mode: string) =>
    `--mount=type=bind,src=${join(keys, name)},dst=/etc/consent-layer/${name}${mode}${relabel}`;
  return [
    `--user=${uid}:${gid}`,
    ...(ENGINE === "podman" ? [`--userns=keep-id:uid=${uid},gid=${gid}`] : []),
    "--read-only",
    // Podman's --read-only leaves a writable /tmp and /run.
    ...(ENGINE === "podman" ? ["--read-only-tmpfs=false"] : []),
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    ...files.map((name) => mount(name, ",readonly")),
    ...(files.includes("audit.key") &&
    existsSync(join(keys, "audit-checkpoints.log"))
      ? [mount("audit-checkpoints.log", "")]
      : []),
    ...Object.entries(env).map(([name, value]) => `--env=${name}=${value}`),
  ];
}

/** Runs a container to its end, or for `ms` at most: its exit code (null if stopped) and output. */
export function runToEnd(
  args: string[],
  ms = 20_000,
): { status: number | null; output: string } {
  const name = `consent-e2e-once-${process.pid}-${Date.now()}`;
  const run = spawnSync(ENGINE, ["run", "--rm", `--name=${name}`, ...args], {
    encoding: "utf8",
    timeout: ms,
  });
  if (run.status === null)
    spawnSync(ENGINE, ["rm", "-f", name], { stdio: "ignore" });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

/**
 * What nobody can use outside the container or without a checkout: `pnpm ...`, and paths in it.
 */
export const INSIDE =
  /\bpnpm\s+[\w-]|\/etc\/consent-layer|\/home\/nonroot|\/app\/(?:apps|dist|node_modules)|\/src\/(?:apps|packages)/;
