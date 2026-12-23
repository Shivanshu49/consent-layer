import { randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";

import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createKeys } from "@consent-layer/api/cli";
import {
  ABORTED_EXIT,
  PromptAborted,
  auditAnchorFile,
  consentCommand,
  forTerminal,
  installedCommand,
  keyDirectory,
  parseWebOrigins,
} from "@consent-layer/core";
import { z } from "zod";
import {
  execute,
  findEngines,
  pick,
  StackError,
  TITLE,
  type Engine,
} from "./engine.js";
import { movedFiles, type Terminal } from "./install.js";
import {
  keyFiles,
  Port,
  readSettings,
  writeSettings,
  type Settings,
} from "./settings.js";

import {
  SERVICES,
  type Service,
  NAMES,
  MARK,
  CONFIG,
  VOLUME_ID,
  AUDIT_LOG,
  PG_DATA,
  DATA,
  MOUNTS,
  bind,
  confined,
  configuration,
  ask,
  containers,
  type Container,
  volumes,
  type Volume,
  lines,
  runs,
  isOurs,
  type Engines,
  checkUnused,
  portIsFree,
  database,
  lock,
  makeKeyDirectory,
  answers,
  appAddress,
  remove,
  grace,
  running,
  list,
  capital,
  checkSource,
  container,
  webPort,
  type Plan,
  type Program,
  type Stack,
} from "./stack.js";

const Options = z.union([
  z.tuple([]).transform(() => undefined),
  z
    .tuple([z.literal("--engine"), z.enum(["docker", "podman"])])
    .transform(([, engine]) => engine),
]);

/** Copies this package to the key directory, all of it: the gateway and the hook come from there. */
function installCommand(io: Terminal, keys: string) {
  for (const name of readdirSync(keys))
    if (/^\.bin-[0-9a-f]{8}(?:-old)?$/.test(name))
      rmSync(join(keys, name), { recursive: true, force: true });
  const bin = join(keys, "bin");
  if (existsSync(bin) && realpathSync(bin) === realpathSync(io.assets))
    throw new StackError(
      `Type the installed command's own path, not a link to it: ${consentCommand("up", { env: io.env, home: io.home })}`,
    );
  const temp = join(keys, `.bin-${randomBytes(4).toString("hex")}`);
  cpSync(io.assets, temp, { recursive: true, dereference: true });
  chmodSync(temp, 0o700);
  renameSync(join(temp, "consent-layer.mjs"), join(temp, "consent-layer"));
  chmodSync(join(temp, "consent-layer"), 0o755);
  if (lstatSync(bin, { throwIfNoEntry: false })) renameSync(bin, `${temp}-old`);
  renameSync(temp, bin);
  rmSync(`${temp}-old`, { recursive: true, force: true });
}

/** Asks Postgres for the database itself: after a first start that was cut off it has none. */
const DATABASE_READY =
  'pg_isready -q -h 127.0.0.1 && psql -X -q -At -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "select 1"';

