import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { StackError, TITLE, type Engine, type RunOptions } from "./engine.js";
import {
  ask,
  AUDIT_LOG,
  containers,
  isOurs,
  lines,
  MARK,
  OUR_POSTGRES,
  PG_DATA,
  type Plan,
  type Stack,
  withoutProxy,
} from "./stack.js";

/** In the key directory: `backups/<time>/`, each with the three files below. */
export const BACKUPS = "backups";
const DUMP = "database.dump";
const ABOUT = "about.txt";
const KEPT = 3;
const NAME = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ$/;
const UNFINISHED = ".unfinished";

const PGDATA = "/var/lib/postgresql/data";
/** Long enough for a large database: it ends an engine that hangs. */
const HOUR = 60 * 60_000;
const MB = 1024 * 1024;
export const megabytes = (bytes: number) =>
  `${bytes < 10 * MB ? (bytes / MB).toFixed(1) : Math.ceil(bytes / MB)} MB`;

/**
 * A file that `up` puts next to Postgres's own when it has the volume for itself: made by `up` and
 * ready, or taken over from v0.1.0 with a checked backup. It is in the volume, so it goes where the
 * data goes.
 */
export const READY = `${PGDATA}/consent-layer.ready`;

const volumeAt = (stack: Pick<Stack, "name">, data: string, options = "") =>
  `--mount=type=volume,src=${stack.name}_${data},dst=${options || PGDATA}`;
const once = (engine: Engine, stack: Pick<Stack, "name">, name: string) => [
  ...["run", "--pull=never", "--security-opt=no-new-privileges"],
  `--name=${stack.name}-${name}`,
  `--label=${MARK}=${stack.name}`,
  ...withoutProxy(engine.kind),
];

/** What is on a database volume. */
export interface Look {
  /** The names in Postgres's directory. */
  names: string[];
  /** Postgres's major version: of the files, and of the image. */
  version: string;
  wants: string;
  /** Changes whenever a Postgres server has started or stopped on it. */
  control: string;
  /** Whether the last server that started on it was ours. */
  ours: boolean;
  /** Bytes: how large it is, and what is free where the engine keeps its volumes. */
  used: number;
  free: number;
}
const LOOK = [
  `cd ${PGDATA}`,
  "ls -A | sed 's/^/name /'",
  'test ! -e PG_VERSION || echo "version $(cat PG_VERSION)"',
  'test ! -e global/pg_control || echo "control $(sha256sum < global/pg_control)"',
  `{ ! grep -q '${OUR_POSTGRES}' postmaster.opts 2>/dev/null || echo "ours yes"; }`,
  'echo "wants $PG_MAJOR"',
  'echo "used $(du -sk . | cut -f1)"',
  "echo \"free $(df -Pk . | awk 'NR==2 {print $4}')\"",
  "echo end",
].join(" && ");

/** Looks at the database volume through a read-only mount. It changes nothing. */
export async function look(
  engine: Engine,
  stack: Pick<Stack, "name">,
  image: string,
): Promise<Look> {
  const what = `Cannot look into the volume ${stack.name}_${PG_DATA}`;
  const said = lines(
    await ask(engine, what, [
      ...once(engine, stack, "check"),
      ...["--rm", "--network=none"],
      `${volumeAt(stack, PG_DATA)},readonly`,
      "--entrypoint=sh",
      image,
      "-c",
      LOOK,
    ]),
  );
  const all = (word: string) =>
    said
      .filter((line) => line.startsWith(`${word} `))
      .map((line) => line.slice(word.length + 1));
  const [used, free] = [all("used")[0], all("free")[0]].map(Number);
  // Only a full answer counts: a part of one could say that a file is not there.
  if (
    said.at(-1) !== "end" ||
    !Number.isSafeInteger(used) ||
    !Number.isSafeInteger(free)
  )
    throw new StackError(`${what}: its answer is not complete.`);
  return {
    names: all("name"),
    version: all("version")[0] ?? "",
    wants: all("wants")[0] ?? "",
    control: all("control")[0] ?? "",
    ours: all("ours").length > 0,
    used: used! * 1024,
    free: free! * 1024,
  };
}

/**
 * Stops before the first byte if a backup may not fit. All of it can be on one disk: the copy, the
 * dump, the restored database and what Postgres logs while it restores. Not exact: `used` counts
 * the log files of now too, so this asks for more than a backup takes.
 */
