import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execute, findEngines, pick } from "./engine.js";

const INFO = (more: object = {}) =>
  JSON.stringify({
    host: {
      serviceIsRemote: false,
      security: { rootless: true, selinuxEnabled: false },
      ...more,
    },
    store: { volumePath: "/home/me/volumes" },
    version: { Version: "5.7.0" },
  });

describe.skipIf(process.platform === "win32")("findEngines", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  let server: Server | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cl-engine-"));
    mkdirSync(join(dir, "bin"));
    env = { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, HOME: dir };
    program("docker", "exit 127");
    program("podman", "exit 127");
  });
  afterEach(() => {
    server?.close();
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });
  const program = (name: string, body: string) =>
    writeFileSync(join(dir, "bin", name), `#!/bin/sh\n${body}\n`, {
      mode: 0o755,
    });
  /** A docker whose context names `host`, and what its engine says. */
  const docker = (
    host: string,
    { version = "29.4.2", security = "", component = "Engine" } = {},
  ) =>
    program(
      "docker",
      `case "$1" in
--version) echo "Docker version 29.4.2, build x";;
context) echo "${host}";;
version) echo '{"Version":"${version}","Components":[{"Name":"${component}"}]}';;
info) echo '{"SecurityOptions":["name=seccomp,profile=builtin"${security}]}';;
*) echo "host=$DOCKER_HOST platform=$DOCKER_DEFAULT_PLATFORM";;
esac`,
    );
  const listen = async () => {
    const path = join(dir, "docker.sock");
    server = createServer();
    await new Promise<void>((done) => server!.listen(path, done));
    return `unix://${path}`;
  };

  it.each(["DOCKER_HOST", "CONTAINER_HOST"])(
    "refuses a %s that is not a local socket, and does not show it",
    async (name) => {
      docker(await listen());
      program("podman", `echo '${INFO()}'`);
      for (const host of [
        "tcp://127.0.0.1:2375",
        "tcp://build.example.com:2376",
        "ssh://me:hunter2@build.example.com",
        "ssh://root@build.example.com/run/podman/podman.sock",
        "http://127.0.0.1:2375",
        "fd://3",
        "unix://run/docker.sock",
        "127.0.0.1:2375",
      ]) {
        const refused = findEngines({ ...env, [name]: host });
        await expect(refused, host).rejects.toThrow(
          `${name} does not name a local unix socket`,
        );
        await expect(refused).rejects.not.toThrow(/hunter2|example/);
      }
    },
  );

  it("refuses an active docker context on another machine", async () => {
    program("podman", `echo '${INFO()}'`);
    for (const host of ["tcp://10.0.0.2:2376", "ssh://me@build.example.com"]) {
      docker(host);
      await expect(findEngines(env)).rejects.toThrow(
        "The active Docker context does not name a local unix socket",
      );
    }
  });

  it("asks for the context that DOCKER_CONTEXT names", async () => {
    program(
      "docker",
      `case "$1" in --version) echo Docker;; context) [ "$DOCKER_CONTEXT" = far ] && echo ssh://far || echo unix://${dir}/none;; esac`,
    );
    expect((await findEngines(env)).docker.state).toBe("stopped");
    await expect(
      findEngines({ ...env, DOCKER_CONTEXT: "far" }),
    ).rejects.toThrow("active Docker context");
  });

  it("refuses another Podman connection, and a Podman service that is remote", async () => {
    await expect(
      findEngines({ ...env, CONTAINER_CONNECTION: "far" }),
    ).rejects.toThrow("CONTAINER_CONNECTION");
    program("podman", `echo '${INFO({ serviceIsRemote: true })}'`);
    const found = await findEngines(env);
    expect(() => pick(found, "podman")).toThrow("not a local unix socket");
  });

  it("knows one Podman from another by where it keeps its volumes", async () => {
    program("podman", `echo '${INFO()}'`);
    const host = async (more: object) =>
      pick(await findEngines({ ...env, ...more }), "podman").host;
    expect(await host({})).toBe("/home/me/volumes");
    const address = `unix://${dir}/podman.sock`;
    expect(await host({ CONTAINER_HOST: address })).toBe(address);
  });

  it("stays on the address it checked, with a clean environment", async () => {
    const host = await listen();
    docker(host);
    const found = await findEngines({
      ...env,
      DOCKER_DEFAULT_PLATFORM: "linux/arm64",
    });
    docker("tcp://10.0.0.2:2376");
    const { stdout } = await pick(found).run(["ps"]);
    expect(stdout).toBe(`host=${host} platform=\n`);
  });

  it("refuses a Docker that is too old or rootless, and offers Podman", async () => {
    const host = await listen();
    program("podman", `echo '${INFO()}'`);
    for (const version of ["27.5.1", "28.0.4", "28.2.0", "28.3.2"]) {
      docker(host, { version });
      const found = await findEngines(env);
      expect(() => pick(found), version).toThrow("too old");
      expect(() => pick(found)).toThrow("--engine podman");
      expect(pick(found, "podman").kind).toBe("podman");
    }
    docker(host, { security: ',"name=rootless"' });
    const rootless = await findEngines(env);
    expect(() => pick(rootless)).toThrow("Rootless Docker");
    for (const version of ["28.3.3", "28.10.0", "29.0.0-rc.1"]) {
      docker(host, { version });
      expect(pick(await findEngines(env)).version).toBe(version);
    }
  });

  it("uses Podman if docker talks to Podman, or is Podman's own script", async () => {
    program("podman", `echo '${INFO()}'`);
    docker(await listen(), { component: "Podman Engine" });
    expect((await findEngines(env)).docker.state).toBe("absent");
    program("docker", "echo podman version 5.7.0");
    const found = await findEngines(env);
    expect(found.docker.state).toBe("absent");
    expect(pick(found).kind).toBe("podman");
  });

  it("refuses Podman as root or older than 4.9", async () => {
    program(
      "podman",
      `echo '${INFO({ security: { rootless: false, selinuxEnabled: false } })}'`,
    );
    const root = await findEngines(env);
    expect(() => pick(root, "podman")).toThrow("as root");
    program("podman", `echo '${INFO().replace("5.7.0", "4.8.3")}'`);
    const old = await findEngines(env);
    expect(() => pick(old, "podman")).toThrow("too old");
  });

  it("says what is missing", async () => {
    rmSync(join(dir, "bin", "docker"));
    rmSync(join(dir, "bin", "podman"));
    const none = await findEngines({ ...env, PATH: join(dir, "bin") });
    expect(() => pick(none)).toThrow("Install Docker or Podman");
    // Never this machine's own.
    program("podman", "exit 127");
    docker(`unix://${dir}/none`);
    const stopped = await findEngines(env);
    expect(() => pick(stopped, "docker")).toThrow("Docker is not running");
  });
});

describe.skipIf(process.platform === "win32")("execute", () => {
  const env = { PATH: "/usr/bin:/bin" };
  it("ends a program at its time limit, also one that ignores SIGTERM", async () => {
    const start = Date.now();
    const [plain, stubborn] = await Promise.all([
      execute("sleep", ["60"], env, { ms: 100 }),
      execute("sh", ["-c", 'trap "" TERM; echo on; sleep 60; sleep 60'], env, {
        ms: 100,
      }),
    ]);
    expect(plain.status).toBeNull();
    expect(stubborn).toMatchObject({ status: null, stdout: "on\n" });
    expect(Date.now() - start).toBeLessThan(9000);
  }, 15_000);

  it("ends early on a signal", async () => {
    const stop = new AbortController();
    const run = execute("sleep", ["60"], env, { signal: stop.signal });
    stop.abort();
    expect((await run).status).toBeNull();
  });
});
