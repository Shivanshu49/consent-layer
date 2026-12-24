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
import { BACKUPS, backups, fsync, megabytes, sweepCopies } from "./backup.js";
import { stopAll } from "./down.js";
import {
  findEngines,
  StackError,
  TITLE,
  type Engine,
  type Found,
  type Kind,
} from "./engine.js";
import type { Terminal } from "./install.js";
import { readSettings } from "./settings.js";
import {
  ask,
  checkUnused,
  DATA,
  DELETION,
  deletionBegan,
  type Engines,
  KINDS,
  lines,
  lock,
  MADE_BY,
  MARK,
  makeKeyDirectory,
  onInterrupt,
  PG_DATA,
  type Program,
  ready,
  REDIS_DATA,
  type Stack,
  stillRuns,
  type Volume,
  volumes,
} from "./stack.js";

const WORDS = "delete data";
/** Who made a volume that is there only to delete what is left under its name. */
const LEFT = "delete-data";
/**
 * The file DELETION: which volumes you confirmed. A volume that was made later has another time, so
 * it is never taken for one of these.
 */
const Marker = z.strictObject({
  version: z.literal(1),
  engine: z.enum(["docker", "podman"]),
  /** Its address: another Docker on this machine does not have these volumes. */
  host: z.string(),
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
      `${DELETION} (${path}) has a value that delete-data did not write. Find out who changed it. Then remove that file.`,
    );
  }
}
/** Then nothing is known about a deletion that may have begun, and no command goes on. */
const damaged = (keys: string) => {
  try {
    readMarker(keys);
    return false;
  } catch {
    return true;
  }
};
const forget = (keys: string) => {
  rmSync(markerFile(keys));
  fsync(keys);
};

/** What both `delete-data` and an `up` that finishes it need. */
export interface Work {
  found: Engines;
  /** The engine in settings.json. */
  saved: Kind | undefined;
  stack: Stack;
  keys: string;
  /** The audit checkpoint log. */
  log: string;
  print: (line: string) => void;
  confirm: (word: string, why: string) => Promise<void>;
  /** What was done, for the list if something fails. */
  did: string[];
  /** The engine that it changes something in. */
  engine?: Engine;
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
    : labels[MADE_BY] === LEFT
      ? "made by a delete-data that did not finish; up can have used it since"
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
        : [
            `There is no database in ${TITLE[engine.kind]}. If you did not delete it, it is somewhere else, and stays there.`,
          ]),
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
  const { stack, keys, log, print, did } = work;
  work.engine = engine;
  const ran = await stopAll(
    engine,
    stack,
    print,
    "They may still run, or be done. Check that in the tool itself: the record of them goes with the data.",
  );
  if (ran.any)
    did.push(`Stopped ${ran.problems ? "a part of " : ""}Consent Layer`);
  if (ran.problems) throw new StackError("Not everything was stopped.");
  // The questions and the stop took time.
  await checkUnused(work.found, engine, stack, { stopped: true });
  const database = find(await volumes(engine, stack), stack, PG_DATA);
  if (database && !confirmed(database, marker, PG_DATA))
    throw new StackError(
      `The volume ${database.name} is not the one that you confirmed: another program made it since.`,
    );
  if (!deletionBegan(keys)) {
    writeSecret(markerFile(keys), JSON.stringify(marker), true);
    fsync(keys);
  }
  const tell = (text: string) => {
    did.push(text);
    print(`  ok  ${text}`);
  };
  // The database first: while it is there, you can still keep your data.
  for (const data of DATA)
    if (marker.created[data] !== null) await drop(work, engine, marker, data, tell); // prettier-ignore
  if (engine.kind === "podman") await sweepCopies(engine, stack);
  let aside: Stats | undefined;
  if (
    // Without a database that you confirmed, the log belongs to one that is somewhere else.
    marker.created[PG_DATA] !== null &&
    (aside = statSync(log, { throwIfNoEntry: false })) &&
    aside.size > 0
  ) {
    const kept = `${log}.deleted-${new Date().toISOString().replaceAll(":", "-")}`;
    renameSync(log, kept);
    fsync(dirname(log));
    tell(`Archived the audit checkpoint log: ${kept}`);
  }
  forget(keys);
}