export async function up(
  args: string[],
  io: Terminal,
  { stack: built, installed, find = findEngines, ...ids }: Program,
): Promise<number> {
  const { env, home } = io;
  const print = (text: string) => {
    for (const line of text.split("\n")) io.print(forTerminal(line, 600));
  };
  const command = (name: string) =>
    consentCommand(name, { packaged: true, env, home });
  const options = Options.safeParse(args);
  if (!options.success) {
    print("Usage: consent-layer up [--engine docker|podman]");
    return 2;
  }
  const uid = ids.uid ?? process.getuid!();
  const gid = ids.gid ?? process.getgid!();
  if (uid === 0) {
    print(
      "Run up as yourself, without sudo: your keys and the containers must belong to you. Nothing was changed.",
    );
    return 1;
  }
  const { api, web, postgres, redis } = built?.images ?? {};
  if (!built || !api || !web || !postgres || !redis) {
    print(
      "This build has no container images, so it cannot start Consent Layer. Use a published version: npx consent-layer up. Nothing was changed.",
    );
    return 1;
  }
  const stack = { name: built.name, images: { api, web, postgres, redis } };
  if (process.platform === "darwin")
    print("up is not tested on macOS yet. Tell us what you see.");

  const stop = new AbortController();
  const { signal } = stop;
  const onSignal = () => {
    if (signal.aborted) {
      print(`Stopped at once. See what runs: ${command("status")}`);
      process.exit(ABORTED_EXIT);
    }
    print(
      "Stopping as soon as this step can stop. Press Ctrl-C again to stop at once.",
    );
    stop.abort();
  };
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(name, onSignal);

  const done: string[] = [];
  let doing = "";
  /** One step. Its text is what was done, for the list if a later step fails. */
  const step = async (what: string, work: () => Promise<string | void>) => {
    doing = what;
    signal.throwIfAborted();
    const text = await work();
    if (!text) return;
    done.push(text);
    print(`  ok  ${text}`);
  };
  let engine: Engine | undefined;
  let owner: string | undefined;
  let unlock: (() => void) | undefined;
  let commandIsThere = installed;
  const keys = keyDirectory(env, home);

  try {
    let found!: Engines;
    let settings!: Settings;
    let plan!: Plan;
    let existing!: Volume[];
    let mine!: Container[];
    const own = (name: Service | "migrate") =>
      mine.find((c) => c.name === `${stack.name}-${name}`);
    const refresh = async () => {
      const all = await containers(engine!);
      mine = all.filter(isOurs(stack));
      const names = [...SERVICES, "migrate"].map((n) => `${stack.name}-${n}`);
      const taken = all.find(
        (c) => names.includes(c.name) && !isOurs(stack)(c),
      );
      if (taken)
        throw new StackError(
          `Another container already has the name ${taken.name}. Rename or remove it first.`,
        );
    };
    const volume = (data: string) =>
      existing.find(({ name }) => name === `${stack.name}_${data}`);

    await step(
      "Check Docker or Podman, your data, keys and ports",
      async () => {
        found = await find(env);
        makeKeyDirectory(keys, uid);
        unlock = await lock(keys);
        const saved = readSettings(env, home);
        engine = pick(found, options.data ?? saved?.engine);
        const other = found[engine.kind === "docker" ? "podman" : "docker"];
        if (other.state === "refused")
          throw new StackError(
            `${other.why} up must know that nothing there uses your data. Stop that engine, or let your user use it, then try again.`,
          );
        await checkUnused(found, engine, stack);
        existing = await volumes(engine, stack);
        const elsewhere =
          other.state === "ready" ? await volumes(other.engine, stack) : [];
        const database = `${stack.name}_${PG_DATA}`;
        if (
          !volume(PG_DATA) &&
          elsewhere.some(({ name }) => name === database)
        ) {
          const kind = engine.kind === "docker" ? "podman" : "docker";
          throw new StackError(
            `Your data is in ${TITLE[kind]} (the volume ${database}), not in ${TITLE[engine.kind]}. Use it: ${command(`up --engine ${kind}`)}`,
          );
        }
        const foreign = existing.find(
          ({ labels }) => labels[MARK] !== stack.name,
        );
        if (foreign)
          throw new StackError(
            `up did not make the volume ${foreign.name}. If it is from pnpm infra:up (v0.1.0), this version cannot take it over yet: go on with that version. Your data is unchanged.`,
          );
        const log = auditAnchorFile(env, home);
        if (
          !volume(PG_DATA) &&
          (statSync(log, { throwIfNoEntry: false })?.size ?? 0) > 0
        )
          throw new StackError(
            `The audit checkpoint log (${log}) has entries, but there is no database volume ${database}. up never starts an empty database next to it. ${
              other.state === "stopped"
                ? `${TITLE[engine.kind === "docker" ? "podman" : "docker"]} is not running: your data may be there. Start it and try again. `
                : ""
            }Find your data first. If you deleted it on purpose, rename that log, then try again.`,
          );
        if (volume(PG_DATA)) {
          // approver.pub is made from approver.key, so setup may do that again.
          const missing = Object.entries(keyFiles(env, home)).filter(
            ([name, path]) => name !== "approver.pub" && !existsSync(path),
          );
          if (missing.length)
            throw new StackError(
              `Your data is there, but these key files are missing: ${missing.map(([, path]) => path).join(", ")}. New ones would not open it. Put them back from a backup, then try again.`,
            );
        }
        await refresh();
        const apiPort = Port.safeParse(env.API_PORT || 3001);
        if (!apiPort.success)
          throw new StackError("API_PORT must be a port number (1-65535).");
        const { webOrigins } = parseWebOrigins(env.CONSENT_WEB_ORIGINS);
        const ports = { api: apiPort.data, web: webPort(webOrigins) };
        if (ports.api === ports.web)
          throw new StackError(
            `The API and the approvals app cannot both use port ${ports.api}. Change API_PORT or CONSENT_WEB_ORIGINS.`,
          );
        const before = saved && {
          api: saved.api_port,
          web: webPort(saved.web_origins),
        };
        const up = running(stack, mine);
        for (const name of ["api", "web"] as const) {
          if (up.includes(name) && before?.[name] === ports[name]) continue;
          if (await portIsFree(ports[name])) continue;
          throw new StackError(
            `Port ${ports[name]}, for ${NAMES[name]}, is in use by another program or not allowed. Stop that program, or choose another port: ${
              name === "api"
                ? "API_PORT=3101"
                : "CONSENT_WEB_ORIGINS=http://localhost:3100"
            } ${command("up")}`,
          );
        }
        settings = {
          version: 1,
          engine: engine.kind,
          api_port: ports.api,
          web_origins: webOrigins,
          files: {},
          ...(saved?.creating_database
            ? { creating_database: saved.creating_database }
            : {}),
        };
        return `Checked ${TITLE[engine.kind]} ${engine.version}, your data, keys and ports`;
      },
    );

    if (!installed)
      await step("Install the command", () => {
        installCommand(io, keys);
        commandIsThere = true;
        return Promise.resolve(
          `Installed the command: ${installedCommand(env, home)}`,
        );
      });

    await step("Create the key files", async () => {
      const problems = await createKeys({
        env,
        home,
        cwd: undefined,
        uid,
        ...(io.interactive ? { ask: (question) => io.ask(question) } : {}),
        print: (line) => {
          if (!/^ {2}kept |^Consent Layer setup: /.test(line)) print(line);
        },
      });
      if (problems)
        throw new StackError(
          `${problems} problem(s) with the key files. Each line above says what to do.`,
        );
      settings.files = movedFiles(env);
      const names = database(env, home);
      owner = names.owner;
      const log = auditAnchorFile(env, home);
      if (!existsSync(log)) writeFileSync(log, "", { mode: 0o600, flag: "wx" });
      plan = {
        stack,
        kind: engine!.kind,
        uid,
        gid,
        apiPort: settings.api_port,
        webOrigins: settings.web_origins,
        files: { ...keyFiles(env, home), [AUDIT_LOG]: log },
        database: names,
        ...(env.XDG_CONFIG_HOME ? { hostCommand: command("").trim() } : {}),
      };
      for (const name of new Set(Object.values(MOUNTS).flat()))
        checkSource(name, plan.files[name]!, uid);
      writeSettings(env, home, settings);
      return `The key files and settings are in ${keys}`;
    });

    await step("Download the images", async () => {
      const missing: string[] = [];
      for (const image of new Set(Object.values(stack.images)))
        if ((await engine!.run(["image", "inspect", image])).status !== 0)
          missing.push(image);
      for (const image of missing) {
        print(`      Downloading ${image}`);
        await ask(engine!, `Cannot download ${image}`, ["pull", image], {
          ms: 30 * 60_000,
          signal,
        });
      }
      return missing.length
        ? `Downloaded ${missing.length} image(s)`
        : "All images are on this machine";
    });

    // A database that was never ready holds nothing: its first start was cut off. Only `up` itself
    // writes both ids, and a used database has checkpoints: anything else is never thrown away.
    const unfinished =
      settings.creating_database !== undefined &&
      volume(PG_DATA)?.labels[VOLUME_ID] === settings.creating_database &&
      statSync(plan.files[AUDIT_LOG]!).size === 0;
    const wanted = Object.fromEntries(
      SERVICES.map((name) => [name, configuration(name, plan)]),
    ) as Record<Service, string>;
    const same = (name: Service) => {
      const it = own(name);
      return !!it && runs(it) && it.labels[CONFIG] === wanted[name];
    };
    // The API needs the other two, and nothing may use the database while it is prepared.
    const core =
      !unfinished && (["postgres", "redis", "api"] as const).every(same);

    const start = async (name: Service) => {
      const old = own(name);
      if (old) await remove(engine!, old, grace(old.name));
      const { args: options, image, command: inside } = container(name, plan);
      const id = await ask(engine!, `Cannot start ${NAMES[name]}`, [
        "run",
        "--detach",
        `--label=${CONFIG}=${wanted[name]}`,
        ...options,
        image,
        ...inside,
      ]);
      return id.trim();
    };
    const until = async (
      name: Service,
      id: string,
      seconds: number,
      probe: () => Promise<boolean>,
    ) => {
      const end = Date.now() + seconds * 1000;
      while (!(await probe())) {
        signal.throwIfAborted();
        const state = await engine!.run([
          "inspect",
          "--type=container",
          "--format={{.State.Status}} {{.RestartCount}}",
          id,
        ]);
        const [status, restarts] = state.stdout.trim().split(" ");
        const ended = status === "exited" || Number(restarts) >= 3;
        if (ended || Date.now() > end) {
          const { stdout, stderr } = await engine!.run([
            "logs",
            "--tail=8",
            id,
          ]);
          // It would start again and again. Its messages stay. The other two may still be at work
          // on your data: never cut those off.
          if (name === "api" || name === "web")
            await engine!.run(["stop", "-t", "10", id]);
          const said = new Set(lines(stdout + stderr));
          throw new StackError(
            `${capital(NAMES[name])} ${ended ? "stopped again" : `did not answer in ${seconds} seconds`}. Its last messages:\n${[...said].join("\n")}`,
          );
        }
        await sleep(300, undefined, { signal });
      }
    };
    const inside = async (id: string, script: string) =>
      (await engine!.run(["exec", id, "sh", "-c", script], { ms: 10_000 }))
        .stdout;

    if (!core || !same("web"))
      await step("Check that containers can read your key files", async () => {
        if (engine!.selinux && engine!.kind === "docker") {
          // Podman's mount option does this. Only these files, never the directory.
          const sources = new Set(Object.values(MOUNTS).flat());
          await label(
            [...sources].map((name) => plan.files[name]!),
            env,
          );
        }
        await checkMount(engine!, plan, keys, env);
        return "Containers can read your key files, and only you can";
      });

    if (!core) {
      await step("Make the network and the volumes", async () => {
        // The API and the app stay stopped until the database is ready: only reads run.
        for (const name of ["web", "api"] as const)
          if (own(name)) await remove(engine!, own(name)!);
        if (unfinished) {
          for (const name of ["migrate", "postgres"] as const)
            if (own(name)) await remove(engine!, own(name)!);
          await ask(engine!, "Cannot start the database over", [
            "volume",
            "rm",
            `${stack.name}_${PG_DATA}`,
          ]);
          existing = existing.filter((v) => v !== volume(PG_DATA));
        }
        await refresh();
        const networks = await ask(engine!, "Cannot list the networks", [
          "network",
          "ls",
          "--format={{.Name}}",
        ]);
        if (!lines(networks).includes(stack.name))
          await ask(engine!, "Cannot make the network", [
            "network",
            "create",
            `--label=${MARK}=${stack.name}`,
            stack.name,
          ]);
        for (const data of DATA) {
          if (volume(data)) continue;
          const id = randomBytes(16).toString("hex");
          if (data === PG_DATA) {
            settings.creating_database = id;
            writeSettings(env, home, settings);
          }
          await ask(engine!, "Cannot make a volume", [
            "volume",
            "create",
            `--label=${MARK}=${stack.name}`,
            `--label=${VOLUME_ID}=${id}`,
            `${stack.name}_${data}`,
          ]);
        }
        return `The network ${stack.name} and the volumes ${DATA.map((d) => `${stack.name}_${d}`).join(" and ")} are there`;
      });

      await step("Start Postgres", async () => {
        await checkUnused(found, engine!, stack);
        const id = same("postgres")
          ? own("postgres")!.id
          : await start("postgres");
        await until("postgres", id, 180, async () =>
          (await inside(id, DATABASE_READY)).startsWith("1"),
        );
        if (settings.creating_database) {
          delete settings.creating_database;
          writeSettings(env, home, settings);
        }
        return "Postgres runs";
      });

      await step("Start Redis", async () => {
        const id = same("redis") ? own("redis")!.id : await start("redis");
        await until("redis", id, 60, async () =>
          // It asks for the password, so it is up. The question needs none.
          /NOAUTH|PONG/.test(await inside(id, "redis-cli ping 2>&1")),
        );
        return "Redis runs";
      });

      await step("Prepare the database", async () => {
        const old = own("migrate");
        if (old) await remove(engine!, old);
        const { args: options, image, command } = container("migrate", plan);
        // Not cut off by Ctrl-C: it ends by itself, and the API starts only after a full run.
        await ask(
          engine!,
          "Cannot prepare the database",
          ["run", ...options, image, ...command],
          { ms: 10 * 60_000 },
        );
        return "The database is prepared";
      });

      await step("Start the API", async () => {
        const id = await start("api");
        await until("api", id, 90, () => answers("api", settings));
        return `The API answers on http://127.0.0.1:${settings.api_port}`;
      });
    } else
      await step("Ask the API", async () => {
        await until("api", own("api")!.id, 30, () => answers("api", settings));
        return `The API answers on http://127.0.0.1:${settings.api_port}`;
      });

    await step("Start the approvals app", async () => {
      const id = same("web") && core ? own("web")!.id : await start("web");
      await until("web", id, 90, () => answers("web", settings));
      return `The approvals app answers on ${appAddress(settings)}`;
    });

    print("Consent Layer runs. Next:");
    print(`  Make your passkey:           ${command("enroll")}`);
    print(`  Protect your MCP servers:    ${command("init")}`);
    print(
      `  See or stop it:              ${command("status")}, ${command("down")}`,
    );
    return 0;
  } catch (error) {
    const stopped = signal.aborted || error instanceof PromptAborted;
    print(
      stopped
        ? `Stopped before the end of this step: ${doing}.`
        : `Not finished: ${error instanceof Error ? error.message : "unknown error"}`,
    );
    const role = /password authentication failed for user "([^"]+)"/.exec(
      String(error),
    )?.[1];
    if (role) {
      const files =
        role === owner
          ? "postgres.password and migration-database.url"
          : "postgres-app.password and database.url";
      print(
        `Postgres does not accept the password that your files have for ${role}. No password was changed. If you have the old one, put it back in ${files} (${keys}).`,
      );
    }
    print(
      done.length ? "Done before that:" : "Nothing was started or changed.",
    );
    for (const text of done) print(`  ${text}`);
    // Without an engine nothing is known about what runs.
    const now = engine && (await stillRuns(engine, stack));
    if (engine && !now)
      print(`Unknown what still runs: ${TITLE[engine.kind]} does not answer.`);
    if (now) {
      print(
        now.length
          ? `Still running: ${list(now)}.`
          : "Nothing of Consent Layer runs.",
      );
      if (!now.includes("api"))
        print("The API does not run: until it does, only reads run.");
    }
    print(
      `Next: ${stopped ? "to go on" : "correct that, then"} run ${commandIsThere ? command("up") : "npx consent-layer up"}${now?.length ? `, or stop everything: ${command("down")}` : ""}`,
    );
    return stopped ? ABORTED_EXIT : 1;
  } finally {
    for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
      process.off(name, onSignal);
    unlock?.();
  }
}

