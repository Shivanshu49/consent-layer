import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { terminal } from "../pack.ts";
import {
  HERE,
  KIND,
  READY,
  SERVICES,
  cl,
  command,
  engine,
  env,
  firstUp,
  home,
  ids,
  keys,
  later,
  logs,
  named,
  names,
  npx,
  rows,
  run,
  stack,
  step,
  typed as inTerminal,
  until,
  type Ended,
} from "./harness.ts";

const LAUNCH = () => {
  const { mcpServers } = JSON.parse(
    readFileSync(join(home, ".cursor", "mcp.json"), "utf8"),
  ) as {
    mcpServers: Record<
      string,
      { command: string; args: string[]; env: Record<string, string> }
    >;
  };
  return mcpServers["consent-layer"]!;
};
let gateway: Client | undefined;
let gatewayLog = "";
async function connect() {
  const launch = LAUNCH();
  const transport = new StdioClientTransport({
    command: launch.command,
    args: launch.args,
    env: { PATH: env.PATH!, HOME: home, ...launch.env },
    cwd: home,
    stderr: "pipe",
  });
  transport.stderr?.on("data", (data: Buffer) => (gatewayLog += String(data)));
  gateway = new Client({ name: "mcp-client", version: "1" });
  await gateway.connect(transport);
}
/** Asks for an email, which is held. The id of the waiting action. */
async function hold(to: string, wait?: number): Promise<string> {
  const result = await gateway!.callTool({
    name: "fixture__send_email",
    arguments: { to, ...(wait ? { wait } : {}) },
  });
  const text = JSON.stringify(result);
  const id = /\b[0-9A-HJKMNP-TV-Z]{26}\b/.exec(text)?.[0];
  assert.ok(id, text);
  return id;
}
const ran = () => {
  const log = join(home, "fixture.log");
  return existsSync(log) ? rows(readFileSync(log, "utf8")) : [];
};
const typed = (word: string, ...args: string[]) =>
  terminal(word, command, args, { cwd: home, env });

void step("npx may only run up: it installs the command", async () => {
  const refused = await npx("status");
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /runs from its installed path only/);
  assert.ok(!existsSync(keys()));

  const first = await firstUp();
  assert.equal(first.code, 0, first.out);
  later();
  assert.deepEqual(Object.keys(ids()).sort(), names(...SERVICES));
  for (const file of ["settings.json", "audit-checkpoints.log", "approver.key"])
    assert.equal(statSync(join(keys(), file)).mode & 0o777, 0o600, file);
  assert.equal(statSync(keys()).mode & 0o777, 0o700);
  assert.deepEqual(
    readdirSync(keys()).filter((name) => name.startsWith(".")),
    [],
    "no temporary files are left",
  );
});

/** Every value in the key directory's own files, and the passwords in the URLs. */
const secrets = () =>
  readdirSync(keys(), { withFileTypes: true })
    .filter(
      (file) => file.isFile() && /\.(?:key|url|password)$/.test(file.name),
    )
    .flatMap(({ name }) => {
      const value = readFileSync(join(keys(), name), "utf8").trim();
      return name.endsWith(".url") ? [value, new URL(value).password] : [value];
    });
/** Nothing an engine shows, and nothing in a process's environment or arguments, has a secret. */
function noSecrets(...texts: string[]) {
  const values = secrets();
  assert.ok(values.length >= 14);
  for (const text of texts)
    for (const value of values) assert.ok(!text.includes(value), "a secret");
}