const confirmed = (it: Volume, marker: Marker, data: (typeof DATA)[number]) =>
  it.created === marker.created[data] || it.labels[MADE_BY] === LEFT;

/** Deletes one of the volumes that you confirmed, with the files that a killed engine left of it. */
async function drop(
  { stack, keys }: Work,
  engine: Engine,
  marker: Marker,
  data: (typeof DATA)[number],
  tell: (text: string) => void,
) {
  const name = `${stack.name}_${data}`;
  const look = async () => find(await volumes(engine, stack), stack, data);
  for (let again = false; ; again = true) {
    let it = await look();
    const whole = it?.created === marker.created[data];
    if (!it) {
      // Podman forgets a volume, then removes its files. If it was killed in between, they are still
      // there, and a new volume with that name has them. So: make it, then delete it.
      await ask(engine, `Cannot look for files that are left of ${name}`, [
        ...["volume", "create", `--label=${MARK}=${stack.name}`],
        ...[`--label=${MADE_BY}=${LEFT}`, name],
      ]);
      it = await look();
    }
    // Also after that: the engine says yes too if another program made it just now.
    if (it && !confirmed(it, marker, data)) return;
    // Never by force: the engine refuses it too while a container has the volume.
    const { status, stderr } = await engine.run(["volume", "rm", name], {
      ms: 10 * 60_000,
    });
    if (status === 0)
      return tell(
        whole ? `Deleted ${name}` : `Deleted what was left of ${name}`,
      );
    if (status === null)
      throw new StackError(
        `${TITLE[engine.kind]} did not answer in time, so it is not known whether ${name} is deleted.`,
      );
    const there = await look();
    if (!there && !again) continue;
    // Only then nothing of it is deleted: Docker removes the files first, and can fail in the middle.
    if (whole && data === PG_DATA && /\bin use\b|being used/.test(stderr))
      forget(keys);
    throw new StackError(
      `Cannot delete ${name}: ${lines(stderr).slice(-3).join(" ") || "no reason was given"}${there || !it ? "" : `. Its files can still be in ${it.path}`}`,
    );
  }
}

/**
 * What is left of a `delete-data` that was cut off. It asks for the words again if the database is
 * still there. Returns whether it deleted something.
 */
export async function finishDeletion(work: Work): Promise<boolean> {
  const { found, stack, keys, print, confirm, saved } = work;
  const marker = readMarker(keys);
  if (!marker) return false;
  checkEngines(found);
  const at = found[marker.engine];
  const all = at.state === "ready" ? await volumes(at.engine, stack) : [];
  const other = marker.engine === "docker" ? "podman" : "docker";
  // It asked you about the engine in settings.json, or the only one with data. So this file is from
  // another installation, for example in an old copy of the key directory.
  const database = find(all, stack, PG_DATA);
  if (
    !database &&
    saved !== marker.engine &&
    (await hasDatabase(found[other], stack))
  ) {
    forget(keys);
    print(
      `${DELETION} belongs to a deletion in ${TITLE[marker.engine]}, and your data is in ${TITLE[other]}. That file was removed. Your data is unchanged.`,
    );
    return false;
  }
  if (at.state !== "ready")
    throw new StackError(
      `delete-data did not finish in ${TITLE[marker.engine]}, which is not installed any more. If its data is gone, remove ${markerFile(keys)}, then try again.`,
    );
  if (at.engine.host !== marker.host)
    throw new StackError(
      `delete-data did not finish in the ${TITLE[marker.engine]} at ${marker.host}, and now ${TITLE[marker.engine]} is at ${at.engine.host}. Your old data can still be in the first one. Use that one again, then run delete-data.`,
    );
  if (database && !confirmed(database, marker, PG_DATA)) {
    print(
      `The database volume is not the one that delete-data began to delete. It stays.`,
    );
    forget(keys);
    return false;
  }
  await checkUnused(found, at.engine, stack, { stopped: true });
  print("Finishing the delete-data that was cut off.");
  // Always, whatever the marker and the label say: `up` can have used a volume that drop() made, and
  // an old marker can come back. One question too many is fine, a missing one is not.
  if (database)
    await agree(
      {
        ...work,
        confirm: (word, why) =>
          confirm(
            word,
            `${why}\n${marker.engine === "docker" ? "Docker can have deleted a part of it already. " : ""}To keep what is there, type something else, and remove ${markerFile(keys)}.`,
          ),
      },
      at.engine,
      all,
    );
  await finish(work, at.engine, marker);
  return true;
}

