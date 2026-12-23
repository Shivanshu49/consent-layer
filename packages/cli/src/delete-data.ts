import {
  existsSync,
  lstatSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
} from "node:fs";
import { dirname, join } from "node:path";
import { writeSecret } from "@consent-layer/api/cli";
import {
  ABORTED_EXIT,
  auditAnchorFile,
  consentCommand,
  forTerminal,
  keyDirectory,
  PromptAborted,
  readSecretFile,
  shellPath,
} from "@consent-layer/core";
import { z } from "zod";
import { BACKUPS, backups, fsync, megabytes } from "./backup.js";
import { stopAll } from "./down.js";
import { findEngines, StackError, TITLE, type Engine } from "./engine.js";
import type { Terminal } from "./install.js";
import { readSettings } from "./settings.js";
import {
  checkUnused,
  DATA,
  DELETION,
  deletionBegan,
  type Engines,
  KINDS,
  lines,
  lock,
  MADE_BY,
  makeKeyDirectory,
  onInterrupt,
  PG_DATA,
  type Program,
  ready,
  REDIS_DATA,
  type Stack,
  type Volume,
  volumes,
} from "./stack.js";

const WORDS = "delete data";
/**
 * The file DELETION: which volumes you confirmed. A volume that was made later has another time, so
 * it is never taken for one of these.
 */
const Marker = z.strictObject({
  version: z.literal(1),
  engine: z.enum(["docker", "podman"]),
  /** When each was made, as the engine says it. Null: there was none. */
  created: z.strictObject({
    [PG_DATA]: z.string().min(1).nullable(),
    [REDIS_DATA]: z.string().min(1).nullable(),
  }),
});
type Marker = z.infer<typeof Marker>;
const markerFile = (keys: string) => join(keys, DELETION);

function readMarker(keys: string): Marker | undefined {
  const path = markerFile(keys);
  if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
  const text = readSecretFile(DELETION, path);
  try {
    return Marker.parse(JSON.parse(text));
  } catch {
    throw new StackError(
      `${DELETION} (${path}) has a value that delete-data did not write. Find out who changed it. Nothing was deleted.`,
    );
  }
}
const forget = (keys: string) => {
  rmSync(markerFile(keys));
  fsync(keys);
};

/** What both `delete-data` and an `up` that finishes it need. */
interface Work {
  found: Engines;
  stack: Stack;
  keys: string;
  /** The audit checkpoint log. */
  log: string;
  print: (line: string) => void;
  confirm: (word: string, why: string) => Promise<void>;
}

const find = (all: Volume[], stack: Stack, data: string) =>
  all.find(({ name }) => name === `${stack.name}_${data}`);

/** A container in an engine that does not answer could be using the data. */
function checkEngines(found: Engines) {
  for (const kind of KINDS) {
    const it = found[kind];
    if (it.state !== "refused" && it.state !== "stopped") continue;
    throw new StackError(
      `${it.state === "refused" ? it.why : `${TITLE[kind]} is not running.`} So nobody can see whether a container there uses your data. Start ${TITLE[kind]} and let your user use it, then try again.`,
    );
  }
}

const origin = ({ labels }: Volume, stack: Stack) =>
  labels[MADE_BY] === "up"
    ? "made by up"
    : labels["com.docker.compose.project"] === stack.name
      ? "from v0.1.0 (pnpm infra:up)"
      : "it is not known who made it: it has no label of Consent Layer";

/** Shows what is deleted, and asks for the words. */
async function agree(
  { found, stack, keys, confirm }: Work,
  engine: Engine,
  all: Volume[],
) {
  const elsewhere = await Promise.all(
    ready(found)
      .filter((it) => it !== engine)
      .map(async (it) =>
        (await volumes(it, stack)).map(
          ({ name }) =>
            `${TITLE[it.kind]} also has a volume ${name}. It stays.`,
        ),
      ),
  );
  await confirm(
    WORDS,
    [
      `This deletes these volumes in ${TITLE[engine.kind]}, for ever:`,
      ...all.map((it) => `  ${it.name}, ${origin(it, stack)}`),
      ...(find(all, stack, PG_DATA)
        ? [
            "In them are the audit log, your passkeys and paired phones, the confirmed rules and gateways, and every action. Actions that wait never run.",
          ]
        : []),
      ...elsewhere.flat(),
      `Your keys, settings and backups stay in ${keys}.`,
    ].join("\n"),
  );
}

