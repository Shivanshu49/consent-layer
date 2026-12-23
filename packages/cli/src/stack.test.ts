import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { createKeys } from "@consent-layer/api/cli";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Engine, Found, Kind } from "./engine.js";
import type { Terminal } from "./install.js";
import { down, status } from "./down.js";
import {
  answers,
  ask,
  checkSource,
  configuration,
  container,
  containerName,
  containers,
  lock,
  locksDirectory,
  SERVICES,
  webPort,
  type Plan,
  type Stack,
} from "./stack.js";
import { up } from "./up.js";

const NAME = "consent-layer-test-unit";
const sha = (c: string) => `x/y@sha256:${c.repeat(64)}`;
const images = {
  postgres: sha("a"),
  redis: sha("b"),
  api: sha("c"),
  web: sha("d"),
};
const stack: Stack = { name: NAME, images };

const FILES = [
  "approver.key", "approver.pub", "service.key", "audit.key", "session.key", "forwarder.key",
  "vapid.key", "data.key", "postgres.password", "postgres-app.password", "redis.password",
  "migration-database.url", "database.url", "audit-checkpoints.log",
]; // prettier-ignore
const plan = (kind: Kind, more: Partial<Plan> = {}): Plan => ({
  stack: { name: NAME, images },
  kind,
  uid: 1000,
  gid: 1000,
  apiPort: 3001,
  webOrigins: ["http://localhost:3000"],
  files: Object.fromEntries(FILES.map((name) => [name, `/keys/${name}`])),
  database: { owner: "consent", name: "consent" },
  ...more,
});
const ALL = ["postgres", "redis", "migrate", "api", "web"] as const;
const command = (name: (typeof ALL)[number], p: Plan) => {
  const { args, image, command: inside } = container(name, p);
  return [...args, image, ...inside];
};

describe.each(["docker", "podman"] as const)("the containers in %s", (kind) => {
  it("publish two ports, on 127.0.0.1 only", () => {
    const ports = (name: (typeof ALL)[number]) =>
      command(name, plan(kind)).filter((arg) => /^(?:-p|--publish)/.test(arg));
    expect(ALL.map(ports)).toEqual([
      [],
      [],
      [],
      ["--publish=127.0.0.1:3001:3001"],
      ["--publish=127.0.0.1:3000:3000"],
    ]);
    expect(
      ALL.flatMap((name) => command(name, plan(kind))).join(" "),
    ).not.toMatch(/publish-all|--network=host|--privileged/);
  });

  it("mount one file each, never approver.key, and the owner's URL in the migration only", () => {
    for (const name of ALL) {
      const args = command(name, plan(kind));
      const text = args.join("\n");
      expect(text).not.toMatch(/^(?:-v|--volume)|bind-create-src/m);
      expect(text).not.toContain("approver.key");
      expect(text).not.toContain("postgres-app.password");
      expect(text.includes("migration-database.url")).toBe(name === "migrate");
      for (const mount of args.filter((arg) => /type=bind/.test(arg))) {
        expect(mount).toMatch(/src=\/keys\/[a-z.-]+,dst=\/[a-z/-]+\/[a-z.-]+/);
        expect(mount.includes(",readonly")).toBe(
          !mount.includes("audit-checkpoints.log"),
        );
      }
    }
  });

  it("of ours are closed off, and use the image and the names of the build", () => {
    for (const name of ["migrate", "api", "web"] as const) {
      const args = command(name, plan(kind));
      expect(args).toEqual(
        expect.arrayContaining([
          "--user=1000:1000",
          "--read-only",
          "--cap-drop=ALL",
          "--security-opt=no-new-privileges",
          `--network=${NAME}`,
          `--network-alias=consent-layer-${name}`,
          "--pull=never",
          name === "web" ? images.web : images.api,
        ]),
      );
      expect(args.includes("--read-only-tmpfs=false")).toBe(kind === "podman");
    }
  });
});

it("publishes the app where its localhost origin says, else on 3000", () => {
  expect(webPort(["http://localhost:3100"])).toBe(3100);
  expect(webPort(["https://pc.tail1.ts.net"])).toBe(3000);
});