const hasDatabase = async (it: Found, stack: Stack) =>
  it.state === "ready" &&
  !!find(await volumes(it.engine, stack), stack, PG_DATA);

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
  const holds = there.filter((it) => find(it.volumes, stack, PG_DATA));
  const one = there.find(({ engine }) => engine.kind === saved);
  if (one && (holds.includes(one) || !holds.length)) return one;
  if (one)
    throw new StackError(
      `Your database is in ${TITLE[holds[0]!.engine.kind]}, not in ${TITLE[one.engine.kind]}, which settings.json names. So delete-data cannot know what is yours to delete.`,
    );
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
  const did: string[] = [];
  let work: Work | undefined;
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
    work = {
      ...{ found, stack, keys, print, did, saved: saved?.engine },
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
        ...{ version: 1, engine: engine.kind, host: engine.host },
        created: {
          [PG_DATA]: find(all, stack, PG_DATA)?.created ?? null,
          [REDIS_DATA]: find(all, stack, REDIS_DATA)?.created ?? null,
        },
      };
      await finish(work, engine, marker);
    }
    const kept = join(keys, BACKUPS);
    let saves: ReturnType<typeof backups>;
    try {
      saves = backups(keys);
    } catch {
      // Only their number and size are not known.
    }
    const gone = did.some((text) => text.endsWith(` ${stack.name}_${PG_DATA}`));
    print(
      gone
        ? "Your data is deleted. Your keys and settings stay."
        : "There is no database here now. Your keys, your settings and the audit checkpoint log stay.",
    );
    if (existsSync(kept))
      print(
        [
          `Your backups stay too, in ${kept}${saves ? `: ${saves.count}, ${megabytes(saves.size)} together` : ""}.`,
          "They still hold private data: the audit log, and actions with their contents. If you do not need them, delete them by hand:",
          `  rm -r ${shellPath(kept, home)}`,
        ].join("\n"),
      );
    for (const kind of KINDS)
      if (
        kind !== work.engine?.kind &&
        (await hasDatabase(found[kind], stack).catch(() => false))
      )
        print(
          `${TITLE[kind]} still has another database. While it is there, up does not start an empty one. If you do not need it, delete it by hand first: ${kind} volume rm ${stack.name}_${PG_DATA}`,
        );
    if (!gone) return 0;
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
    if (did.length) print("Done before that:");
    for (const text of did) print(`  ${text}`);
    if (work?.engine)
      for (const line of (await stillRuns(work.engine, stack)).says)
        print(line);
    if (damaged(keys)) return 1;
    print(
      deletionBegan(keys)
        ? `A deletion has begun and did not end. To finish it, run ${command("delete-data")}`
        : did.some((text) => text.startsWith("Deleted "))
          ? "What is listed above is deleted."
          : `Nothing was deleted. Your data is unchanged.${did.length ? ` Start Consent Layer again: ${command("up")}` : ""}`,
    );
    return stopped ? ABORTED_EXIT : 1;
  } finally {
    ignore?.();
    unlock?.();
  }
}