function checkSpace(engine: Engine, keys: string, { used, free }: Look) {
  const own = statfsSync(keys);
  for (const [need, there, where] of [
    [
      4 * used + 200 * MB,
      free,
      `where ${TITLE[engine.kind]} keeps its volumes`,
    ],
    [used + 20 * MB, own.bavail * own.bsize, `in ${keys}`],
  ] as const)
    if (there < need)
      throw new StackError(
        `There is not enough free disk space for a backup: up needs about ${megabytes(need)} ${where}, and ${megabytes(there)} are free. Make space, then try again. Your data is unchanged.`,
      );
}

/** Two servers that live only for a backup, each with a volume of its own. */
const COPY = "backup";
const RESTORED = "restore";

/** Removes both, also from a backup that was cut off. By their exact names, and only ours. */
export async function cleanUp(engine: Engine, stack: Stack) {
  const both = [COPY, RESTORED];
  for (const it of (await containers(engine)).filter(isOurs(stack)))
    if (both.some((name) => it.name === `${stack.name}-${name}`))
      await ask(engine, `Cannot remove ${it.name}`, ["rm", "--force", it.id]);
  const what = "Cannot remove the volumes of a backup";
  const ours = lines(
    await ask(engine, what, [
      ...["volume", "ls", "--format={{.Name}}"],
      `--filter=label=${MARK}=${stack.name}`,
    ]),
  ).filter((it) => both.some((name) => it === `${stack.name}_${name}`));
  if (ours.length) await ask(engine, what, ["volume", "rm", ...ours]);
}

/**
 * Podman forgets a volume, then removes its files. One that was killed in between left a copy of the
 * database that nothing lists. A new volume with that name has those files: so make it, then delete it.
 */
export async function sweepCopies(engine: Engine, stack: Stack) {
  const all = lines(
    await ask(engine, "Cannot list the volumes", [
      ...["volume", "ls", "--format={{.Name}}"],
    ]),
  );
  for (const name of [COPY, RESTORED])
    if (!all.includes(`${stack.name}_${name}`))
      await makeVolume(engine, stack, name);
  await cleanUp(engine, stack);
}

async function makeVolume(
  engine: Engine,
  stack: Pick<Stack, "name">,
  name: string,
) {
  const what = "Cannot make a volume for the backup";
  const volume = `${stack.name}_${name}`;
  await ask(engine, what, [
    ...["volume", "create", `--label=${MARK}=${stack.name}`],
    volume,
  ]);
  // Docker says that all is well for a volume that exists, also for one of yours.
  const label = await ask(engine, what, [
    ...["volume", "inspect", `--format={{index .Labels "${MARK}"}}`, volume],
  ]);
  if (label.trim() !== stack.name)
    throw new StackError(
      `The volume ${volume} exists already, and up did not make it. up needs this name for a moment, to check the backup. Copy what you need from it to another volume and remove it, then try again.`,
    );
}

/**
 * Copies the files of a database volume while no server runs on it, and starts a server on the copy.
 * So a backup of v0.1.0's data needs nothing written to its volume, not even by Postgres. The
 * migration step's check can log in there: it has the name of the real one on our network.
 */
async function startCopy(
  engine: Engine,
  plan: Plan,
  signal: AbortSignal,
): Promise<string> {
  const { stack } = plan;
  await makeVolume(engine, stack, COPY);
  await ask(
    engine,
    "Cannot copy the data",
    [
      ...once(engine, stack, COPY),
      ...["--rm", "--network=none"],
      volumeAt(stack, PG_DATA, "/from,readonly"),
      volumeAt(stack, COPY),
      "--entrypoint=sh",
      stack.images.postgres,
      "-c",
      `cp -a /from/. ${PGDATA}/ && sync`,
    ],
    { ms: HOUR, signal },
  );
  return startServer(engine, plan, COPY, signal, [
    `--network=${stack.name}`,
    "--network-alias=consent-layer-postgres",
  ]);
}