it("the development stack publishes on 127.0.0.1 only", () => {
  const file = readFileSync(
    join(import.meta.dirname, "../../../infra/docker-compose.yml"),
    "utf8",
  ).replaceAll("\r", "");
  const ports = [...file.matchAll(/^ {4}ports:\n((?: {6}- .*\n)+)/gm)].flatMap(
    (match) => match[1]!.trim().split("\n"),
  );
  expect(ports).toHaveLength(2);
  for (const port of ports) expect(port.trim()).toMatch(/^- "127\.0\.0\.1:/);
});

interface FakeContainer {
  name: string;
  status?: string;
  labels?: Record<string, string>;
  mounts?: { Name?: string; Source?: string }[];
}
const OURS = { "consent-layer.stack": NAME };

/** An engine that answers questions, and writes down every command that changes something. */
class Fake implements Engine {
  version = "9.9.9";
  selinux = false;
  calls: string[][] = [];
  /** Answers instead: undefined goes on as usual. */
  reply: (args: string[]) => string | null | undefined | Promise<undefined> =
    () => undefined;
  constructor(
    readonly kind: Kind,
    readonly volumes: Record<string, Record<string, string>> = {},
    readonly containers: FakeContainer[] = [],
  ) {}
  async run(args: string[]) {
    const lines = (all: unknown[]) =>
      all
        .map((o) => `${typeof o === "string" ? o : JSON.stringify(o)}\n`)
        .join("");
    const answer = (stdout: string) => ({ status: 0, stdout, stderr: "" });
    const own = await this.reply(args);
    if (own !== undefined) {
      this.calls.push(args);
      return own === null
        ? { status: null, stdout: "", stderr: "" }
        : answer(own);
    }
    const [first, second] = args;
    if (first === "ps")
      return answer(lines(this.containers.map((c) => c.name)));
    if (first === "inspect" && args[2]?.includes(".ID"))
      return answer(
        lines(
          this.containers.map((c) => ({
            id: c.name,
            name: `/${c.name}`,
            status: c.status ?? "running",
            labels: c.labels ?? null,
            mounts: c.mounts ?? null,
          })),
        ),
      );
    if (first === "volume" && second === "ls")
      return answer(lines(Object.keys(this.volumes)));
    if (first === "volume" && second === "inspect")
      return answer(
        lines(
          Object.entries(this.volumes)
            .filter(([name]) => args.includes(name))
            .map(([name, labels]) => ({
              name,
              labels,
              path: `/${this.kind}/volumes/${name}/_data`,
            })),
        ),
      );
    this.calls.push(args);
    return { status: 1, stdout: "", stderr: "the fake ends here" };
  }
}

describe.skipIf(process.platform === "win32")("up, down and status", () => {
  let home: string;
  let keys: string;
  let said: string[];
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "cl-stack-"));
    keys = join(home, ".config", "consent-layer");
    said = [];
    // Ports that nothing else on a developer's machine uses.
    env = { API_PORT: "47101", CONSENT_WEB_ORIGINS: "http://localhost:47100" };
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const io = (): Terminal => ({
    home,
    cwd: home,
    env,
    assets: join(home, "assets"),
    interactive: false,
    print: (line) => said.push(line),
    ask: () => Promise.reject(new Error("no terminal")),
  });
  const ready = (engine: Engine): Found => ({ state: "ready", engine });
  const program = (docker: Found, podman: Found) => ({
    stack,
    installed: true,
    uid: process.getuid!(),
    gid: process.getgid!(),
    locks: join(home, "locks"),
    find: () => Promise.resolve({ docker, podman }),
  });
  const absent: Found = { state: "absent" };
  const makeKeys = () =>
    createKeys({ env, home, cwd: undefined, print: () => {} });
  const pgdata = `${NAME}_pgdata`;

  /** `up` must stop at its first step: nothing started, no key made. */
  async function refused(docker: Found, podman: Found, args: string[] = []) {
    const before = existsSync(keys) ? readdirSync(keys).sort() : [];
    said = [];
    expect(await up(args, io(), program(docker, podman))).toBe(1);
    for (const it of [docker, podman])
      if (it.state === "ready") expect((it.engine as Fake).calls).toEqual([]);
    expect(readdirSync(keys).sort()).toEqual(before);
    const text = said.join("\n");
    expect(text).toContain("Nothing was started or changed.");
    expect(text).toMatch(/Next: .*consent-layer up/);
    return text;
  }

  it("refuse a running container on the data, by volume or by path, in either engine", async () => {
    const mounts = [
      [{ Name: pgdata }],
      [{ Name: `${NAME}_redisdata` }],
      [{ Source: `/docker/volumes/${pgdata}/_data` }],
      [{ Source: `/docker/volumes/${pgdata}/_data/base` }],
    ];
    for (const mount of mounts)
      for (const state of ["running", "paused", "restarting"])
        for (const where of ["docker", "podman"] as const) {
          const other = [
            { name: "infra-postgres-1", status: state, mounts: mount },
          ];
          const text = await refused(
            ready(
              new Fake(
                "docker",
                { [pgdata]: OURS },
                where === "docker" ? other : [],
              ),
            ),
            ready(new Fake("podman", {}, where === "podman" ? other : [])),
          );
          expect(text).toContain("infra-postgres-1");
          expect(text).toContain(`${where} stop infra-postgres-1`);
        }
  });

  it("refuse a running container of our own under another name", async () => {
    const labels = { ...OURS, "consent-layer.config": "x" };
    const text = await refused(
      ready(
        new Fake("docker", { [pgdata]: OURS }, [
          { name: `${NAME}-old`, labels, mounts: [{ Name: pgdata }] },
        ]),
      ),
      absent,
    );
    expect(text).toContain(`docker stop ${NAME}-old`);
  });

  it("refuse data that up did not make, and data in the other engine", async () => {
    const compose = { "com.docker.compose.project": "consent-layer" };
    // Only timers, and no database.
    expect(
      await refused(
        ready(new Fake("docker", { [`${NAME}_redisdata`]: compose })),
        absent,
      ),
    ).toContain("no database of v0.1.0 next to it");
    await makeKeys();
    const old = () => ready(new Fake("docker", { [pgdata]: compose }));
    const both = ready(new Fake("podman", { [pgdata]: compose }));
    expect(await refused(old(), both)).toContain(
      `Docker and Podman both have a volume ${pgdata}`,
    );
    rmSync(home, { recursive: true });
    expect(
      await refused(
        ready(new Fake("docker")),
        ready(new Fake("podman", { [pgdata]: OURS })),
      ),
    ).toContain("up --engine podman");
    expect(
      await refused(
        { state: "refused", why: "Docker does not answer you." },
        ready(new Fake("podman")),
        ["--engine", "podman"],
      ),
    ).toContain("asks you to confirm this, so run it in a terminal");
  });

  /** What a look into the database volume says. */
  const looked = (
    names: string[],
    { version = "16", used = 1, free = 9e9, ours = false } = {},
  ) =>
    // prettier-ignore
    [
      ...names.map((name) => `name ${name}`),
      ...(version ? [`version ${version}`] : []),
      ...(ours ? ["ours yes"] : []),
      ...["control abc", "wants 16", `used ${used}`, `free ${free}`, "end", ""],
    ].join("\n");
  const typing = (...words: string[]): Terminal => ({
    ...io(),
    interactive: true,
    ask: (question) => {
      said.push(question);
      return Promise.resolve(words.shift() ?? "");
    },
  });

  it("go on next to an engine that refuses you only after --engine and the typed words", async () => {
    const podman = () => ready(new Fake("podman"));
    const other: Found = { state: "refused", why: "Docker does not answer you." }; // prettier-ignore
    expect(await refused(other, podman())).toMatch(
      /must know that nothing there uses your data\..*If you know that Docker has no data of Consent Layer, run: .*up --engine podman/,
    );
    const args = ["--engine", "podman"];
    for (const word of ["", "yes", "no data in docker"]) {
      said = [];
      expect(await up(args, typing(word), program(other, podman()))).toBe(1);
      expect(said.join("\n")).toContain("You did not confirm it");
    }
    said = [];
    const words = typing("no data in Docker");
    expect(await up(args, words, program(other, podman()))).toBe(1);
    expect(said.join("\n")).toContain("ok  Checked Podman");
  });

  it("down passes over an engine that refuses you, if settings.json names the other one", async () => {
    await makeKeys();
    const other: Found = { state: "refused", why: "Docker does not answer you." }; // prettier-ignore
    const saved = {
      ...{ version: 1, api_port: 47101, files: {} },
      web_origins: ["http://localhost:47100"],
    };
    for (const [engine, code] of [
      ["podman", 0],
      ["docker", 1],
    ] as const) {
      writeFileSync(join(keys, "settings.json"), JSON.stringify({ ...saved, engine }), { mode: 0o600 }); // prettier-ignore
      said = [];
      const podman = ready(new Fake("podman"));
      expect(await down([], io(), program(other, podman))).toBe(code);
      expect(said.join("\n")).toContain("What runs there was not stopped");
    }
  });

  describe("v0.1.0's volumes", () => {
    const redisdata = `${NAME}_redisdata`;
    const compose = { "com.docker.compose.project": NAME };
    const words = `take over ${pgdata} ${redisdata}`;
    const old = (reply: (args: string[]) => string | null | undefined) => {
      const docker = new Fake("docker", {
        [pgdata]: compose,
        [redisdata]: compose,
      });
      docker.reply = (args) => reply(args) ?? passes(args);
      return docker;
    };
    /** Every command that could write to them. */
    const touched = (docker: Fake) =>
      docker.calls
        .map((args) => args.join(" "))
        .filter((call) => call.includes(pgdata) || call.includes(redisdata))
        .filter((call) => !/src=\S+,readonly/.test(call));
    beforeEach(makeKeys);

    it("are taken over only after the typed words, which name both", async () => {
      const look = (args: string[]) =>
        args.includes("--entrypoint=sh") ? looked(["PG_VERSION"]) : undefined;
      for (const word of ["", "yes", "take over", `take over ${pgdata}`]) {
        const docker = old(look);
        said = [];
        expect(await up([], typing(word), program(ready(docker), absent))).toBe(1); // prettier-ignore
        const text = said.join("\n");
        expect(text).toContain(`${pgdata} and ${redisdata} in Docker`);
        expect(text).toContain("port 47101");
        expect(text).toContain("You did not confirm it");
        expect(text).toContain("Nothing was started or changed");
        expect(touched(docker)).toEqual([]);
      }
      const docker = old(look);
      expect(await up([], io(), program(ready(docker), absent))).toBe(1);
      expect(said.join("\n")).toContain("so run it in a terminal");
      expect(touched(docker)).toEqual([]);
    });

    it("need no words once they were taken over, until v0.1.0 used them again", async () => {
      for (const ours of [true, false]) {
        const docker = old((args) =>
          args.includes("--entrypoint=sh")
            ? looked(["PG_VERSION", "consent-layer.ready"], { ours })
            : undefined,
        );
        said = [];
        await up([], io(), program(ready(docker), absent));
        const text = said.join("\n");
        expect(text.includes("ok  Checked Docker")).toBe(ours);
        expect(text.includes("Your data is from v0.1.0")).toBe(!ours);
        if (!ours) expect(touched(docker)).toEqual([]);
      }
    });

    it("must have a database that this Postgres can read", async () => {
      for (const [version, text] of [
        [
          "15",
          "is from Postgres 15, and this version needs one of Postgres 16",
        ],
        ["", "has no database"],
      ] as const) {
        const docker = old(
          (args) =>
          args.includes("--entrypoint=sh") ? looked([], { version }) : undefined, // prettier-ignore
        );
        said = [];
        await up([], typing(words), program(ready(docker), absent));
        expect(said.join("\n")).toContain(text);
        expect(touched(docker)).toEqual([]);
      }
    });

    it("stay as they are if there is no space, or the copy or the check fails", async () => {
      const network = (args: string[]) => (args[0] === "network" ? "" : undefined); // prettier-ignore
      for (const [text, reply] of [
        [
          "not enough free disk space for a backup: up needs about 600 MB where Docker keeps its volumes, and 98 MB are free",
          () => looked([], { used: 100 * 1024, free: 98 * 1024 - 50 }),
        ],
        // More than any disk of a developer has free.
        [
          `in ${"<keys>"}, and `,
          () => looked([], { used: 2 ** 40, free: 2 ** 43 }),
        ],
        [
          "Cannot copy the data: the fake ends here",
          (args: string[]) =>
            args.join().includes("cp -a") ? undefined : looked([]),
        ],
      ] as const) {
        const docker = old((args) => {
          if (args[0] === "volume" && args[1] === "create") return "";
          if (args[2]?.startsWith("--format={{index")) return NAME;
          if (args.includes("--entrypoint=sh")) return reply(args);
          return args[0] === "create" ? "" : network(args);
        });
        const usual = docker.reply;
        // The copy fails; every other question gets its answer.
        docker.reply = (args) =>
          args.join().includes("cp -a") ? undefined : usual(args);
        said = [];
        await up([], typing(words), program(ready(docker), absent));
        const all = said.join("\n");
        expect(all).toContain(text.replace("<keys>", keys));
        expect(all).toContain("v0.1.0 can use it again: run pnpm infra:up");
        expect(touched(docker)).toEqual([]);
        expect(existsSync(join(keys, "backups"))).toBe(false);
      }
    });
  });

  describe("a take-over that goes on", () => {
    const redisdata = `${NAME}_redisdata`;
    const words = `take over ${pgdata} ${redisdata}`;
    const ours = { "consent-layer.stack": NAME };
    /** An engine on which every step works, up to the API. `more` answers first. */
    const works = (more: (call: string) => string | null | undefined) => {
      const docker = new Fake("docker", { [pgdata]: {}, [redisdata]: {} });
      docker.reply = (args) => {
        const call = args.join(" ");
        const own = more(call);
        if (own !== undefined) return own;
        if (call.includes("name ") || args.includes("--entrypoint=sh"))
          return looked(["PG_VERSION"]);
        if (call.startsWith("volume inspect --format={{index")) return NAME;
        if (call.includes("--check")) return checked({});
        // No test here goes further than this.
        if (call.includes(`--name=${NAME}-api `)) return null;
        if (call.includes("select 1")) return "1";
        if (call.includes("redis-cli")) return "PONG";
        if (["ps", "inspect", "volume"].includes(args[0]!))
          return args[1] === "create" ? "" : undefined;
        return passes(args) ?? "";
      };
      return docker;
    };
    const checked = (more: object) =>
      JSON.stringify({
        pending: 15,
        empty: false,
        checkpoint: 0,
        ...more,
      });
    const go = async (docker: Fake, ...more: string[]) => {
      expect(await up([], typing(words, ...more), program(ready(docker), absent))).toBe(1); // prettier-ignore
      return said.join("\n");
    };
    const calls = (docker: Fake) => docker.calls.map((args) => args.join(" "));
    beforeEach(makeKeys);

    it("never writes to a volume of yours that has the name of its copy", async () => {
      // `docker volume create` says that all is well for a volume that exists.
      const docker = works((call) =>
        call.startsWith("volume inspect --format={{index") ? "\n" : undefined,
      );
      expect(await go(docker)).toContain(
        `${NAME}_backup exists already, and up did not make it`,
      );
      expect(calls(docker).join("\n")).not.toMatch(/cp -a|volume rm/);
    });

    it("does not take an empty database next to a checkpoint log with entries", async () => {
      writeFileSync(join(keys, "audit-checkpoints.log"), "{}\n", {
        mode: 0o600,
      });
      const docker = works((call) =>
        call.includes("--check") ? checked({ empty: true }) : undefined,
      );
      expect(await go(docker)).toContain("The database consent is empty, but");
      expect(calls(docker).join("\n")).not.toContain("pg_dump");
    });

    it("does not go on with a checkpoint log that is not the one of the database", async () => {
      const docker = () =>
        works((call) =>
          call.includes("--check") ? checked({ checkpoint: 30 }) : undefined,
        );
      const first = docker();
      expect(await go(first, "")).toContain("CONSENT_AUDIT_ANCHOR_FILE");
      expect(said.join("\n")).toContain("You did not confirm it");
      expect(said.join("\n")).toContain("v0.1.0 can use it again");
      expect(calls(first).join("\n")).not.toContain("pg_dump");
      // It is lost, and you said so.
      const second = docker();
      await go(second, "no checkpoint log");
      expect(calls(second).join("\n")).toContain("pg_dump");
      // An old one, from before you moved it. Then the right one.
      for (const [seqs, good] of [
        [[3, 300], false],
        [[3, 30], true],
      ] as const) {
        const log = seqs.map((seq) => JSON.stringify({ seq, head_hash: "h" }));
        writeFileSync(join(keys, "audit-checkpoints.log"), log.join("\n"), { mode: 0o600 }); // prettier-ignore
        said = [];
        const third = docker();
        const text = await go(third, "");
        expect(text.includes("does not have the newest one")).toBe(!good);
        expect(calls(third).join("\n").includes("pg_dump")).toBe(good);
      }
    });

    it("does not send you back to v0.1.0 after an up that was killed, before it has looked", async () => {
      // Its Postgres was the last one there, and it did not get as far as consent-layer.ready.
      for (const ours of [true, false]) {
        const docker = works((call) => {
          if (call.includes("name ") || call.includes("--entrypoint=sh"))
            return looked(["PG_VERSION"], { ours, free: 1 });
          return undefined;
        });
        said = [];
        const text = await go(docker);
        expect(text).toContain("not enough free disk space");
        expect(text.includes("up cannot see whether")).toBe(ours);
        expect(text.includes("v0.1.0 can use it again")).toBe(!ours);
      }
    });

    it("keeps v0.1.0 away from the data under each name that compose gives", async () => {
      const docker = works(() => undefined);
      await go(docker);
      const all = calls(docker);
      const at = (text: string) => all.findIndex((call) => call.includes(text));
      for (const name of ["postgres", "redis"]) {
        const held = at(`create --pull=never --network=none --name=${NAME}_${name}_1 `); // prettier-ignore
        expect(held).toBeGreaterThan(-1);
        expect(at(`--name=${NAME}-postgres-1`)).toBeGreaterThan(held);
      }
    });

    it("sends you back to v0.1.0 only if the database is not prepared", async () => {
      for (const [after, back, text] of [
        [15, true, "Your data is as it was"],
        [0, false, "Do not start v0.1.0 again."],
        // The engine does not answer that question either.
        [
          undefined,
          false,
          "Do not start v0.1.0 again before an up has finished",
        ],
      ] as const) {
        let tried = false;
        const docker = works((call) => {
          if (!call.includes("consent-migrate.mjs")) return undefined;
          if (call.includes("--check"))
            return tried && after === undefined
              ? null
              : checked({ pending: tried ? after : 15 });
          tried = true;
          return null; // The engine gave no answer.
        });
        said = [];
        // Else the second one gets the name of the first: both in one second.
        rmSync(join(keys, "backups"), { recursive: true, force: true });
        const all = await go(docker);
        expect(tried, all).toBe(true);
        expect(all).toContain("did not answer in time");
        expect(all.includes("v0.1.0 can use it again")).toBe(back);
        expect(all).toContain(text);
      }
    });

    it("ends a migration step that still runs before the version of before starts again", async () => {
      const labels = { ...ours, "consent-layer.config": "old" };
      const all = (["postgres", "redis", "api", "web"] as const).map(
        (name) => ({
          name: containerName(stack, name),
          labels,
          status: "running",
        }),
      );
      const docker = new Fake(
        "docker",
        { [pgdata]: ours, [redisdata]: ours },
        all,
      );
      const like = works(() => undefined);
      docker.reply = (args) => {
        const call = args.join(" ");
        const it = docker.containers.find(({ name }) => args.at(-1) === name);
        if (args[0] === "stop" && it) it.status = "exited";
        if (args[0] === "start") return null; // Enough to see when.
        if (args[0] === "rm" && it)
          docker.containers.splice(docker.containers.indexOf(it), 1);
        const made = /--name=(\S+-(?:1|migrate))(?= )/.exec(call)?.[1];
        if (args[0] === "run" && made && !call.includes("--check")) {
          docker.containers.push({ name: made, labels, status: "running" });
          // It goes on after the engine gave up.
          if (made.endsWith("-migrate")) return null;
        }
        return like.reply(args);
      };
      writeFileSync(join(keys, "settings.json"), JSON.stringify({ version: 1, engine: "docker", api_port: 47101, web_origins: ["http://localhost:47100"], files: {} }), { mode: 0o600 }); // prettier-ignore
      await go(docker);
      const done = calls(docker);
      const ended = done.lastIndexOf(`rm --force ${NAME}-migrate`);
      const started = done.indexOf(`start ${NAME}-api`);
      expect(ended).toBeGreaterThan(-1);
      expect(started).toBeGreaterThan(ended);
    });
  });

  it("refuse an empty database next to a checkpoint log with entries", async () => {
    await makeKeys();
    writeFileSync(join(keys, "audit-checkpoints.log"), "{}\n", { mode: 0o600 });
    const text = await refused({ state: "stopped" }, ready(new Fake("podman")));
    expect(text).toContain("never starts an empty database");
    expect(text).toContain("Docker is not running: your data may be there");
  });

  it("refuse to make a new key for old data", async () => {
    await makeKeys();
    rmSync(join(keys, "data.key"));
    rmSync(join(keys, "vapid.key"));
    const text = await refused(
      ready(new Fake("docker", { [pgdata]: OURS })),
      absent,
    );
    expect(text).toMatch(/missing in .*: vapid\.key, data\.key\. .*backup/);
  });

  it("refuse a name that another container has, a port in use and equal ports", async () => {
    expect(
      await refused(
        ready(
          new Fake("docker", {}, [{ name: `${NAME}-api`, status: "exited" }]),
        ),
        absent,
      ),
    ).toContain("already has the name");
    const server = createServer().listen(47101, "127.0.0.1");
    await new Promise((done) => server.once("listening", done));
    try {
      expect(await refused(ready(new Fake("docker")), absent)).toContain(
        "Port 47101, for the API, is in use",
      );
    } finally {
      server.close();
    }
    env.API_PORT = "47100";
    expect(await refused(ready(new Fake("docker")), absent)).toContain(
      "cannot both use port 47100",
    );
  });

  it("refuse root, a build without images, and unknown options", async () => {
    const docker = program(ready(new Fake("docker")), absent);
    expect(await up([], io(), { ...docker, uid: 0 })).toBe(1);
    expect(said.join()).toContain("without sudo");
    const none = { name: "consent-layer", images: { ...images, api: null } };
    expect(await up([], io(), { ...docker, stack: none })).toBe(1);
    expect(said.join()).toContain("no container images");
    for (const args of [
      ["--image", "evil.example/api"],
      ["--name", "x"],
      ["--network", "host"],
      ["--engine", "ssh://x"],
      ["--engine"],
    ])
      expect(await up(args, io(), docker), args.join(" ")).toBe(2);
    expect(existsSync(keys)).toBe(false);
  });

  it("list what was done, what runs and what to do next if a step fails", async () => {
    const docker = new Fake("docker");
    expect(await up([], io(), program(ready(docker), absent))).toBe(1);
    const text = said.join("\n");
    // The fake has no images and refuses the download.
    expect(docker.calls.at(-1)).toEqual(["pull", expect.any(String)]);
    expect(text).toContain("Not finished: Cannot download");
    expect(text).toMatch(
      /Done before that:\n {2}Checked Docker[^]*key files and settings/,
    );
    expect(text).toContain("Nothing of Consent Layer runs.");
    expect(text).toContain("only reads run");
    expect(text).toMatch(/Next: correct that, then run ~?\S*consent-layer up/);
  });

  it("refuse a second one at the same time", async () => {
    let second: Promise<number> | undefined;
    const slow = new Fake("docker");
    slow.reply = async (args) => {
      if (args[0] !== "image") return undefined;
      second ??= up([], io(), program(ready(new Fake("docker")), absent));
      await second;
      return undefined;
    };
    await up([], io(), program(ready(slow), absent));
    expect(await second).toBe(1);
    expect(said.join("\n")).toContain("Another command is at work");
  });

  it("take one lock for each user and stack, whatever the key directory is", async () => {
    const unlock = await lock(stack, join(home, "locks"));
    try {
      env.XDG_CONFIG_HOME = join(home, "elsewhere");
      mkdirSync(env.XDG_CONFIG_HOME);
      for (const run of [up, down]) {
        said = [];
        const docker = new Fake("docker");
        expect(await run([], io(), program(ready(docker), absent))).toBe(1);
        expect(said.join("\n")).toContain("Another command is at work");
        expect(docker.calls).toEqual([]);
      }
      // Another stack has a lock of its own.
      (await lock({ name: `${NAME}-2` }, join(home, "locks")))();
    } finally {
      unlock();
    }
  });

  it("keep the lock where no variable can move it", () => {
    const path = join(userInfo().homedir, ".local", "state", "consent-layer");
    const names = ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "TMPDIR"];
    const before = names.map((name) => process.env[name]);
    try {
      for (const name of names) process.env[name] = home;
      expect(locksDirectory()).toBe(path);
    } finally {
      names.forEach((name, i) => {
        if (before[i] === undefined) delete process.env[name];
        else process.env[name] = before[i];
      });
    }
  });

  /** Lets `up` pass the images, the mount check and the network. */
  const passes = (args: string[]) => {
    if (["image", "network", "create"].includes(args[0]!)) return "";
    if (args[0] === "run" && args.join().includes(".mount-check"))
      return `${process.getuid!()} 600 ${readFileSync(join(keys, ".mount-check"), "utf8")}`;
    return undefined;
  };

  it("start over a database that was never ready, and no other", async () => {
    await makeKeys();
    for (const { madeBy = "up", says, log = "", over } of [
      { says: looked(["PG_VERSION"]), over: true },
      { says: looked(["consent-layer.ready"]), over: false },
      // No clear answer.
      { says: "", over: false },
      { says: "name PG_VERSION\n", over: false },
      { says: null, over: false },
      // A volume that you labelled by hand, for example from a backup.
      { madeBy: "", says: looked([]), over: false },
      // Checkpoints: this database was used.
      { says: looked([]), log: "1 checkpoint\n", over: false },
    ]) {
      said = [];
      writeFileSync(join(keys, "audit-checkpoints.log"), log, { mode: 0o600 });
      const docker = new Fake("docker", {
        [pgdata]: { ...OURS, "consent-layer.made-by": madeBy },
      });
      docker.reply = (args) => {
        if (args.includes("--entrypoint=sh")) return says;
        return args.join(" ") === `volume rm ${pgdata}` ? "" : passes(args);
      };
      await up([], io(), program(ready(docker), absent));
      const removed = docker.calls.some(
        (args) => args.join(" ") === `volume rm ${pgdata}`,
      );
      expect(removed).toBe(over);
      expect(said.join("\n").includes("Starting it over")).toBe(over);
    }
  });

  it("wait for a first start that goes on without up, and start over only one that ended", async () => {
    await makeKeys();
    for (const { answers: said, state, over } of [
      // Not listening yet, then ready.
      { answers: ["", "", "1\n"], state: ["running 0"], over: false },
      // It listens, and there is no database.
      { answers: ["", "none\n"], state: ["running 0"], over: true },
      // It stops and starts again and again.
      { answers: [""], state: ["running 0", "running 1"], over: true },
      { answers: [""], state: ["running 0", "restarting 0"], over: true },
    ]) {
      const docker = new Fake(
        "docker",
        { [pgdata]: { ...OURS, "consent-layer.made-by": "up" } },
        [{ name: `${NAME}-postgres-1`, labels: OURS }],
      );
      const next = (list: string[]) =>
        list.length > 1 ? list.shift()! : list[0]!;
      docker.reply = (args) => {
        if (args.includes("--entrypoint=sh")) return looked(["PG_VERSION"]);
        if (args[0] === "exec") return next(said);
        if (args[0] === "inspect" && args.join().includes("RestartCount"))
          return next(state);
        if (args[0] === "stop" || args[0] === "rm") return "";
        return args.join(" ") === `volume rm ${pgdata}` ? "" : passes(args);
      };
      await up([], io(), program(ready(docker), absent));
      const removed = docker.calls.some(
        (args) => args.join(" ") === `volume rm ${pgdata}`,
      );
      expect(removed).toBe(over);
    }
  });

  it("save the settings also if everything runs already", async () => {
    // The first run writes the hashes that the containers must have.
    await makeKeys();
    const api = createHttpServer((_, reply) => reply.end('{"status":"ok"}'));
    const web = createHttpServer((_, reply) => reply.end('{"status":"ok"}'));
    api.listen(47101, "127.0.0.1");
    web.listen(47100, "127.0.0.1");
    await Promise.all(
      [api, web].map((it) => new Promise((done) => it.once("listening", done))),
    );
    try {
      writeFileSync(join(keys, "audit-checkpoints.log"), "", { mode: 0o600 });
      const moved = join(home, "moved.key");
      renameSync(join(keys, "approver.key"), moved);
      chmodSync(moved, 0o600);
      env.CONSENT_APPROVER_SECRET_FILE = moved;
      const now = plan("docker", {
        uid: process.getuid!(),
        gid: process.getgid!(),
        apiPort: 47101,
        webOrigins: ["http://localhost:47100"],
        files: Object.fromEntries(
          FILES.map((name) => [name, join(keys, name)]),
        ),
        database: { owner: "consent", name: "consent" },
      });
      const docker = new Fake(
        "docker",
        { [pgdata]: OURS, [`${NAME}_redisdata`]: OURS },
        [
          ...SERVICES.map((name) => ({
            name: containerName(stack, name),
            labels: {
              ...OURS,
              "consent-layer.config": configuration(name, now),
              ...(name === "api" ? { "consent-layer.port": "47101" } : {}),
              ...(name === "web" ? { "consent-layer.port": "47100" } : {}),
            },
          })),
          { name: `${NAME}_redis_1`, labels: OURS, status: "created" },
        ],
      );
      docker.reply = passes;
      expect(await up([], io(), program(ready(docker), absent))).toBe(0);
      // A prune removed one of the two that only hold a name.
      const changes = docker.calls.filter(([first]) => first !== "image");
      expect(changes.map((args) => args.slice(0, 4))).toEqual([
        [
          "create",
          "--pull=never",
          "--network=none",
          `--name=${NAME}_postgres_1`,
        ],
      ]);
      expect(
        JSON.parse(readFileSync(join(keys, "settings.json"), "utf8")),
      ).toEqual({
        version: 1,
        engine: "docker",
        api_port: 47101,
        web_origins: ["http://localhost:47100"],
        files: { CONSENT_APPROVER_SECRET_FILE: moved },
      });
    } finally {
      api.close();
      web.close();
    }
  });

  it("list the containers again if another one was removed meanwhile, and only then", async () => {
    const list = async (message: string, times: number) => {
      const docker = new Fake("docker", {}, [{ name: "someone" }]);
      const usual = docker.run.bind(docker);
      let failed = 0;
      docker.run = async (args) =>
        failed < times
          ? (failed++, { status: 125, stdout: "", stderr: message })
          : usual(args);
      return containers(docker).then(
        (all) => all.map((c) => c.name).join(),
        () => `refused after ${failed}`,
      );
    };
    expect(await list("Error: no such container abc", 2)).toBe("someone");
    expect(await list("Error: No such container: abc", 99)).toBe(
      "refused after 10",
    );
    expect(await list("permission denied", 99)).toBe("refused after 1");
  });

  it("look at the volumes again after the download", async () => {
    const docker = new Fake("docker");
    docker.reply = (args) => {
      // pnpm infra:up and infra:down while the images came.
      if (args[0] === "image") docker.volumes[pgdata] = {};
      return passes(args);
    };
    expect(await up([], io(), program(ready(docker), absent))).toBe(1);
    expect(said.join("\n")).toContain("was made while up ran, and not by it");
    const starts = docker.calls.filter((args) => args.includes("--detach"));
    expect(starts).toEqual([]);
  });

  it("keep the saved ports while a stack runs on them and a step fails", async () => {
    env = {};
    await makeKeys();
    const saved = {
      version: 1,
      engine: "docker",
      api_port: 47105,
      web_origins: ["http://localhost:47104"],
      files: {},
    };
    const file = join(keys, "settings.json");
    writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
    const docker = new Fake("docker", { [pgdata]: OURS }, [
      { name: `${NAME}-api`, labels: OURS },
    ]);
    // Later: the old API cannot be stopped, so it still runs on the old port.
    const stuck = (args: string[]) =>
      ["stop", "kill"].includes(args[0]!) ? null : passes(args);
    // CONSENT_API_URL is for the other commands: it does not change the port here.
    env = { CONSENT_API_URL: "http://127.0.0.1:47199" };
    for (const port of [undefined, "47101"]) {
      said = [];
      if (port) env.API_PORT = port;
      env.CONSENT_WEB_ORIGINS = "http://localhost:47104";
      expect(await up([], io(), program(ready(docker), absent))).toBe(1);
      expect(said.join("\n")).toContain("Cannot download");
      expect(said.join("\n")).toContain("give them again");
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(saved);
    }
    docker.reply = stuck;
    said = [];
    expect(await up([], io(), program(ready(docker), absent))).toBe(1);
    expect(said.join("\n")).toContain(`Cannot stop ${NAME}-api`);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(saved);
    docker.reply = () => undefined;
    // Nothing runs: they are saved at once, and the port of before stays without API_PORT.
    docker.containers.length = 0;
    delete env.API_PORT;
    await up([], io(), program(ready(docker), absent));
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(saved);
  });

  it("refuse a Redis password that Redis would print", async () => {
    await makeKeys();
    for (const bad of ["correct horse", "a'b", 'a"b', "a\\b", "\nabc"]) {
      said = [];
      writeFileSync(join(keys, "redis.password"), bad, { mode: 0o600 });
      const docker = new Fake("docker");
      expect(await up([], io(), program(ready(docker), absent))).toBe(1);
      expect(docker.calls).toEqual([]);
      expect(said.join("\n")).toContain("setup --rotate redis.password");
      expect(said.join("\n")).not.toContain(bad.trim());
    }
  });

  it("say why, and not that the engine was slow, if a step in a container fails", async () => {
    const engine = (status: number | null, stdout: string, stderr = "") =>
      ({
        kind: "docker",
        run: () => Promise.resolve({ status, stdout, stderr }),
      }) as unknown as Engine;
    await expect(
      ask(engine(1, "Migration failed: x\n", "a warning\n"), "No", ["run"]),
    ).rejects.toThrow("No: a warning Migration failed: x");
    await expect(ask(engine(1, "y\n"), "No", ["pull"])).rejects.toThrow(
      "No: no reason was given",
    );
    await expect(ask(engine(null, ""), "No", ["run"])).rejects.toThrow(
      "No: Docker did not answer in time.",
    );
  });

  it("do not wait for an API that takes a call and never answers", async () => {
    const server = createServer().listen(47101, "127.0.0.1");
    await new Promise((done) => server.once("listening", done));
    try {
      const start = Date.now();
      const settings = { api_port: 47101, web_origins: [] };
      expect(await answers("api", settings)).toBe(false);
      expect(Date.now() - start).toBeLessThan(8000);
    } finally {
      server.close();
    }
  }, 10_000);

  it("say that the lock file is damaged, not that another up runs", async () => {
    await makeKeys();
    mkdirSync(join(home, "locks"));
    writeFileSync(join(home, "locks", `${NAME}.lock`), "garbage ".repeat(20));
    const text = await refused(ready(new Fake("docker")), absent);
    expect(text).toContain("Cannot use the lock file");
    expect(text).not.toContain("Another command");
  });

  it("stop an engine that shows key files with another owner, before any key is mounted", async () => {
    const docker = new Fake("docker");
    docker.reply = (args) =>
      args[0] === "image" ? "" : args[0] === "run" ? "0 644 x" : undefined;
    expect(await up([], io(), program(ready(docker), absent))).toBe(1);
    expect(said.join("\n")).toContain("No key was mounted");
    const runs = docker.calls.filter(([first]) => first === "run");
    expect(runs[0]).toContain(`--name=${NAME}-check`);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.join(" ")).not.toMatch(/\.key|\.url|\.password/);
    expect(existsSync(join(keys, ".mount-check"))).toBe(false);
  });

  it("down kills what does not stop, goes on after a problem, and keeps the data", async () => {
    const docker = new Fake("docker", { [pgdata]: OURS }, [
      ...["web", "api", "redis", "postgres"].map((name) => ({
        name: containerName(stack, name),
        labels: OURS,
      })),
      { name: `${NAME}_postgres_1`, labels: OURS, status: "created" },
      { name: "someone-else" },
    ]);
    docker.reply = (args) => {
      if (args[0] === "stop") return args.at(-1)!.endsWith("-api") ? null : "";
      if (args[0] === "exec") return "gmail.send\u001b[2J\n";
      return "";
    };
    // The questions still get the usual answers.
    const change = docker.reply;
    docker.reply = (args) =>
      ["ps", "inspect", "volume"].includes(args[0]!) ? undefined : change(args);
    expect(await down([], io(), program(ready(docker), absent))).toBe(0);
    const calls = docker.calls.map((args) => args.join(" "));
    expect(calls).toContain(`kill ${NAME}-api`);
    expect(calls).toContain(`stop -t 30 ${NAME}-postgres-1`);
    // The question about calls comes after the API and before Postgres stops.
    const at = (text: string) =>
      calls.findIndex((call) => call.startsWith(text));
    expect(at(`rm --force ${NAME}-api`)).toBeLessThan(at("exec"));
    expect(at("exec")).toBeLessThan(at(`stop -t 30 ${NAME}-postgres-1`));
    // It keeps v0.1.0 away for as long as our Postgres is there.
    expect(at(`rm --force ${NAME}-postgres-1`)).toBeLessThan(
      at(`rm --force ${NAME}_postgres_1`),
    );
    expect(calls.join("\n")).not.toMatch(/volume|someone-else/);
    const text = said.join("\n");
    expect(text).toContain("1 call(s) had not reported a result: gmail.send.");
    expect(text).toContain("only reads run");
  });

  it("down removes the copies that a killed up left, also if nothing else is there", async () => {
    const docker = new Fake("docker");
    docker.reply = (args) =>
      args[0] === "volume" && args[1] === "rm"
        ? ""
        : args.includes(`--filter=label=consent-layer.stack=${NAME}`)
          ? `${NAME}_backup\n${NAME}_restore\n${NAME}_pgdata\n`
          : undefined;
    expect(await down([], io(), program(ready(docker), absent))).toBe(0);
    expect(docker.calls.map((args) => args.join(" "))).toContain(
      `volume rm ${NAME}_backup ${NAME}_restore`,
    );
  });

  it("status shows the backups: how many, how large and where", async () => {
    await makeKeys();
    const all = join(keys, "backups");
    for (const name of [
      "2026-12-22T10-00-00Z",
      "2026-12-23T10-00-00Z",
      ".unfinished",
    ]) {
      // prettier-ignore
      mkdirSync(join(all, name), { recursive: true });
      writeFileSync(join(all, name, "database.dump"), "x".repeat(1024 * 1024));
    }
    const docker = new Fake("docker", {}, [
      { name: `${NAME}-api`, labels: OURS, status: "exited" },
    ]);
    await status([], io(), program(ready(docker), absent));
    expect(said.join("\n")).toContain(
      `Backups            2, 3.0 MB together, in ${all}. The newest: 2026-12-23T10-00-00Z`,
    );
  });

  it("down does not say that all is stopped if it cannot know", async () => {
    await makeKeys();
    const file = join(keys, "settings.json");
    const saved = {
      version: 1,
      engine: "docker",
      api_port: 47101,
      web_origins: ["http://localhost:47100"],
      files: {},
    };
    writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
    const none = ready(new Fake("podman"));
    expect(await down([], io(), program({ state: "stopped" }, none))).toBe(1);
    expect(said.join("\n")).toContain("cannot see whether Consent Layer is");
    expect(said.join("\n")).not.toContain("Consent Layer is not running");
    // The same with a settings.json that says nothing.
    writeFileSync(file, "{", { mode: 0o600 });
    said = [];
    expect(await down([], io(), program({ state: "stopped" }, none))).toBe(1);
    expect(said.join("\n")).toContain("cannot see whether Consent Layer is");
    writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });

    const server = createHttpServer((_, reply) =>
      reply.end('{"status":"ok"}'),
    ).listen(47101, "127.0.0.1");
    await new Promise((done) => server.once("listening", done));
    said = [];
    try {
      const empty = ready(new Fake("docker"));
      expect(await down([], io(), program(empty, none))).toBe(1);
      expect(said.join("\n")).toContain("something answers on");
    } finally {
      server.close();
    }
  });

  it("down names a running call also if the API had stopped, and leaves another's network", async () => {
    const docker = new Fake("docker", { [pgdata]: OURS }, [
      { name: `${NAME}-api`, labels: OURS, status: "exited" },
      { name: `${NAME}-postgres-1`, labels: OURS },
    ]);
    docker.reply = (args) => {
      if (args[0] === "exec") return "gmail.send\n";
      if (args[0] === "network")
        return args.some((arg) => arg.includes("filter")) ? "" : `${NAME}\n`;
      return ["ps", "inspect", "volume"].includes(args[0]!) ? undefined : "";
    };
    expect(await down([], io(), program(ready(docker), absent))).toBe(0);
    expect(said.join("\n")).toContain("gmail.send");
    expect(docker.calls.map((args) => args.join(" "))).not.toContain(
      `network rm ${NAME}`,
    );
  });

  it("status does not say that a paused container runs", async () => {
    await makeKeys();
    const docker = new Fake(
      "docker",
      {},
      ["postgres", "redis", "api", "web"].map((name) => ({
        name: containerName(stack, name),
        labels: OURS,
        status: name === "postgres" ? "paused" : "running",
      })),
    );
    expect(await status([], io(), program(ready(docker), absent))).toBe(1);
    expect(said.join("\n")).toMatch(/Postgres +paused/);
  });

  it("status says that Podman is stopped and names the command", async () => {
    await makeKeys();
    const stopped = ["postgres", "redis", "api", "web"].map((name) => ({
      name: containerName(stack, name),
      labels: OURS,
      status: "exited",
    }));
    const podman = ready(new Fake("podman", {}, stopped));
    expect(await status([], io(), program(absent, podman))).toBe(1);
    const text = said.join("\n");
    expect(text).toMatch(
      /Consent Layer is stopped\. Start it: \S*consent-layer up/,
    );
    expect(text).toContain("Podman does not start it by itself");
    expect(text).toContain("only reads run");
  });

  it("mount sources must be your own regular files, chmod 600", () => {
    mkdirSync(keys, { recursive: true });
    const uid = process.getuid!();
    const path = join(keys, "data.key");
    expect(() => checkSource("data.key", path, uid)).toThrow("is missing");
    writeFileSync(path, "x", { mode: 0o600 });
    checkSource("data.key", path, uid);
    expect(() => checkSource("data.key", path, uid + 1)).toThrow("not by you");
    chmodSync(path, 0o640);
    expect(() => checkSource("data.key", path, uid)).toThrow("mode 640");
    const link = join(keys, "link");
    symlinkSync(path, link);
    expect(() => checkSource("data.key", link, uid)).toThrow("is a link");
    expect(() => checkSource("data.key", keys, uid)).toThrow("not a file");
    const comma = join(keys, "a,dst=b");
    writeFileSync(comma, "x", { mode: 0o600 });
    expect(() => checkSource("data.key", comma, uid)).toThrow("a comma");
  });
});
