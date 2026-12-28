import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approverPublicKey,
  installedCommand,
  keyDirectory,
} from "@consent-layer/core";
import { proves } from "../../gateway/test/proves.ts";

const windows = process.platform === "win32";

/** A home of its own, by its real path. */
export const newHome = () =>
  realpathSync.native(mkdtempSync(join(tmpdir(), "consent-install-")));

/** Packs the built package into `dest`, as `npm publish` would. Its tarball. */
export function pack(
  dest: string,
  cwd = join(import.meta.dirname, ".."),
): string {
  const packed = spawnSync(
    "npm",
    ["pack", "--json", "--pack-destination", dest],
    {
      cwd,
      encoding: "utf8",
      shell: windows,
    },
  );
  if (packed.status !== 0) throw new Error(packed.stderr);
  return join(
    dest,
    readdirSync(dest).find((name) => name.endsWith(".tgz"))!,
  );
}

/** The tarball's files: `package/package.json`, `package/dist/...`. */
export function unpack(tarball: string, dest: string): string {
  const run = spawnSync("tar", ["-xzf", tarball, "-C", dest]);
  if (run.status !== 0) throw new Error(String(run.stderr));
  return join(dest, "package");
}

/** The keys a command needs, and the packed command at its installed path. */
export function install(tarball: string, home: string): string {
  const command = installedCommand({}, home);
  const bin = join(command, "..");
  const keys = join(bin, "..");
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  const approver = randomBytes(32);
  for (const [name, value] of [
    ["approver.key", approver],
    ["approver.pub", approverPublicKey(approver)],
    ["service.key", randomBytes(32)],
  ] as const)
    writeFileSync(join(keys, name), value.toString("base64"), { mode: 0o600 });
  const temp = join(home, "unpacked");
  mkdirSync(temp);
  cpSync(join(unpack(tarball, temp), "dist"), bin, { recursive: true });
  renameSync(join(bin, "consent-layer.mjs"), command);
  return command;
}

/** This machine's PATH and nothing else of it: no settings, no cache, no npm variables. */
export const cleanEnv = (home: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: home,
  XDG_CACHE_HOME: join(home, "cache"),
  XDG_DATA_HOME: join(home, "data"),
  XDG_STATE_HOME: join(home, "state"),
  npm_config_userconfig: join(home, ".npmrc"),
  npm_config_cache: join(home, "cache", "npm"),
  npm_config_prefix: join(home, "global"),
  npm_config_update_notifier: "false",
});

/** Runs a program with no terminal; the servers in this file can answer it meanwhile. */
export const exec = (
  file: string,
  args: string[],
  {
    cwd,
    env,
    input = "",
  }: { cwd: string; env: NodeJS.ProcessEnv; input?: string },
) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(file, args, { cwd, env });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (data: Buffer) => (stdout += data.toString()));
      child.stderr.on("data", (data: Buffer) => (stderr += data.toString()));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    },
  );

export const PTY = `
import os, pty, re, sys
answers, argv = sys.argv[1].split("\\n"), sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(argv[0], argv)
os.write(2, f"PID {pid}\\n".encode())
shown = b""
while True:
    try:
        data = os.read(fd, 4096)
    except OSError:
        break
    if not data:
        break
    os.write(1, data)
    shown += data
    if answers and answers[0] and re.search(rb'Type (?:"[^"\\r\\n]+"|[a-z]+) to ', shown):
        os.write(fd, answers.pop(0).encode() + b"\\n")
        shown = b""
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;

/** As `exec`, in a terminal of its own (node has none to give): types `answer` at `Type … to …`, one line of it for each question. */
export const terminal = (
  answer: string,
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => exec("python3", ["-I", "-c", PTY, answer, file, ...args], options);

type Reply = { status?: number; body: unknown } | undefined;

/** An HTTP server on a loopback port of its own; `calls` is what it was asked. */
export async function serve(
  answer: (
    request: string,
    body: string,
    headers: IncomingHttpHeaders,
  ) => Reply,
  port = 0,
  /** For a stand-in of the API: the home directory with the service.key that proves its answers. */
  apiOf?: string,
): Promise<{ url: string; calls: string[]; close(): void }> {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    if (apiOf) {
      const key = join(keyDirectory({}, apiOf), "service.key");
      proves(Buffer.from(readFileSync(key, "utf8"), "base64"), req, res);
    }
    let body = "";
    req.on("data", (data: Buffer) => (body += data.toString()));
    req.on("end", () => {
      const request = `${req.method} ${req.url}`;
      calls.push(request);
      const reply = answer(request, body, req.headers);
      res.statusCode = reply ? (reply.status ?? 200) : 404;
      if (Buffer.isBuffer(reply?.body)) return res.end(reply.body);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(reply?.body ?? { message: "not found" }));
    });
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    close: () => server.close(),
  };
}

/** A package registry that has this one package, so `npx consent-layer` runs the packed file. */
export async function registry(tarball: string) {
  const bytes = readFileSync(tarball);
  const manifest = JSON.parse(
    readFileSync(join(import.meta.dirname, "../package.json"), "utf8"),
  ) as { name: string; version: string };
  const { name, version } = manifest;
  const digest = (algorithm: string) => createHash(algorithm).update(bytes);
  const server = await serve((request) => {
    if (request.endsWith(".tgz")) return { body: bytes };
    if (request.split("?")[0] !== `GET /${name}`) return undefined;
    return {
      body: {
        name,
        "dist-tags": { latest: version },
        time: { [version]: "2026-01-01T00:00:00.000Z" },
        versions: {
          [version]: {
            ...manifest,
            devDependencies: undefined,
            scripts: undefined,
            dist: {
              tarball: `${server.url}/${name}/-/${name}-${version}.tgz`,
              integrity: `sha512-${digest("sha512").digest("base64")}`,
              shasum: digest("sha1").digest("hex"),
            },
          },
        },
      },
    };
  });
  return server;
}