/**
 * Stops everything, deletes what is still there of the volumes in the marker, then puts the log
 * aside. The marker is there from before the first volume goes until all of this is done.
 */
async function finish(work: Work, engine: Engine, marker: Marker) {
  const { stack, keys, log, print } = work;
  const ran = await stopAll(
    engine,
    stack,
    print,
    "They may still run, or be done. Check that in the tool itself: the record of them goes with the data.",
  );
  if (ran.problems) throw new StackError("Not everything was stopped.");
  // The questions and the stop took time.
  await checkUnused(work.found, engine, stack, { stopped: true });
  const same = async (data: (typeof DATA)[number]) => {
    const it = find(await volumes(engine, stack), stack, data);
    return it && it.created === marker.created[data] ? it : undefined;
  };
  const database = find(await volumes(engine, stack), stack, PG_DATA);
  if (database && database.created !== marker.created[PG_DATA])
    throw new StackError(
      `The volume ${database.name} is not the one that you confirmed: another program made it since.`,
    );
  if (!deletionBegan(keys)) {
    writeSecret(markerFile(keys), JSON.stringify(marker), true);
    fsync(keys);
  }
  // The database first: while it is there, you can still keep your data.
  for (const data of DATA) {
    const it = await same(data);
    if (!it) continue;
    // Never by force: the engine refuses it too while a container has the volume.
    const { status, stderr } = await engine.run(["volume", "rm", it.name], {
      ms: 10 * 60_000,
    });
    if (status === 0) {
      print(`  ok  Deleted ${it.name}`);
      continue;
    }
    if (status === null)
      throw new StackError(
        `${TITLE[engine.kind]} did not answer in time, so it is not known whether ${it.name} is deleted.`,
      );
    if (!(await same(data))) continue;
    if (data === PG_DATA) forget(keys);
    throw new StackError(
      `Cannot delete ${it.name}: ${lines(stderr).slice(-3).join(" ") || "no reason was given"}`,
    );
  }
  let aside: Stats | undefined;
  if ((aside = statSync(log, { throwIfNoEntry: false })) && aside.size > 0) {
    const kept = `${log}.deleted-${new Date().toISOString().replaceAll(":", "-")}`;
    renameSync(log, kept);
    fsync(dirname(log));
    print(`  ok  Archived the audit checkpoint log: ${kept}`);
  }
  forget(keys);
}

/**
 * What is left of a `delete-data` that was cut off. It asks for the words again if the database is
 * still there. Returns whether it deleted something.
 */
export async function finishDeletion(work: Work): Promise<boolean> {
  const { found, stack, keys, print, confirm } = work;
  const marker = readMarker(keys);
  if (!marker) return false;
  checkEngines(found);
  const at = found[marker.engine];
  if (at.state !== "ready")
    throw new StackError(
      `delete-data did not finish in ${TITLE[marker.engine]}, which is not installed any more. If its data is gone, remove ${markerFile(keys)}, then try again.`,
    );
  const all = await volumes(at.engine, stack);
  const database = find(all, stack, PG_DATA)?.created;
  if (database !== undefined && database !== marker.created[PG_DATA]) {
    print(
      `The database volume is not the one that delete-data began to delete. It stays.`,
    );
    forget(keys);
    return false;
  }
  await checkUnused(found, at.engine, stack, { stopped: true });
  print("Finishing the delete-data that was cut off.");
  if (database !== undefined)
    await agree(
      {
        ...work,
        confirm: (word, why) =>
          confirm(
            word,
            `${why}\nTo keep your data, type something else, and remove ${markerFile(keys)}.`,
          ),
      },
      at.engine,
      all,
    );
  await finish(work, at.engine, marker);
  return true;
}

/** Which engine has the data that `up` uses. It never guesses. */
async function choose(found: Engines, stack: Stack, saved?: string) {
  const all = await Promise.all(
    ready(found).map(async (engine) => ({
      engine,
      volumes: await volumes(engine, stack),
    })),
  );
  const there = all.filter((it) => it.volumes.length);
  if (!there.length)
    throw new StackError(
      `There is no data of Consent Layer here: ${all.map(({ engine }) => TITLE[engine.kind]).join(" and ") || "no engine"} has no volume ${DATA.map((data) => `${stack.name}_${data}`).join(" or ")}.`,
    );
  const one = there.find(({ engine }) => engine.kind === saved);
  if (one) return one;
  if (saved)
    throw new StackError(
      `settings.json says ${TITLE[saved as keyof typeof TITLE]}, but the data is in ${there.map(({ engine }) => TITLE[engine.kind]).join(" and ")}. So delete-data cannot know whether it is yours to delete.`,
    );
  if (there.length > 1)
    throw new StackError(
      "Docker and Podman both have data of Consent Layer, and there is no settings.json. So delete-data cannot know which one you mean.",
    );
  return there[0]!;
}