async function startServer(
  engine: Engine,
  { stack, database }: Plan,
  name: string,
  signal: AbortSignal,
  network: string[],
): Promise<string> {
  const id = (
    await ask(engine, "Cannot start a database for the backup", [
      ...once(engine, stack, name),
      ...["--detach", ...network, volumeAt(stack, name)],
      `--env=POSTGRES_USER=${database.owner}`,
      `--env=POSTGRES_DB=${database.name}`,
      // A new one is on no network, and is gone after the backup. It gets no password.
      "--env=POSTGRES_HOST_AUTH_METHOD=trust",
      stack.images.postgres,
    ])
  ).trim();
  const end = Date.now() + 180_000;
  for (;;) {
    const { stdout } = await engine.run(
      ["exec", id, "sh", "-c", DATABASE_READY],
      { ms: 10_000 },
    );
    if (stdout.startsWith("1")) return id;
    const state = await engine.run([
      ...["inspect", "--type=container", "--format={{.State.Status}}", id],
    ]);
    if (state.stdout.trim() === "exited" || Date.now() > end) {
      const { stdout, stderr } = await engine.run(["logs", "--tail=8", id]);
      throw new StackError(
        `A database for the backup did not start. Its last messages:\n${lines(stdout + stderr).join("\n")}`,
      );
    }
    await sleep(300, undefined, { signal });
  }
}

/** Asks Postgres for the database itself: after a first start that was cut off it has none. */
export const LISTENS = "pg_isready -q -h 127.0.0.1";
export const PSQL =
  'psql -X -q -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"';
export const QUERY = `${PSQL} -c "select 1"`;
export const DATABASE_READY = `${LISTENS} && ${QUERY}`;

/** `schema.table|rows|a hash of all rows`, for every table. The settings make text of rows the same. */
const TABLES = `${PSQL} <<'EOF'
set timezone = 'UTC'; set datestyle = 'ISO'; set intervalstyle = 'postgres'; set extra_float_digits = 1; set bytea_output = 'hex';
select format('select %L, count(*), md5(string_agg(md5(_row::text), '''' order by md5(_row::text) collate "C")) from %I.%I _row', schemaname || '.' || tablename, schemaname, tablename) from pg_tables where schemaname not in ('pg_catalog', 'information_schema') \\gexec
EOF`;
const tables = async (engine: Engine, id: string) =>
  lines(
    await ask(
      engine,
      "Cannot count the rows",
      ["exec", id, "sh", "-c", TABLES],
      { ms: HOUR },
    ),
  ).sort();

/** Runs a command in a server with a file as its input or output, never through this process. */
async function pipe(
  engine: Engine,
  what: string,
  args: string[],
  options: RunOptions,
) {
  const { status, stderr } = await engine.run(args, { ms: HOUR, ...options });
  if (status !== 0)
    throw new StackError(
      `${what}: ${lines(stderr).slice(-3).join(" ") || "it did not end"}`,
    );
}

