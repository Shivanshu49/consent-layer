import { existsSync } from "node:fs";
import { consentCommand, forTerminal, keyDirectory } from "@consent-layer/core";

import { backups, cleanUp, megabytes } from "./backup.js";
import { findEngines, TITLE, type Engine } from "./engine.js";
import { type Terminal } from "./install.js";
import { begun } from "./rotate.js";
import { readSettings, settingsFile } from "./settings.js";

import {
  SERVICES,
  NAMES,
  containerName,
  containers,
  type Container,
  lines,
  runs,
  isOurs,
  KINDS,
  ready,
  lock,
  makeKeyDirectory,
  answers,
  apiAddress,
  onInterrupt,
  ownNetwork,
  appAddress,
  remove,
  reservedNames,
  running,
  capital,
  deletionBegan,
  type Program,
  type Stack,
} from "./stack.js";

function savedSettings(env: NodeJS.ProcessEnv, home: string) {
  try {
    return readSettings(env, home);
  } catch {
    // `down` must work without it. What is wrong with it was said before.
    return undefined;
  }
}

/** The calls that had not reported a result when the API stopped. */
const CALLS =
  "select action from actions where status = 'executing' and lease_expires_at > now() order by created_at";

export async function down(
  args: string[],
  io: Terminal,
  { stack, find = findEngines, ...ids }: Program,
): Promise<number> {
  const { env, home } = io;
  const print = (line: string) => io.print(forTerminal(line, 600));
  const command = (name: string) =>
    consentCommand(name, { packaged: true, env, home });
  if (args.length) {
    print("Usage: consent-layer down");
    return 2;
  }
  if (!stack) {
    print("This build has no containers to stop.");
    return 1;
  }
  let unlock: (() => void) | undefined;
  let problems = 0;
  const saved = savedSettings(env, home);
  const ignore = onInterrupt(
    () =>
      print(
        "down goes on, so that nothing is left half stopped. Press Ctrl-C again to stop at once.",
      ),
    () => print(`Stopped at once. See what runs: ${command("status")}`),
  );
  try {
    const found = await find(env);
    const keys = keyDirectory(env, home);
    makeKeyDirectory(keys, ids.uid ?? process.getuid!());
    unlock = await lock(stack, ids.locks);
    for (const kind of KINDS) {
      const it = found[kind];
      if (it.state === "refused") {
        print(`${it.why} What runs there was not stopped.`);
        // You told `up` that Consent Layer is not there.
        const other = kind === "docker" ? "podman" : "docker";
        if (saved?.engine !== other || found[other].state !== "ready")
          problems++;
      }
    }
    let any = false;
    for (const engine of ready(found)) {
      const ran = await stopAll(
        engine,
        stack,
        print,
        "down does not stop a call: it may still run or be done. Check it in the tool itself. The gateway sends the result when Consent Layer runs again; after 10 minutes the action is marked failed, even if it was done.",
      );
      any ||= ran.any;
      problems += ran.problems;
    }
    if (problems) {
      print(`Not everything was stopped. Run ${command("down")} again.`);
      return 1;
    }
    if (!any && saved && (await answers("api", saved))) {
      print(
        `Docker and Podman show no containers of Consent Layer, but something answers on ${apiAddress(saved)}. It can be in another engine, or started from a checkout. down did not stop it.`,
      );
      return 1;
    }
    // There is a settings.json, and it does not say that Podman has it.
    if (
      found.docker.state === "stopped" &&
      saved?.engine !== "podman" &&
      existsSync(settingsFile(env, home))
    ) {
      print(
        "Docker is not running, so down cannot see whether Consent Layer is there. It would start again with Docker. Start Docker, then run down.",
      );
      return 1;
    }
    print(
      any
        ? `Consent Layer is stopped. Your data, keys and held actions stay. Until you start it again, only reads run: ${command("up")}`
        : "Consent Layer is not running.",
    );
    return 0;
  } catch (error) {
    print(error instanceof Error ? error.message : "Cannot stop");
    print(`Not everything may be stopped. See ${command("status")}`);
    return 1;
  } finally {
    ignore();
    unlock?.();
  }
}

/**
 * Stops and removes the containers and the network, in the order that keeps the data safe. Never a
 * volume. It goes on after a problem. `calls` is what to say about calls without a result.
 */
export async function stopAll(
  engine: Engine,
  stack: Stack,
  print: (line: string) => void,
  calls: string,
): Promise<{ any: boolean; problems: number }> {
  let problems = 0;
  const mine = (await containers(engine)).filter(isOurs(stack));
  if (!mine.length) {
    // An `up` that was killed can leave a copy of the database, and nothing else.
    await cleanUp(engine, stack);
    return { any: false, problems };
  }
  const byName = (name: string) =>
    mine.filter((c) => c.name === containerName(stack, name));
  const end = async (group: Container[]) => {
    const results = await Promise.allSettled(
      group.map((c) => remove(engine, c)),
    );
    for (const result of results)
      if (result.status === "rejected") {
        problems++;
        print(
          result.reason instanceof Error
            ? result.reason.message
            : "Cannot stop a container",
        );
      }
  };
  print(`Stopping Consent Layer in ${TITLE[engine.kind]}.`);
  const [database] = byName("postgres").filter(runs);
  const names = mine.filter((c) => reservedNames(stack).includes(c.name));
  const last = [...byName("redis"), ...byName("postgres"), ...names];
  const apiRan = byName("api").some(runs);
  const ourNetwork = await ownNetwork(engine, stack).catch(() => false);
  await end(mine.filter((c) => !last.includes(c)));
  // Only now is the answer final: nothing can report a result any more.
  if (database || apiRan)
    await reportCalls(engine, database, print, apiRan, calls);
  await end(byName("redis"));
  await end(byName("postgres"));
  await end(names);
  await cleanUp(engine, stack);
  if (ourNetwork) await engine.run(["network", "rm", stack.name]);
  return { any: true, problems };
}

