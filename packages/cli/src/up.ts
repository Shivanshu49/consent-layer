import { randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";

import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createKeys,
  loadChat,
  loadSso,
  writeSecret,
} from "@consent-layer/api/cli";
import {
  ABORTED_EXIT,
  PromptAborted,
  auditAnchorFile,
  chatFile,
  consentCommand,
  forTerminal,
  installedCommand,
  keyDirectory,
  parseWebOrigins,
  readBounded,
  readSecretFile,
  ssoFile,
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
  PORT,
  MADE_BY,
  AUDIT_LOG,
  containerName,
  PG_DATA,
  DATA,
  mountedFiles,
  mountsOf,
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
  apiAddress,
  onInterrupt,
  ownNetwork,
  appAddress,
  remove,
  halt,
  lastOnes,
  reservedNames,
  running,
  capital,
  checkSource,
  container,
  webPort,
  type Plan,
  type Program,
  type Stack,
  stillRuns,
} from "./stack.js";
import {
  backUp,
  BACKUPS,
  cleanUp,
  DATABASE_READY,
  LISTENS,
  look,
  QUERY,
  READY,
} from "./backup.js";

import { finishDeletion, type Work } from "./delete-data.js";
import {
  begin,
  begun,
  waiting,
  newPassword,
  isPassword,
  PASSWORDS,
  replaceFiles,
  setPassword,
  unfinished,
} from "./rotate.js";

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
  try {
    cpSync(io.assets, temp, { recursive: true, dereference: true });
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
  chmodSync(temp, 0o700);
  renameSync(join(temp, "consent-layer.mjs"), join(temp, "consent-layer"));
  chmodSync(join(temp, "consent-layer"), 0o755);
  if (lstatSync(bin, { throwIfNoEntry: false })) renameSync(bin, `${temp}-old`);
  renameSync(temp, bin);
  rmSync(`${temp}-old`, { recursive: true, force: true });
}

/** What `consent-migrate.mjs --check` says (apps/api). */
const Check = z.object({
  pending: z.int().nonnegative(),
  empty: z.boolean(),
  checkpoint: z.int().nonnegative(),
});
/** "1", "none", or nothing while it does not listen. */
const FIRST_START = `${LISTENS} && { ${QUERY} || echo none; }`;