/** So that what comes next cannot be on the disk without it, also after a power cut. */
export const fsync = (path: string) => {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

/**
 * Makes a backup and checks it: from the server `source`, which only `up` may use now, else from a
 * copy of the volume, which no server may use. `check` then runs against that server. Returns where the
 * backup is, and the volume's `control` from before it.
 */
export async function backUp(
  engine: Engine,
  plan: Plan,
  keys: string,
  {
    source,
    check,
    signal,
    print,
  }: {
    source?: string;
    check?: (id: string) => Promise<void>;
    signal: AbortSignal;
    print: (line: string) => void;
  },
): Promise<{ path: string; control: string }> {
  await cleanUp(engine, plan.stack);
  const found = await look(engine, plan.stack, plan.stack.images.postgres);
  checkSpace(engine, keys, found);
  let path;
  try {
    const from = source ?? (await startCopy(engine, plan, signal));
    await check?.(from);
    signal.throwIfAborted();
    path = await dump(engine, plan, from, keys, signal, print);
  } catch (error) {
    // `error` says more than what this can say. The next `up` cleans up too.
    await cleanUp(engine, plan.stack).catch(() => {});
    throw error;
  }
  await cleanUp(engine, plan.stack);
  return { path, control: found.control };
}

/**
 * Dumps the database next to the audit checkpoint log. Then it restores that file into a new server
 * and compares every table. Only a backup that passed gets its name.
 */
async function dump(
  engine: Engine,
  plan: Plan,
  source: string,
  keys: string,
  signal: AbortSignal,
  print: (line: string) => void,
): Promise<string> {
  const all = join(keys, BACKUPS);
  privateDirectory(all);
  const temp = join(all, UNFINISHED);
  rmSync(temp, { recursive: true, force: true });
  mkdirSync(temp, { mode: 0o700 });
  const file = join(temp, DUMP);
  const time = new Date();
  try {
    // The names of the roles stay out, and their rights: the migration step gives those again.
    const out = openSync(file, "wx", 0o600);
    try {
      const args = "--format=custom --no-owner --no-privileges";
      await pipe(
        engine,
        "Cannot write the backup",
        [
          ...["exec", source, "sh", "-c"],
          `pg_dump ${args} -U "$POSTGRES_USER" -d "$POSTGRES_DB"`,
        ],
        { output: out, signal },
      );
      fsyncSync(out);
    } finally {
      closeSync(out);
    }
    const before = await tables(engine, source);
    signal.throwIfAborted();
    print("      Wrote the backup. Restoring it into a throwaway database");

    await makeVolume(engine, plan.stack, RESTORED);
    const restored = await startServer(engine, plan, RESTORED, signal, [
      "--network=none",
    ]);
    const input = openSync(file, "r");
    try {
      await pipe(
        engine,
        "Cannot restore the backup, so it is not a good one",
        [
          ...["exec", "--interactive", restored, "sh", "-c"],
          'pg_restore --exit-on-error --no-owner --no-privileges -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
        ],
        { input, signal },
      );
    } finally {
      closeSync(input);
    }
    const after = await tables(engine, restored);
    const wrong = [...new Set([...before, ...after])].find(
      (row) => before.includes(row) !== after.includes(row),
    );
    if (wrong) {
      const table = wrong.split("|")[0]!;
      const rows = (from: string[]) =>
        from.find((row) => row.startsWith(`${table}|`))?.split("|")[1] ?? "no";
      throw new StackError(
        `The backup is not the same as your data: ${table} has ${rows(before)} rows, and ${rows(after)} in the backup. Nothing was migrated.`,
      );
    }

    copyFileSync(plan.files[AUDIT_LOG]!, join(temp, AUDIT_LOG));
    writeFileSync(
      join(temp, ABOUT),
      [
        `Consent Layer: a backup made by up on ${time.toISOString()}, before it changed the database.`,
        "How to restore it: docs/up.md, Restore a backup.",
        `image ${plan.stack.images.postgres}`,
        `owner ${plan.database.owner}`,
        `database ${plan.database.name}`,
        ...before.map((row) => `rows ${row.split("|").slice(0, 2).join(" ")}`),
        "",
      ].join("\n"),
      { mode: 0o600, flag: "wx" },
    );
    for (const name of [AUDIT_LOG, ABOUT]) {
      chmodSync(join(temp, name), 0o600);
      fsync(join(temp, name));
    }
    fsync(temp);
    const path = join(
      all,
      `${time.toISOString().slice(0, 19).replaceAll(":", "-")}Z`,
    );
    renameSync(temp, path);
    fsync(all);
    prune(all, basename(path));
    return path;
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}

/** Yours, a directory and not a link, chmod 700. */
function privateDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const found = lstatSync(path);
  if (
    !found.isDirectory() ||
    found.uid !== lstatSync(dirname(path)).uid ||
    (found.mode & 0o077) !== 0
  )
    throw new StackError(
      `${path} must be a directory of yours that only you can open. Run: chmod 700 ${path}`,
    );
}

/** The new one always stays, also if the clock went back. */
function prune(all: string, made: string) {
  const old = finished(all).filter((name) => name !== made);
  for (const name of old.slice(0, Math.max(0, old.length - (KEPT - 1))))
    rmSync(join(all, name), { recursive: true });
}
/** The checked backups, the oldest first. */
const finished = (all: string) =>
  existsSync(all)
    ? readdirSync(all, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && NAME.test(entry.name))
        .map((entry) => entry.name)
        .sort()
    : [];

/** For `status`: how many, how large together, and where. Undefined if there are none. */
export function backups(keys: string) {
  const all = join(keys, BACKUPS);
  const names = finished(all);
  if (!names.length) return undefined;
  const size = readdirSync(all, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .reduce(
      (sum, entry) => sum + lstatSync(join(entry.parentPath, entry.name)).size,
      0,
    );
  return { count: names.length, size, newest: names.at(-1)!, path: all };
}