/** What of the stack runs now. Undefined: the engine does not say. */
async function stillRuns(
  engine: Engine,
  stack: Stack,
): Promise<Service[] | undefined> {
  try {
    return running(stack, await containers(engine));
  } catch {
    return undefined;
  }
}

/** Docker has no mount option for the SELinux label that lets a container read a file. */
async function label(files: string[], env: NodeJS.ProcessEnv) {
  const { status, stderr } = await execute(
    "chcon",
    ["-t", "container_file_t", "-l", "s0", "--", ...files],
    { PATH: env.PATH },
  );
  if (status !== 0)
    throw new StackError(
      `Cannot give the key files their SELinux label (chcon): ${stderr.trim()}`,
    );
}

/** Mounts a file without a secret first: a container must see it as yours, with mode 600. */
async function checkMount(
  engine: Engine,
  plan: Plan,
  keys: string,
  env: NodeJS.ProcessEnv,
) {
  const path = join(keys, ".mount-check");
  const word = randomBytes(8).toString("hex");
  rmSync(path, { force: true });
  try {
    writeFileSync(path, word, { mode: 0o600, flag: "wx" });
    if (engine.selinux && engine.kind === "docker") await label([path], env);
    const said = await ask(engine, "A container cannot read your key files", [
      "run",
      "--rm",
      "--pull=never",
      "--network=none",
      `--label=${MARK}=${plan.stack.name}`,
      ...confined(plan),
      bind(plan, path, "/etc/consent-layer/mount-check"),
      plan.stack.images.api,
      "-e",
      'const fs = process.getBuiltinModule("fs"); const p = "/etc/consent-layer/mount-check"; const s = fs.statSync(p); console.log(s.uid, (s.mode & 0o777).toString(8), fs.readFileSync(p, "utf8"))',
    ]);
    if (said.trim() !== `${plan.uid} 600 ${word}`)
      throw new StackError(
        `${TITLE[engine.kind]} shows your files to containers with another owner or mode, so your keys would not stay private. No key was mounted.`,
      );
  } finally {
    rmSync(path, { force: true });
  }
}