void step("the containers are closed off and hold no secret", () => {
  const all = Object.values(ids());
  const inspected = JSON.parse(engine("inspect", ...all)) as {
    Name: string;
    Config: { User: string };
    HostConfig: {
      ReadonlyRootfs: boolean;
      Privileged: boolean;
      PortBindings: Record<string, { HostIp: string }[]> | null;
      RestartPolicy: { Name: string };
    };
    Mounts: {
      Type: string;
      Source: string;
      Destination: string;
      RW: boolean;
    }[];
    NetworkSettings: { Networks: Record<string, unknown> };
  }[];
  for (const container of inspected) {
    const name = SERVICES.find(
      (service) => container.Name.replace(/^\//, "") === named(service),
    )!;
    const { HostConfig, Mounts, Config, NetworkSettings } = container;
    assert.deepEqual(Object.keys(NetworkSettings.Networks), [stack.name]);
    assert.equal(HostConfig.Privileged, false);
    assert.equal(HostConfig.RestartPolicy.Name, "unless-stopped");
    const ports = Object.values(HostConfig.PortBindings ?? {}).flat();
    assert.equal(ports.length, name === "api" || name === "web" ? 1 : 0, name);
    for (const port of ports) assert.equal(port.HostIp, "127.0.0.1");
    const files = Mounts.filter(({ Type }) => Type === "bind");
    for (const { Source, RW } of files) {
      assert.ok(!/approver\.key|migration-database/.test(Source), Source);
      assert.ok(statSync(Source).isFile(), Source);
      assert.equal(RW, Source.endsWith("audit-checkpoints.log"), Source);
    }
    if (name === "api" || name === "web") {
      assert.equal(Config.User, `${process.getuid!()}:${process.getgid!()}`);
      assert.equal(HostConfig.ReadonlyRootfs, true);
      const inside = engine(
        "exec",
        container.Name.replace(/^\//, ""),
        "/nodejs/bin/node",
        "-e",
        `const fs = process.getBuiltinModule("fs");
         const tried = ["/tmp/x", "/app/x", "/run/x", "/dev/shm/x"].filter((p) => { try { fs.writeFileSync(p, ""); return true } catch { return false } });
         const status = fs.readFileSync("/proc/1/status", "utf8");
         console.log(JSON.stringify({ tried, caps: /CapEff:\\s*(\\w+)/.exec(status)[1], nnp: /NoNewPrivs:\\s*(\\d)/.exec(status)[1] }));`,
      );
      assert.deepEqual(JSON.parse(inside), {
        // Docker gives every container a small /dev/shm of its own. Nothing of ours is there.
        tried: KIND === "docker" ? ["/dev/shm/x"] : [],
        caps: "0000000000000000",
        nnp: "1",
      });
    }
  }
  const processes = (service: string) =>
    engine(
      "exec",
      // The servers run as these users. Root in the container may not read their environment.
      ...(service === "postgres" || service === "redis"
        ? [`--user=${service}`]
        : []),
      named(service),
      ...(service === "api" || service === "web"
        ? [
            "/nodejs/bin/node",
            "-e",
            `const fs = process.getBuiltinModule("fs"); for (const p of ["environ", "cmdline"]) console.log(fs.readFileSync("/proc/1/" + p, "utf8"))`,
          ]
        : [
            "sh",
            "-c",
            // Process 1 is the server. The scan itself has another environment and is left out.
            "cat /proc/1/environ /proc/1/cmdline && for p in $(pgrep -u $(id -u)); do [ $p = $$ ] || cat /proc/$p/environ /proc/$p/cmdline 2>/dev/null; done; true",
          ]),
    );
  noSecrets(
    JSON.stringify(inspected),
    ...all.map(logs),
    ...all.map((id) =>
      engine(
        "history",
        "--no-trunc",
        engine("inspect", "--format={{.Image}}", id),
      ),
    ),
    ...SERVICES.map(processes),
  );
  // The scan would be worth nothing if it could not see the servers. (Redis writes its title over its
  // own environment; what it was started with is in `inspect`.)
  assert.match(processes("postgres"), /PG_VERSION=/);
  assert.match(logs(named("postgres")), /ready to accept connections/);
  assert.match(processes("redis"), /redis-server/);
});

void step(
  "up again changes nothing; status says that all is well",
  async () => {
    const before = ids();
    // Nothing around it can choose the image, the names or the platform.
    const again = await run(command, ["up"], undefined, {
      CONSENT_LAYER_STACK: '{"name":"consent-layer","images":{}}',
      COMPOSE_PROJECT_NAME: "consent-layer",
      DOCKER_DEFAULT_PLATFORM: "linux/s390x",
      CONTAINERS_CONF: "/dev/null/x",
    });
    assert.equal(again.code, 0, again.out);
    assert.deepEqual(ids(), before);
    const status = await cl("status");
    assert.equal(status.code, 0, status.out);
    assert.match(status.out, /The API +answers on/);
    assert.match(status.out, /The approvals app +answers on/);
  },
);

void step(
  "a changed key file makes its containers again, and only then",
  async () => {
    const before = ids();
    const file = join(keys(), "forwarder.key");
    writeFileSync(file, readFileSync(file));
    // Your proxy, with its password. Engines copy it into containers.
    const proxy = "http://me:proxy-password@127.0.0.1:9";
    mkdirSync(join(home, ".docker"), { recursive: true });
    writeFileSync(
      join(home, ".docker", "config.json"),
      JSON.stringify({ proxies: { default: { httpProxy: proxy } } }),
    );
    const again = await run(command, ["up"], undefined, {
      HTTP_PROXY: proxy,
      http_proxy: proxy,
    });
    assert.equal(again.code, 0, again.out);
    rmSync(join(home, ".docker"), { recursive: true });
    assert.doesNotMatch(
      engine("inspect", ...Object.values(ids())),
      /proxy-password/,
    );
    const now = ids();
    const same = SERVICES.filter(
      (name) => now[names(name)[0]!] === before[names(name)[0]!],
    );
    assert.deepEqual(same, ["postgres", "redis"]);
  },
);

void step("an engine on another machine is refused", async () => {
  const before = ids();
  const far = ["tcp://10.0.0.1:2375", "ssh://me@far.invalid"];
  for (const host of far)
    for (const name of ["DOCKER_HOST", "CONTAINER_HOST"])
      for (const what of ["up", "status", "down"]) {
        const { code, out } = await run(command, [what], undefined, {
          [name]: host,
        });
        assert.equal(code, 1, out);
        assert.match(out, new RegExp(`${name} does not name a local unix`));
      }
  // A real docker command, with an active context of its own.
  if (spawnSync("docker", ["--version"]).status === 0)
    for (const host of far) {
      const DOCKER_CONFIG = join(home, `docker-${host.slice(0, 3)}`);
      for (const args of [
        ["create", "far", `--docker=host=${host}`],
        ["use", "far"],
      ])
        assert.equal(
          spawnSync("docker", ["context", ...args], {
            env: { ...env, DOCKER_CONFIG },
          }).status,
          0,
        );
      const { code, out } = await run(command, ["up"], undefined, {
        DOCKER_CONFIG,
      });
      assert.equal(code, 1, out);
      assert.match(out, /The active Docker context does not name a local unix/);
    }
  assert.deepEqual(ids(), before);
});

void step("two at once: the second one stops", async () => {
  // Work for the first one, so that the second one comes while it runs.
  const file = join(keys(), "forwarder.key");
  writeFileSync(file, readFileSync(file));
  // The same command with another key directory: the containers and volumes are the same.
  const elsewhere = join(home, "elsewhere");
  const other = join(elsewhere, "consent-layer", "bin", "consent-layer");
  mkdirSync(dirname(other), { recursive: true, mode: 0o700 });
  copyFileSync(command, other);
  let second: Promise<Ended[]> | undefined;
  const first = await run(command, ["up"], (line) => {
    if (!/ok {2}Checked/.test(line)) return;
    second ??= Promise.all([
      cl("up"),
      ...[
        ["up"],
        ["down"],
        ["setup", "--rotate", "redis.password"],
        ["delete-data"],
      ].map((args) =>
        // prettier-ignore
        inTerminal("", other, args, undefined, { XDG_CONFIG_HOME: elsewhere }),
      ),
    ]);
  });
  assert.equal(first.code, 0, first.out);
  for (const { code, out } of (await second)!) {
    assert.equal(code, 1, out);
    assert.match(out, /Another command is at work/);
  }
  rmSync(elsewhere, { recursive: true });
});

void step("init, a held action and an approval in a terminal", async () => {
  mkdirSync(join(home, ".cursor"));
  const file = join(home, ".cursor", "mcp.json");
  const original = JSON.stringify({
    mcpServers: {
      fixture: {
        command: process.execPath,
        args: [join(HERE, "fixture.mjs")],
        env: { FIXTURE_LOG: join(home, "fixture.log") },
      },
    },
  });
  writeFileSync(file, original);
  const init = await typed("install", "init");
  assert.equal(init.code, 0, init.stdout + init.stderr);
  assert.notEqual(readFileSync(file, "utf8"), original);
  writeFileSync(join(home, "original.json"), original);

  await connect();
  const id = await hold("one@example.com");
  assert.deepEqual(ran(), []);
  const approved = await typed("approve", "approve", id);
  assert.equal(approved.code, 0, approved.stdout + approved.stderr);
  await until("the approved call", () =>
    ran().includes("sent one@example.com"),
  ).catch((error: unknown) => {
    console.log(gatewayLog.slice(-3000));
    throw error;
  });
});

let waiting: string;
void step("down says that a call was still running", async () => {
  waiting = await hold("later@example.com");
  const slow = await hold("slow@example.com", 90);
  const approved = await typed("approve", "approve", slow);
  assert.equal(approved.code, 0, approved.stdout + approved.stderr);
  await until("the slow call", () =>
    ran().includes("started slow@example.com"),
  );
  const start = Date.now();
  const down = await cl("down");
  assert.equal(down.code, 0, down.out);
  assert.match(
    down.out,
    /1 call\(s\) had not reported a result: fixture\.send_email/,
  );
  assert.ok(Date.now() - start < 60_000);
  assert.deepEqual(ids(), {});
  const status = await cl("status");
  assert.equal(status.code, 1);
  assert.match(
    status.out,
    /Consent Layer is stopped\. Start it: .*consent-layer up/,
  );
  assert.match(status.out, /only reads run/);
  await gateway!.close();
});

void step("uninstall gives the client its own file back", async () => {
  const file = join(home, ".cursor", "mcp.json");
  const gone = await typed("uninstall", "uninstall");
  assert.equal(gone.code, 0, gone.stdout + gone.stderr);
  assert.equal(
    readFileSync(file, "utf8"),
    readFileSync(join(home, "original.json"), "utf8"),
  );
});

void step("up again: the data is still there", async () => {
  const up = await cl("up");
  assert.equal(up.code, 0, up.out);
  // This mark keeps a used database from being started over.
  engine("exec", named("postgres"), "test", "-e", READY);
  const list = await cl("approve");
  assert.ok(list.out.includes(waiting), list.out);
  const audit = await cl("audit");
  assert.equal(audit.code, 0, audit.out);
  const denied = await typed("deny", "deny", waiting);
  assert.equal(denied.code, 0, denied.stdout + denied.stderr);
  assert.ok(!ran().includes("started later@example.com"));
});

void step("after a restart of the computer", async () => {
  if (process.env.RESTART_DOCKER) {
    // The real thing: Docker stops all four and starts them again by itself.
    const restart = spawnSync("sudo", ["systemctl", "restart", "docker"]);
    assert.equal(restart.status, 0, String(restart.stderr));
    await until(
      "Docker to start it",
      async () => (await cl("status")).code === 0,
      120,
    );
    return;
  }
  engine("stop", "-t", "10", ...Object.values(ids()));
  const status = await cl("status");
  assert.equal(status.code, 1);
  assert.match(status.out, /Start it: .*consent-layer up/);
  if (KIND === "podman")
    assert.match(status.out, /Podman does not start it by itself/);
  assert.match(status.out, /only reads run/);
  const up = await cl("up");
  assert.equal(up.code, 0, up.out);
});