export async function deleteData(
  args: string[],
  io: Terminal,
  { stack, find: look = findEngines, ...ids }: Program,
): Promise<number> {
  const { env, home } = io;
  const print = (text: string) => {
    for (const line of text.split("\n")) io.print(forTerminal(line, 600));
  };
  const command = (name: string) =>
    consentCommand(name, { packaged: true, env, home });
  if (args.length) {
    print("Usage: consent-layer delete-data");
    return 2;
  }
  if (!stack) {
    print("This build has no containers, so it has no data to delete.");
    return 1;
  }
  const uid = ids.uid ?? process.getuid!();
  if (uid === 0) {
    print("Run delete-data as yourself, without sudo. Nothing was deleted.");
    return 1;
  }
  if (!io.interactive) {
    print(
      "delete-data asks you to confirm, so run it in a terminal. Nothing was deleted.",
    );
    return 1;
  }
  const keys = keyDirectory(env, home);
  let unlock: (() => void) | undefined;
  let ignore: (() => void) | undefined;
  try {
    const found = await look(env);
    makeKeyDirectory(keys, uid);
    unlock = await lock(stack, ids.locks);
    const saved = readSettings(env, home);
    const begin = () => {
      ignore = onInterrupt(
        () =>
          print(
            "delete-data goes on, so that nothing is left half deleted. Press Ctrl-C again to stop at once.",
          ),
        () => print(`Stopped at once. Finish it: ${command("delete-data")}`),
      );
    };
    const work: Work = {
      ...{ found, stack, keys, print },
      log: auditAnchorFile(env, home),
      confirm: async (word, why) => {
        print(why);
        if ((await io.ask(`Type "${word}" to go on. `)) !== word)
          throw new StackError("You did not confirm it.");
        begin();
      },
    };
    if (!(await finishDeletion(work))) {
      checkEngines(found);
      const { engine, volumes: all } = await choose(found, stack, saved?.engine); // prettier-ignore
      await checkUnused(found, engine, stack, { stopped: true });
      await agree(work, engine, all);
      const marker: Marker = {
        ...{ version: 1, engine: engine.kind },
        created: {
          [PG_DATA]: find(all, stack, PG_DATA)?.created ?? null,
          [REDIS_DATA]: find(all, stack, REDIS_DATA)?.created ?? null,
        },
      };
      await finish(work, engine, marker);
    }
    const kept = join(keys, BACKUPS);
    const saves = backups(keys);
    print("Your data is deleted. Your keys and settings stay.");
    if (existsSync(kept))
      print(
        [
          `Your backups stay too, in ${kept}${saves ? `: ${saves.count}, ${megabytes(saves.size)} together` : ""}.`,
          "They still hold private data: the audit log, and actions with their contents. If you do not need them, delete them by hand:",
          `  rm -r ${shellPath(kept, home)}`,
        ].join("\n"),
      );
    print(
      [
        "To start again with an empty database:",
        `  Start Consent Layer:  ${command("up")}`,
        `  Make a new passkey:   ${command("enroll")}`,
        `  Then restart your MCP clients, and confirm your rules and gateways again: ${command("revisions")}`,
      ].join("\n"),
    );
    return 0;
  } catch (error) {
    const stopped = error instanceof PromptAborted;
    print(
      stopped
        ? "Stopped."
        : `Not finished: ${error instanceof Error ? error.message : "unknown error"}`,
    );
    print(
      deletionBegan(keys)
        ? `A deletion has begun and did not end. To finish it, run ${command("delete-data")}`
        : `Nothing was deleted. Your data is unchanged.${ignore ? ` Start Consent Layer again: ${command("up")}` : ""}`,
    );
    return stopped ? ABORTED_EXIT : 1;
  } finally {
    ignore?.();
    unlock?.();
  }
}