async function reportCalls(
  engine: Engine,
  database: Container | undefined,
  print: (line: string) => void,
  apiRan: boolean,
  what: string,
) {
  const asked =
    database &&
    (await engine.run(
      [
        "exec",
        database.id,
        "sh",
        "-c",
        `psql -X -q -At -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "${CALLS}"`,
      ],
      { ms: 10_000 },
    ));
  if (asked?.status !== 0) {
    if (apiRan) print("Could not check whether a call was still running.");
    return;
  }
  const calls = lines(asked.stdout);
  if (!calls.length) return;
  const more = calls.length > 5 ? ` and ${calls.length - 5} more` : "";
  print(
    `${calls.length} call(s) had not reported a result: ${calls.slice(0, 5).join(", ")}${more}. ${what}`,
  );
}

/** Exit code 0 only if everything runs and answers. */
export async function status(
  args: string[],
  io: Terminal,
  { stack, find = findEngines }: Program,
): Promise<number> {
  const { env, home } = io;
  const print = (line: string) => io.print(forTerminal(line, 600));
  const command = (name: string) =>
    consentCommand(name, { packaged: true, env, home });
  if (args.length) {
    print("Usage: consent-layer status");
    return 2;
  }
  if (!stack) {
    print("This build has no containers.");
    return 1;
  }
  const settings = readSettings(env, home);
  const found = await find(env);
  const engines = ready(found);
  const each = await Promise.all(
    engines.map(async (e) => (await containers(e)).filter(isOurs(stack))),
  );
  // Where it runs, else where its stopped containers are, else where `up` last had it.
  const chosen =
    [
      each.findIndex((mine) => mine.some(runs)),
      each.findIndex((mine) => mine.length > 0),
      engines.findIndex(({ kind }) => kind === settings?.engine),
    ].find((at) => at >= 0) ?? -1;
  const kind = engines[chosen]?.kind ?? settings?.engine;
  const refused = KINDS.map((k) => found[k]).find((f) => f.state === "refused");
  if (refused?.state === "refused") print(refused.why);
  if (!settings && !each.flat().length) {
    print(`Consent Layer is not set up yet. Start it: ${command("up")}`);
    return 1;
  }
  const up = chosen >= 0 ? running(stack, each[chosen]!) : [];
  print(
    `Consent Layer in ${kind ? TITLE[kind] : "no engine"}${chosen >= 0 ? ` ${engines[chosen]!.version}` : ""}`,
  );
  if (!settings)
    print(
      "settings.json is missing, so status does not know the ports and cannot ask. If you had your own, set API_PORT and CONSENT_WEB_ORIGINS for the next up.",
    );
  const saved = backups(keyDirectory(env, home));
  if (saved)
    print(
      `  ${"Backups".padEnd(18)} ${saved.count}, ${megabytes(saved.size)} together, in ${saved.path}. The newest: ${saved.newest}`,
    );
  for (const name of begun(keyDirectory(env, home)))
    print(
      `  The rotation of ${name} did not finish. Finish it: ${command("up")}`,
    );
  if (deletionBegan(keyDirectory(env, home)))
    print(`  delete-data did not finish. Finish it: ${command("delete-data")}`);
  let good = settings ? 0 : -1;
  for (const name of SERVICES) {
    let ok = up.includes(name);
    const it = each[chosen]?.find((c) => c.name === containerName(stack, name));
    // Else it is paused, or stops and starts again and again.
    let says = ok ? "runs" : it && runs(it) ? it.status : "stopped";
    if (ok && settings && (name === "api" || name === "web")) {
      ok = await answers(name, settings);
      const where =
        name === "api" ? apiAddress(settings) : appAddress(settings);
      says = ok
        ? `answers on ${where}`
        : `runs, but does not answer on ${where}. Its messages: ${kind} logs ${stack.name}-${name}`;
    }
    if (ok) good++;
    print(`  ${capital(NAMES[name]).padEnd(18)} ${says}`);
  }
  if (good === SERVICES.length) return 0;
  if (kind && found[kind].state === "stopped")
    print(
      `${TITLE[kind]} is not running. Start it: Consent Layer starts with it, unless you had stopped it with down.`,
    );
  else if (!up.length) {
    print(`Consent Layer is stopped. Start it: ${command("up")}`);
    if (kind === "podman")
      print(
        "Podman does not start it by itself after a restart of the computer. It can also stop it when you log out: loginctl enable-linger prevents that.",
      );
  } else print(`Not everything works. Run ${command("up")}`);
  if (!up.includes("api")) print("Until the API runs, only reads run.");
  return 1;
}