export async function up(
  args: string[],
  io: Terminal,
  { stack: built, installed, find = findEngines, rotate, ...ids }: Program,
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
  const ignore = onInterrupt(
    () => {
      print(
        "Stopping as soon as this step can stop. Press Ctrl-C again to stop at once.",
      );
      stop.abort();
    },
    () => print(`Stopped at once. See what runs: ${command("status")}`),
  );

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
  let unsaved = false;
  let saved: Settings | undefined;
  /** Our API and app of before, stopped by this run. They start again if it fails. */
  let paused: Container[] = [];
  /** You confirmed that this version takes over v0.1.0's data, and it has not migrated it yet. */
  let fromOld = false;
  /** Then: whether the database is migrated anyway. Undefined if nobody can tell. */
  let migrated: boolean | undefined = false;
  /** And: whether its Postgres can have the new password of a rotation. */
  let altered = false;
  /** The backup that this run made and checked. */
  let kept: string | undefined;
  const keys = keyDirectory(env, home);
  /** You have typed "rotate", now or before that rotation was cut off. */
  let agreed = false;
  const again = () =>
    !commandIsThere
      ? "npx consent-layer up"
      : command(rotate ? `setup --rotate ${rotate}` : "up");

  try {
    let found!: Engines;
    let settings!: Settings;
    let plan!: Plan;
    let existing!: Volume[];
    let mine!: Container[];
    const own = (name: Service | "migrate" | "check") =>
      mine.find((c) => c.name === containerName(stack, name));
    const refresh = async () => {
      const all = await containers(engine!);
      mine = all.filter(isOurs(stack));
      const names = [...SERVICES, "migrate", "check", "backup", "restore"].map(
        (n) => containerName(stack, n),
      );
      const taken = all.find(
        (c) =>
          [...names, ...reservedNames(stack)].includes(c.name) &&
          !isOurs(stack)(c),
      );
      if (taken)
        throw new StackError(
          taken.labels["com.docker.compose.project"]
            ? `The container ${taken.name} is from pnpm infra:up (v0.1.0). Remove those containers first, your data stays: run pnpm infra:down in that checkout.`
            : `Another container already has the name ${taken.name}. Rename or remove it first.`,
        );
    };
    const volume = (data: string) =>
      existing.find(({ name }) => name === `${stack.name}_${data}`);
    /** Volumes that `up` did not make: v0.1.0's. */
    const foreign = () =>
      existing.filter(({ labels }) => labels[MARK] !== stack.name);
    const lookAtVolumes = async () => {
      const before = existing && foreign().map(({ name }) => name);
      existing = await volumes(engine!, stack);
      const other = foreign().find(({ name }) => !before?.includes(name));
      if (!other) return;
      // Later in this run: you have not confirmed that one.
      if (before)
        throw new StackError(
          `The volume ${other.name} was made while up ran, and not by it. Try again.`,
        );
      if (!foreign().some(({ name }) => name === `${stack.name}_${PG_DATA}`))
        throw new StackError(
          `up did not make the volume ${other.name}, and there is no database of v0.1.0 next to it. It holds only timers. Remove it if you do not need it: ${engine!.kind} volume rm ${other.name}`,
        );
    };
    /** Downloads what is missing. The images are fixed in the package. */
    const download = async (images: string[]) => {
      const missing: string[] = [];
      for (const image of new Set(images))
        if ((await engine!.run(["image", "inspect", image])).status !== 0)
          missing.push(image);
      for (const image of missing) {
        print(`      Downloading ${image}`);
        await ask(engine!, `Cannot download ${image}`, ["pull", image], {
          ms: 30 * 60_000,
          signal,
        });
      }
      return missing.length;
    };
    const confirm = async (word: string, why: string) => {
      if (!io.interactive)
        throw new StackError(
          `${why} ${rotate ? "setup --rotate" : "up"} asks you to confirm this, so run it in a terminal.`,
        );
      print(why);
      const typed = await io.ask(`Type "${word}" to go on. `);
      if (typed !== word)
        throw new StackError("You did not confirm it. Nothing was changed.");
    };
    const save = () => {
      writeSettings(env, home, settings);
      unsaved = false;
    };
    let names!: ReturnType<typeof database>;
    const roleOf = (name: string) =>
      name === "postgres.password" ? names.owner : names.app;
    /**
     * Asks for the word of `setup --rotate` for a Postgres password. First it sees whether that server
     * lets it change one: once the rotation has begun, no `up` can go on without that.
     */
    const agree = async (id?: string) => {
      if (!rotate || rotate === "redis.password" || agreed) return;
      const role = roleOf(rotate);
      for (const file of [rotate, PASSWORDS[rotate]])
        checkSource(file, plan.files[file]!, uid);
      if (id) await setPassword(engine!, id, role, newPassword(), "rollback");
      await confirm(
        "rotate",
        `This makes a new password for the role ${role} of the database ${names.name}: in Postgres, in ${rotate} and in ${PASSWORDS[rotate]} (${keys}).${id ? " Consent Layer stops for a moment and starts again. Your data and the actions that wait stay." : ""}`,
      );
      // Now, not just before the change: if both passwords are wrong, the next one repairs this one too.
      begin(keys, rotate);
      agreed = true;
    };

    await step(
      "Check Docker or Podman, your data, keys and ports",
      async () => {
        found = await find(env);
        makeKeyDirectory(keys, uid);
        unlock = await lock(stack, ids.locks);
        saved = readSettings(env, home);
        const deletion: Work = {
          ...{ found, stack, keys, print, confirm, saved: saved?.engine },
          ...{ log: auditAnchorFile(env, home), did: done },
        };
        await finishDeletion(deletion).finally(() => (engine = deletion.engine)); // prettier-ignore
        agreed = unfinished(keys).some(({ name }) => name === rotate);
        if (rotate && !agreed && !io.interactive)
          throw new StackError(
            "setup --rotate asks you to confirm, so run it in a terminal. No password was changed.",
          );
        engine = pick(found, options.data ?? saved?.engine);
        const other = found[engine.kind === "docker" ? "podman" : "docker"];
        if (other.state === "refused") {
          const [here, there] =
            engine.kind === "docker"
              ? (["docker", "podman"] as const)
              : (["podman", "docker"] as const);
          // `setup --rotate` has no --engine: `up` has saved it.
          if (!options.data && !(rotate && saved))
            throw new StackError(
              `${other.why} up must know that nothing there uses your data. Stop that engine, or let your user use it, then try again. If you know that ${TITLE[there]} has no data of Consent Layer, run: ${commandIsThere ? command("up") : "npx consent-layer up"} --engine ${here}`,
            );
          await confirm(
            `no data in ${TITLE[there]}`,
            `${other.why} So up cannot see whether Consent Layer's data is there. If it is, up would start an empty database next to it, or a second server on the same files, which destroys them.`,
          );
        }
        await checkUnused(found, engine, stack);
        await lookAtVolumes();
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
        if (
          foreign().length &&
          !options.data &&
          !saved &&
          elsewhere.some(({ name }) => name === database)
        )
          throw new StackError(
            `Docker and Podman both have a volume ${database}. Choose the one with your data: add --engine docker or --engine podman.`,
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
            ([name, path]) =>
              name !== "approver.pub" && name !== rotate && !existsSync(path),
          );
          if (missing.length)
            throw new StackError(
              `Your data is there, but these key files are missing in ${keys}: ${missing.map(([name, path]) => (dirname(path) === keys ? name : path)).join(", ")}. ${
                missing.every(([name]) => isPassword(name) || Object.values<unknown>(PASSWORDS).includes(name)) // prettier-ignore
                  ? `Put them back from a backup. If you have none, make them again: ${command("setup")}. If Postgres does not accept a new password then, up says how to set it`
                  : "New ones would not open it. Put them back from a backup, then try again"
              }.`,
            );
        }
        await refresh();
        if (own("check")) await remove(engine, own("check")!);
        const apiPort = Port.safeParse(env.API_PORT || saved?.api_port || 3001);
        if (!apiPort.success)
          throw new StackError("API_PORT must be a port number (1-65535).");
        const { webOrigins } = parseWebOrigins(env.CONSENT_WEB_ORIGINS);
        const ports = { api: apiPort.data, web: webPort(webOrigins) };
        if (ports.api === ports.web)
          throw new StackError(
            `The API and the approvals app cannot both use port ${ports.api}. Change API_PORT or CONSENT_WEB_ORIGINS.`,
          );
        const phone = !webOrigins.some((origin) => origin.startsWith("http:"));
        for (const name of ["api", "web"] as const) {
          // One of ours has it already.
          if (
            mine.some((c) => runs(c) && c.labels[PORT] === String(ports[name]))
          )
            continue;
          if (await portIsFree(ports[name])) continue;
          throw new StackError(
            `Port ${ports[name]}, for ${NAMES[name]}, is in use by another program or not allowed. Stop that program${
              name === "web" && phone
                ? ": with a phone's address the app always uses this port."
                : `, or choose another port: ${
                    name === "api"
                      ? "API_PORT=3101"
                      : "CONSENT_WEB_ORIGINS=http://localhost:3100"
                  } ${command("up")}`
            }`,
          );
        }
        settings = {
          version: 1,
          engine: engine.kind,
          api_port: ports.api,
          web_origins: webOrigins,
          files: {},
        };
        if (foreign().length) {
          await download([postgres]);
          const { names, version, wants, ours } = await look(engine, stack, postgres); // prettier-ignore
          if (version !== wants)
            throw new StackError(
              `The volume ${database} ${version ? `is from Postgres ${version}` : "has no database"}, and this version needs one of Postgres ${wants}. Nothing was changed.`,
            );
          // Else an earlier `up` has taken it over, and nothing else used it after that.
          if (!names.includes(basename(READY)) || !ours) {
            const theirs = foreign().map(({ name }) => name);
            await confirm(
              `take over ${theirs.join(" ")}`,
              [
                `Your data is from v0.1.0 (pnpm infra:up): ${theirs.join(" and ")} in ${TITLE[engine.kind]}.`,
                `up first copies the database, makes a backup from the copy in ${join(keys, BACKUPS)}, and checks it. Only then does it use these volumes. After that, do not start v0.1.0 again.`,
                `The API will use port ${ports.api}, and the app ${webOrigins.join(" and ")}. If API_PORT or CONSENT_WEB_ORIGINS is different in the .env of v0.1.0, or if it has a CONSENT_..._FILE variable, press Ctrl-C and set the same for this command: your passkeys work only at the same address.`,
              ].join("\n"),
            );
            fromOld = true;
            // v0.1.0 used it last, so it can go on. Else an `up` was killed, maybe after the migration.
            migrated = ours ? undefined : false;
            // Also if v0.1.0 ran since a rotation that was cut off.
            altered = ours || begun(keys).length > 0;
          }
        }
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
        replaced: [...begun(keys), ...(rotate ? [rotate] : [])],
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
      // It becomes a line of Redis's configuration. Redis prints a line that it cannot read.
      const redisFile = keyFiles(env, home)["redis.password"]!;
      if (rotate === "redis.password") {
        await confirm(
          "rotate",
          `This makes a new password for Redis, in ${redisFile}. If Consent Layer runs, it stops for a moment and starts again. Your data and the actions that wait stay.`,
        );
        writeSecret(redisFile, newPassword(), true);
        print("      Changed redis.password");
      }
      readSecretFile("redis.password", redisFile);
      if (/[\s"'\\]/.test(readBounded(redisFile).replace(/\n$/, "")))
        throw new StackError(
          `redis.password has a space, a line break, a quote or a backslash, which Redis cannot take. Make a new one: ${command("setup --rotate redis.password")}`,
        );
      // Two passwords can be wrong, and you rotate one after the other: compare them after that.
      names = database(env, home, { rotating: !!rotate || !!begun(keys).length }); // prettier-ignore
      owner = names.owner;
      const log = auditAnchorFile(env, home);
      if (!existsSync(log)) writeFileSync(log, "", { mode: 0o600, flag: "wx" });
      // Else the API would not start, and the old one would be gone.
      const bots = loadChat(env, home);
      const login = loadSso(env, home);
      plan = {
        stack,
        kind: engine!.kind,
        uid,
        gid,
        apiPort: settings.api_port,
        webOrigins: settings.web_origins,
        files: {
          ...keyFiles(env, home),
          [AUDIT_LOG]: log,
          ...(bots ? { "chat.json": chatFile(env, home) } : {}),
          ...(login ? { "sso.json": ssoFile(env, home) } : {}),
        },
        database: { owner: names.owner, name: names.name },
        ...(env.XDG_CONFIG_HOME ? { hostCommand: command("").trim() } : {}),
      };
      for (const name of mountedFiles(plan))
        checkSource(name, plan.files[name]!, uid);
      // While containers run on the saved ports, the other commands need those.
      if (mine.some(runs)) unsaved = true;
      else save();
      return `The key files and settings are in ${keys}`;
    });

    if (rotate && !volume(PG_DATA)) {
      await step("Replace the password", async () => {
        await agree();
        for (const it of unfinished(keys)) replaceFiles(env, home, keys, it);
        return `Changed ${rotate} in your files. There is no database yet`;
      });
      return 0;
    }

    await step("Download the images", async () => {
      const count = await download(Object.values(stack.images));
      return count
        ? `Downloaded ${count} image(s)`
        : "All images are on this machine";
    });

    const configurations = () =>
      Object.fromEntries(
        SERVICES.map((name) => [name, configuration(name, plan)]),
      ) as Record<Service, string>;
    let wanted = configurations();
    const same = (name: Service) => {
      const it = own(name);
      return it?.status === "running" && it.labels[CONFIG] === wanted[name];
    };
    /** Just after Docker started it, a good one needs a moment. */
    const works = async (name: "api" | "web") => {
      if (!same(name)) return false;
      const end = Date.now() + 10_000;
      while (!(await answers(name, settings))) {
        if (Date.now() > end) return false;
        await sleep(300, undefined, { signal });
      }
      return true;
    };
    /** Again in each `up`: `docker system prune` removes containers that do not run. */
    const reserve = async () => {
      await refresh();
      for (const name of reservedNames(stack))
        if (!mine.some((c) => c.name === name))
          await ask(engine!, `Cannot reserve the name ${name}`, [
            ...["create", "--pull=never", "--network=none"],
            ...[`--name=${name}`, `--label=${MARK}=${stack.name}`],
            api,
          ]);
    };
    // The API needs the other two, and nothing may use the database while it is prepared.
    let core = false;
    let app = false;
    const rotating = () =>
      (!!rotate && rotate !== "redis.password") || !!begun(keys).length;
    await step("Ask what runs already", async () => {
      core =
        !rotating() &&
        same("postgres") &&
        same("redis") &&
        (await works("api"));
      app = core && (await works("web"));
      if (!core) return;
      await reserve();
      return `The API answers on ${apiAddress(settings)}`;
    });

    // Before anything stops, if Postgres runs. Else as soon as it does.
    const server = own("postgres");
    if (!fromOld && server?.status === "running")
      await step("Ask you", () => agree(server.id));

    const recheck = (name: Service | "migrate") => {
      for (const file of mountsOf(name, plan))
        checkSource(file, plan.files[file]!, uid);
    };
    const start = async (name: Service) => {
      const old = own(name);
      if (old) await remove(engine!, old);
      recheck(name);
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
      let before: number | undefined;
      let gone = 0;
      while (!(await probe())) {
        signal.throwIfAborted();
        const state = await engine!.run([
          "inspect",
          "--type=container",
          "--format={{.State.Status}} {{.RestartCount}}",
          id,
        ]);
        const [status, restarts] = state.stdout.trim().split(" ");
        // It can have been started again before this `up`, for example while Docker started.
        before ??= Number(restarts);
        gone = status === "exited" ? gone + 1 : 0;
        const ended = gone >= 3 || Number(restarts) - before >= 3;
        if (ended || Date.now() > end) {
          const { stdout, stderr } = await engine!.run([
            "logs",
            "--tail=8",
            id,
          ]);
          // It would start again and again. Its messages stay. A database that is slow may be at
          // work on your data: never cut that off.
          if (ended || name === "api" || name === "web")
            await engine!.run(["stop", "-t", "30", id], { ms: 45_000 });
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

    /** Puts the file READY on the volume. */
    const markReady = (id: string) =>
      ask(engine!, "Cannot mark the database as ready", [
        ...["exec", "--user=postgres", id, "sh", "-c"],
        `test -e ${READY} || echo 1 | dd of=${READY} conv=fsync 2>/dev/null`,
      ]);
    /**
     * Whether Postgres's first start on our volume was cut off, which leaves files without a
     * database. Never for a database that has checkpoints.
     */
    const neverReady = async () =>
      statSync(plan.files[AUDIT_LOG]!).size === 0 &&
      !(await look(engine!, stack, postgres)).names.includes(basename(READY));
    /**
     * For a volume that was never ready: whether our Postgres is at work on it, or done by now. Only
     * `up` was cut off then. The image listens on 127.0.0.1 only after its first start is complete.
     */
    const firstStartGoesOn = async (): Promise<boolean> => {
      const it = own("postgres");
      if (it?.status !== "running") return false;
      const end = Date.now() + 180_000;
      let before: string | undefined;
      while (Date.now() < end) {
        const said = (await inside(it.id, FIRST_START)).trim();
        if (said === "1") return true;
        if (said === "none") return false;
        const { stdout } = await engine!.run([
          ...["inspect", "--type=container"],
          ...["--format={{.State.Status}} {{.RestartCount}}", it.id],
        ]);
        const now = stdout.trim();
        // It ended, or it was started again.
        if (now && now !== (before ??= now)) return false;
        await sleep(300, undefined, { signal });
      }
      throw new StackError(
        "Postgres is still busy with its first start. Wait a few minutes, then try again.",
      );
    };

    if (!app)
      await step("Check that containers can read your key files", async () => {
        if (engine!.selinux && engine!.kind === "docker") {
          // Podman's mount option does this. Only these files, never the directory.
          await label(
            mountedFiles(plan).map((name) => plan.files[name]!),
            env,
          );
        }
        if (own("check")) await remove(engine!, own("check")!);
        await checkMount(engine!, plan, keys, env);
        return "Containers can read your key files, and only you can";
      });

    if (!core) {
      await step("Make the network and the volumes", async () => {
        // The API and the app stay stopped until the database is ready: only reads run. Their
        // containers stay until then too: if this fails, they start again.
        const old = (["web", "api"] as const).flatMap(
          (name) => own(name) ?? [],
        );
        paused = old.filter(runs);
        for (const it of paused) await halt(engine!, it);
        // The download can take long: look again.
        await lookAtVolumes();
        await refresh();
        const still = mine.find((c) => paused.some(({ id }) => id === c.id) && runs(c)); // prettier-ignore
        if (still) throw new StackError(`Cannot stop ${still.name}.`);
        await cleanUp(engine!, stack);
        // Left by an `up` that was killed. The backup needs files that no server writes to.
        if (fromOld)
          for (const name of ["migrate", "redis", "postgres"] as const)
            if (own(name)) await remove(engine!, own(name)!);
        if (
          volume(PG_DATA)?.labels[MADE_BY] === "up" &&
          (await neverReady()) &&
          !(await firstStartGoesOn())
        ) {
          print(
            "      The first start of Postgres was cut off before anything used its database. Starting it over.",
          );
          for (const name of ["migrate", "postgres"] as const)
            if (own(name)) await remove(engine!, own(name)!);
          await ask(engine!, "Cannot start the database over", [
            "volume",
            "rm",
            `${stack.name}_${PG_DATA}`,
          ]);
          await lookAtVolumes();
          await refresh();
        }
        if (!(await ownNetwork(engine!, stack)))
          await ask(engine!, "Cannot make the network", [
            "network",
            "create",
            `--label=${MARK}=${stack.name}`,
            stack.name,
          ]);
        for (const data of DATA) {
          if (volume(data)) continue;
          await ask(engine!, "Cannot make a volume", [
            "volume",
            "create",
            `--label=${MARK}=${stack.name}`,
            `--label=${MADE_BY}=up`,
            `${stack.name}_${data}`,
          ]);
        }
        await reserve();
        return `The network ${stack.name} and the volumes ${DATA.map((d) => `${stack.name}_${d}`).join(" and ")} are there`;
      });

      /** The migration step, or only its check, which changes nothing. */
      const migration = async (what: string, ms: number, ...more: string[]) => {
        await refresh();
        const old = own("migrate");
        if (old) await remove(engine!, old);
        recheck("migrate");
        const { args: options, image, command } = container("migrate", plan);
        // Not cut off by Ctrl-C: it ends by itself, and the API starts only after a full run.
        return ask(
          engine!,
          what,
          ["run", ...options, image, ...command, ...more],
          { ms },
        );
      };
      const check = async () => {
        const said = await migration("Cannot check the database", 60_000, "--check"); // prettier-ignore
        return Check.parse(JSON.parse(lines(said).at(-1) ?? ""));
      };
      /** The database and the audit checkpoint log must belong together. */
      const checkBoth = async () => {
        const now = await check();
        const log = plan.files[AUDIT_LOG]!;
        const entries = statSync(log).size > 0;
        if (now.empty && entries)
          throw new StackError(
            `The database ${plan.database.name} is empty, but the audit checkpoint log (${log}) has entries. So this is not the database that belongs to it. Check the name of the database in migration-database.url and database.url.`,
          );
        // Of a database that is ours already, the log can miss the newest one after a power cut.
        const known = fromOld
          ? readFileSync(log, "utf8").includes(`"seq":${now.checkpoint},`)
          : entries;
        if (now.checkpoint && !known)
          await confirm(
            "no checkpoint log",
            `The database has audit checkpoints, but the audit checkpoint log (${log}) ${entries ? "does not have the newest one" : "is empty"}. If you moved the log with CONSENT_AUDIT_ANCHOR_FILE, press Ctrl-C and set that variable for this command. If it is lost, up can go on without it. Then nobody can see whether the newest audit events were removed before today.`,
          );
        return now;
      };
      const backedUp = (path: string) =>
        `Made a backup and checked it: ${(kept = path)}`;

      let control: string | undefined;
      if (fromOld)
        await step("Back up the data of v0.1.0", async () => {
          await checkUnused(found, engine!, stack);
          const backup = await backUp(engine!, plan, keys, {
            signal,
            print,
            // Both passwords, before the first change.
            check: async (copy) => {
              await agree(copy);
              // The copy takes what the files have now: your database gets the new one after the backup.
              for (const { name } of unfinished(keys)) {
                const { password } = new URL(readSecretFile(PASSWORDS[name], plan.files[PASSWORDS[name]]!)); // prettier-ignore
                await setPassword(engine!, copy, roleOf(name), decodeURIComponent(password), "commit"); // prettier-ignore
              }
              const { pending } = await checkBoth();
              if (migrated === undefined) migrated = pending === 0;
            },
          });
          control = backup.control;
          return backedUp(backup.path);
        });

      let postgresId = "";
      const startPostgres = async () => {
        await checkUnused(found, engine!, stack);
        const id = same("postgres")
          ? own("postgres")!.id
          : await start("postgres");
        postgresId = id;
        await until("postgres", id, 180, async () =>
          (await inside(id, DATABASE_READY)).startsWith("1"),
        );
      };
      await step("Start Postgres", async () => {
        if (
          control !== undefined &&
          (await look(engine!, stack, postgres)).control !== control
        )
          throw new StackError(
            "Something used the database after the backup was made. Stop v0.1.0 (pnpm infra:down), then try again.",
          );
        await startPostgres();
        // Before the first table: from now on this volume is never started over.
        if (!fromOld) await markReady(postgresId);
        return "Postgres runs";
      });

      if (rotating())
        await step("Change the password", async () => {
          await agree(postgresId);
          const all = unfinished(keys);
          for (const it of all) {
            print(`      Finishing the rotation of ${it.name}`);
            // The API of before has the old password: it must not start again.
            paused = [];
            altered = true;
            await setPassword(engine!, postgresId, roleOf(it.name), it.password, "commit"); // prettier-ignore
            replaceFiles(env, home, keys, it);
          }
          // Its container keeps the old file until it is made again.
          wanted = configurations();
          await refresh();
          if (!same("postgres")) await startPostgres();
          print(`  ok  Changed ${all.map(({ name }) => name).join(" and ")}, in Postgres and in your files`); // prettier-ignore
          database(env, home);
        });

      await step("Start Redis", async () => {
        const id = same("redis") ? own("redis")!.id : await start("redis");
        await until("redis", id, 60, async () =>
          // It asks for the password, so it is up. The question needs none.
          /NOAUTH|PONG/.test(await inside(id, "redis-cli ping 2>&1")),
        );
        return "Redis runs";
      });

      if (!fromOld)
        await step("Back up the database", async () => {
          const { pending, empty } = await checkBoth();
          if (!pending || empty) return;
          print(
            "      This version changes the database. Making a backup first",
          );
          const source = postgresId;
          const backup = await backUp(engine!, plan, keys, { signal, print, source }); // prettier-ignore
          return backedUp(backup.path);
        });

      await step("Prepare the database", async () => {
        try {
          await migration("Cannot prepare the database", 10 * 60_000);
        } catch (error) {
          // The engine can lose the answer of a step that is done. The API of a later version refuses
          // a newer database. v0.1.0 does not, so ask. This also ends a step that still runs.
          if (fromOld)
            migrated = await check().then(
              ({ pending }) => pending === 0,
              () => undefined,
            );
          throw error;
        }
        // From here on the version of before is not started again.
        paused = [];
        const taken = fromOld;
        fromOld = false;
        if (unsaved) save();
        if (taken) await markReady(postgresId);
        return "The database is prepared";
      });

      await step("Start the API", async () => {
        const id = await start("api");
        await until("api", id, 90, () => answers("api", settings));
        return `The API answers on ${apiAddress(settings)}`;
      });
    }

    // Also if nothing had to change: settings.json can be missing, or a key file moved.
    if (unsaved) save();
    await step("Start the approvals app", async () => {
      if (!app)
        await until("web", await start("web"), 90, () =>
          answers("web", settings),
        );
      return `The approvals app answers on ${appAddress(settings)}`;
    });

    if (saved && saved.api_port !== settings.api_port)
      print(
        `The API has another port now. MCP clients and the Claude Code hook still use the old one: run ${command("uninstall")}, then ${command("init")} (and hook uninstall, then hook install).`,
      );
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
        `Postgres does not accept the password that your files have for ${role}. That password was not changed. If you have the old one, put it back in ${files} (${keys}). If not, set a new one: ${command(`setup --rotate ${files.split(" ")[0]}`)}. If this database is not from this installation, stop here.`,
      );
    }
    print(
      done.length ? "Done before that:" : "Nothing was started or changed.",
    );
    for (const text of done) print(`  ${text}`);
    if (engine)
      for (const line of await goBack(engine, stack, {
        fromOld,
        migrated,
        paused,
        saved,
        altered: altered && begun(keys).length > 0,
      }))
        print(line);
    for (const name of waiting(keys))
      print(
        fromOld && !altered
          ? `The rotation of ${name} has begun, but your database does not have the new password yet. ${command("up")} finishes it.`
          : `The rotation of ${name} has begun: Postgres can have the new password already. Only ${command("up")} or ${command(`setup --rotate ${name}`)} finishes it. Do not change that password or start v0.1.0 before that.`,
      );
    if (kept) print(`The backup from before the change: ${kept}`);
    // Without an engine nothing is known about what runs.
    const { now, says = [] } = engine ? await stillRuns(engine, stack) : {};
    for (const line of says) print(line);
    if (unsaved && saved)
      print(
        "The ports and origins of before are still saved. If you gave new ones, give them again.",
      );
    print(
      `Next: ${stopped ? "to go on" : "correct that, then"} run ${again()}${now?.length ? `, or stop everything: ${command("down")}` : ""}`,
    );
    return stopped ? ABORTED_EXIT : 1;
  } finally {
    ignore();
    unlock?.();
  }
}

/**
 * After a failure before the migration was done, so the version of before still fits the data. It
 * gets the data back: v0.1.0 by removing our containers, else its API and app start again. Returns
 * what to say.
 */
async function goBack(
  engine: Engine,
  stack: Stack,
  {
    fromOld,
    migrated,
    paused,
    saved,
    altered,
  }: {
    fromOld: boolean;
    migrated: boolean | undefined;
    paused: Container[];
    saved: Settings | undefined;
    /** Postgres can have another password than the files. */
    altered: boolean;
  },
): Promise<string[]> {
  try {
    if (fromOld && migrated !== false)
      return [
        migrated
          ? "The database is prepared for this version already. Do not start v0.1.0 again."
          : "up cannot see whether the database was prepared for this version. Do not start v0.1.0 again before an up has finished.",
      ];
    if (fromOld) {
      await cleanUp(engine, stack);
      const mine = (await containers(engine)).filter(isOurs(stack));
      const order = lastOnes(stack);
      mine.sort((a, b) => order(a) - order(b));
      for (const it of mine) await remove(engine, it);
      if (altered) return [];
      return [
        "Your data is as it was, and v0.1.0 can use it again: run pnpm infra:up in its checkout, then start its API and app.",
      ];
    }
    if (!paused.length) return [];
    // The engine may have given up on a migration step that still runs.
    const step = (await containers(engine)).find(
      (c) => isOurs(stack)(c) && c.name === containerName(stack, "migrate"),
    );
    if (step) await remove(engine, step);
    const now = running(stack, await containers(engine));
    if (!now.includes("postgres") || !now.includes("redis")) return [];
    // The API first: the app asks it.
    for (const { id } of paused.toReversed())
      await ask(engine, "Cannot start it again", ["start", id]);
    const end = Date.now() + 30_000;
    while (saved && !(await answers("api", saved))) {
      if (Date.now() > end) {
        for (const it of paused) await halt(engine, it);
        return ["The API of before did not start again, so it was stopped."];
      }
      await sleep(300);
    }
    return ["The database was not changed. The version of before runs again."];
  } catch (error) {
    return [
      `Cannot go back to the version of before: ${error instanceof Error ? error.message : "unknown error"}`,
    ];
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
      `--name=${plan.stack.name}-check`,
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
