import { randomBytes } from "node:crypto";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { describe, expect, inject, it, vi } from "vitest";
import { startTestApi } from "../test/harness.js";
import { createApi } from "./app.module.js";
import { MIGRATION_LOCK, migrateDb, openDb, openRuntimeDb } from "./db.js";
import { loadMigrationEnv } from "./env.js";
import { runMigrations } from "./consent-migrate.js";

const MIGRATIONS = fileURLToPath(new URL("../drizzle", import.meta.url));

/** The migrations folder as it was at `tag` (inclusive): what an older install has applied. */
function migrationsUpTo(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), "consent-migrations-"));
  cpSync(MIGRATIONS, dir, { recursive: true });
  const journalFile = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalFile, "utf8")) as {
    entries: { tag: string }[];
  };
  const last = journal.entries.findIndex((e) => e.tag === tag);
  expect(last).toBeGreaterThanOrEqual(0);
  for (const e of journal.entries.slice(last + 1))
    rmSync(join(dir, `${e.tag}.sql`));
  journal.entries = journal.entries.slice(0, last + 1);
  writeFileSync(journalFile, JSON.stringify(journal));
  return dir;
}

/** Runs SQL as the cluster's admin (a superuser), in `url`'s database or the default one. */
async function admin(text: string, url: URL | string = inject("ownerUrl")) {
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return (await client.query<Record<string, unknown>>(text)).rows;
  } finally {
    await client.end();
  }
}

/** The owner's URL for a new, empty database. */
async function freshDatabase(name = `t_${randomBytes(6).toString("hex")}`) {
  await admin(`create database ${pg.escapeIdentifier(name)}`);
  const url = new URL(inject("ownerUrl"));
  url.pathname = `/${encodeURIComponent(name)}`;
  return url;
}

/** The same database as another role. */
function as(url: URL, name: string, password: string) {
  const other = new URL(url);
  other.username = encodeURIComponent(name);
  other.password = encodeURIComponent(password);
  return other.toString();
}
const runtime = (url: URL) =>
  as(url, inject("runtimeUser"), inject("runtimePassword"));

/** An install from before 0010, as its own version left it: migrated, no grant on the journal. */
const olderInstall = (url: URL) =>
  migrateFolder(url, migrationsUpTo("0009_actions_agent_idx"));
async function migrateFolder(url: URL, migrationsFolder: string) {
  const pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(drizzle(pool), { migrationsFolder });
  await pool.end();
}

/** Today's migrations and one more: a newer version's, or a broken one. */
function migrationsPlus(statements: string): string {
  const dir = mkdtempSync(join(tmpdir(), "consent-migrations-"));
  cpSync(MIGRATIONS, dir, { recursive: true });
  const journalFile = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalFile, "utf8")) as {
    entries: { idx: number; when: number; tag: string }[];
  };
  const last = journal.entries.at(-1)!;
  journal.entries.push({
    ...last,
    idx: last.idx + 1,
    when: last.when + 1000,
    tag: "9999_next",
  });
  writeFileSync(join(dir, "9999_next.sql"), statements);
  writeFileSync(journalFile, JSON.stringify(journal));
  return dir;
}

const applied = async (url: URL) =>
  Number(
    (
      await admin("select count(*) as n from drizzle.__drizzle_migrations", url)
    )[0]!.n,
  );
const tables = async (url: URL) =>
  (
    await admin(
      "select schemaname || '.' || tablename as name from pg_tables where schemaname in ('public', 'drizzle') order by 1",
      url,
    )
  ).map((r) => r.name);
const TOTAL = (
  JSON.parse(
    readFileSync(join(MIGRATIONS, "meta", "_journal.json"), "utf8"),
  ) as { entries: unknown[] }
).entries.length;

describe("the migration step", () => {
  it("makes the runtime role, migrates and grants; the API then runs as that role without migrating", async () => {
    // Names and a password that need quoting everywhere.
    const id = randomBytes(4).toString("hex");
    const url = await freshDatabase(`my "db" ${id}`);
    const name = `app 'x' "y" ${id}`;
    const password = "p@ss:w/rd %20 ' \" $1 é";
    const app = as(url, name, password);

    expect(await migrateDb(app, url.toString())).toBe(TOTAL);
    const { db, close } = await openRuntimeDb(app);
    try {
      expect(
        (await db.execute("select kill_switch from settings")).rows,
      ).toEqual([{ kill_switch: false }]);
      await expect(
        db.execute("delete from audit_events"),
      ).rejects.toHaveProperty("cause.code", "42501");
      await expect(
        db.execute("delete from drizzle.__drizzle_migrations"),
      ).rejects.toHaveProperty("cause.code", "42501");
    } finally {
      await close();
    }
    // Again, as on every start: nothing to do, and an existing role keeps its password.
    expect(await migrateDb(as(url, name, "another"), url.toString())).toBe(0);
    await (await openRuntimeDb(app)).close();
    const [role] = await admin(
      `select rolsuper, rolcreaterole, rolcreatedb, rolpassword from pg_authid where rolname = ${pg.escapeLiteral(name)}`,
    );
    expect(role).toMatchObject({
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolpassword: expect.stringMatching(/^SCRAM-SHA-256\$/) as string,
    });
  });

  it("refuses one role for both, and a missing role it has no password for", async () => {
    const url = await freshDatabase();
    await expect(migrateDb(url.toString(), url.toString())).rejects.toThrow(
      /same role/,
    );
    expect(await tables(url)).toEqual([]);
    await expect(
      migrateDb(
        as(url, `none_${randomBytes(4).toString("hex")}`, ""),
        url.toString(),
      ),
    ).rejects.toThrow(/does not exist.*no password/);

    // An owner that may not create roles: the error (and Postgres's log) quotes the statement.
    const id = randomBytes(4).toString("hex");
    await admin(
      `create role plain_${id} login password 'pw'; alter database ${pg.escapeIdentifier(url.pathname.slice(1))} owner to plain_${id}`,
    );
    const failed = await migrateDb(
      as(url, `new_${id}`, "s3cret-pw"),
      as(url, `plain_${id}`, "pw"),
    ).catch((err: unknown) => err as Error);
    expect(failed).toHaveProperty("cause.code", "42501");
    expect((failed as Error).message).toContain(`create role "new_${id}"`);
    expect((failed as Error).message).not.toContain("s3cret");
    expect(await tables(url)).toEqual([]);
  });

  it("rolls everything back when the last migration breaks halfway, and the next run keeps the data", async () => {
    const url = await freshDatabase();
    await olderInstall(url);
    await admin("insert into settings (id, kill_switch) values (1, true)", url);
    const [had, count] = [await tables(url), await applied(url)];
    expect(count).toBe(10);

    const broken = migrationsPlus(
      'create table "half" ("x" int);--> statement-breakpoint\nselect no_such_function();',
    );
    await expect(
      migrateDb(runtime(url), url.toString(), broken),
    ).rejects.toHaveProperty(
      "cause.message",
      "function no_such_function() does not exist",
    );
    // 0010 to 0014 worked and are gone again too: the old version can still run on this.
    expect(await tables(url)).toEqual(had);
    expect(await applied(url)).toBe(count);

    expect(await migrateDb(runtime(url), url.toString())).toBe(TOTAL - count);
    expect(await admin("select kill_switch from settings", url)).toEqual([
      { kill_switch: true },
    ]);
  });

  it("refuses a database a newer version has migrated, and changes nothing", async () => {
    const url = await freshDatabase();
    const newer = migrationsPlus('create table "from_the_future" ("x" int);');
    expect(await migrateDb(runtime(url), url.toString(), newer)).toBe(
      TOTAL + 1,
    );
    const had = await tables(url);
    for (const open of [
      () => migrateDb(runtime(url), url.toString()),
      () => openRuntimeDb(runtime(url)),
      // Outside a container too: a checkout older than the database.
      () => openDb(runtime(url), url.toString()),
      () => openDb(url.toString()),
    ])
      await expect(open()).rejects.toThrow(/newer version of Consent Layer/);
    expect(await tables(url)).toEqual(had);
    expect(await applied(url)).toBe(TOTAL + 1);
  });

  it("runs as a command: says what it did, exits 1 with the reason, and never shows a password", async () => {
    const url = await freshDatabase();
    const run = async (migrationDatabaseUrl: string) => {
      const lines: string[] = [];
      const code = await runMigrations(
        () => ({
          databaseUrl: runtime(url),
          migrationDatabaseUrl,
          warnings: [],
        }),
        (line) => lines.push(line),
      );
      return { code, text: lines.join("\n") };
    };
    expect(await run(url.toString())).toEqual({
      code: 0,
      text: `Database migrated: ${TOTAL} applied.`,
    });
    expect(await run(url.toString())).toEqual({
      code: 0,
      text: "Database up to date: nothing to migrate.",
    });
    const wrong = await run(as(url, url.username, "s3cret-pw"));
    expect(wrong.code).toBe(1);
    expect(wrong.text).toMatch(/^Migration failed: password authentication/);
    expect(wrong.text).not.toContain("s3cret");
  });

  it("goes from the two files to the container's address, in container mode only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "consent-migrate-"));
    const url = await freshDatabase();
    const file = (name: string, text: string) => {
      writeFileSync(join(dir, name), `${text}\n`, { mode: 0o600 });
      return join(dir, name);
    };
    url.hostname = "127.0.0.1";
    const env = {
      CONSENT_DATABASE_URL_FILE: file("app.url", runtime(url)),
      CONSENT_MIGRATION_DATABASE_URL_FILE: file("owner.url", url.toString()),
    };
    const run = async (over: NodeJS.ProcessEnv) => {
      const lines: string[] = [];
      const code = await runMigrations(
        () => loadMigrationEnv({ ...env, ...over }),
        (line) => lines.push(line),
      );
      return `${code} ${lines.join("\n")}`;
    };
    expect(await run({})).toMatch(
      /^1 Migration failed: The migration step runs in its container only/,
    );
    // The name is Postgres's on the containers' network. (Not a boundary: /etc/hosts can name it.)
    expect(await run({ CONSENT_CONTAINER: "1" })).toMatch(
      /^1 Migration failed: getaddrinfo \S+ consent-layer-postgres/,
    );
    expect(await tables(url)).toEqual([]);
  });
});

describe("the check before the migration step", () => {
  const check = async (login: string, owner: string, args = ["--check"]) => {
    const said: string[] = [];
    const code = await runMigrations(
      () => ({ databaseUrl: login, migrationDatabaseUrl: owner, warnings: [] }),
      (line) => said.push(line),
      args,
    );
    return { code, said: said.join("\n") };
  };

  it("says what is to do and changes nothing", async () => {
    const url = await freshDatabase();
    const owner = url.toString();
    const app = as(url, `new_${randomBytes(4).toString("hex")}`, "pw");
    // A new server, without the runtime role.
    expect(await check(app, owner)).toEqual({
      code: 0,
      said: `{"pending":${TOTAL},"empty":true,"checkpoint":0}`,
    });
    expect(await tables(url)).toEqual([]);
    // v0.1.0 has all the migrations, but its role may not look: the step has to run.
    await openDb(runtime(url), owner).then(({ close }) => close());
    await admin(
      `revoke usage on schema drizzle from ${pg.escapeIdentifier(inject("runtimeUser"))}`,
      url,
    );
    expect(await check(runtime(url), owner)).toEqual({
      code: 0,
      said: `{"pending":${TOTAL},"empty":false,"checkpoint":0}`,
    });
    await migrateDb(runtime(url), owner);
    expect(await check(runtime(url), owner)).toEqual({
      code: 0,
      said: '{"pending":0,"empty":false,"checkpoint":0}',
    });
    // Then the checkpoint log must have entries too.
    await admin(
      "insert into audit_checkpoints values (300, 'h', 'm', now()), (9, 'h', 'm', now())",
      url,
    );
    expect((await check(runtime(url), owner)).said).toBe(
      '{"pending":0,"empty":false,"checkpoint":300}',
    );
  });

  it("refuses a password that Postgres does not have, for either role, and names the role", async () => {
    const url = await freshDatabase();
    await migrateDb(runtime(url), url.toString());
    const wrong = as(url, inject("runtimeUser"), "not-the-password");
    expect(await check(wrong, url.toString())).toEqual({
      code: 1,
      said: `Check failed: password authentication failed for user "${inject("runtimeUser")}"`,
    });
    const owner = decodeURIComponent(url.username);
    expect(
      await check(runtime(url), as(url, owner, "not-the-password")),
    ).toEqual({
      code: 1,
      said: `Check failed: password authentication failed for user "${owner}"`,
    });
  });

  it("refuses other arguments, so a mistake never migrates", async () => {
    const url = await freshDatabase();
    const { code } = await check(runtime(url), url.toString(), ["--chek"]);
    expect(code).toBe(2);
    expect(await tables(url)).toEqual([]);
  });
});

describe("two migration steps at once", () => {
  it("lets one run: the other stops, says why and changes nothing", async () => {
    const url = await freshDatabase();
    const other = new pg.Client({ connectionString: url.toString() });
    await other.connect();
    await other.query("select pg_advisory_lock($1)", [MIGRATION_LOCK]);
    const role = `new_${randomBytes(4).toString("hex")}`;
    await expect(
      migrateDb(as(url, role, "pw"), url.toString()),
    ).rejects.toThrow("Another migration is running");
    expect(await tables(url)).toEqual([]);
    expect(
      await admin(`select 1 from pg_roles where rolname = '${role}'`),
    ).toEqual([]);

    // The lock is the connection's: a step that dies, however it dies, frees it.
    await other.end();
    const both = await Promise.allSettled([
      migrateDb(runtime(url), url.toString()),
      migrateDb(runtime(url), url.toString()),
    ]);
    expect(both.map((r) => r.status)).toContain("fulfilled");
    for (const r of both)
      if (r.status === "rejected")
        expect(String(r.reason)).toContain("Another migration is running");
    expect(await applied(url)).toBe(TOTAL);
    await (await openRuntimeDb(runtime(url))).close();
  });
});

describe("a runtime password Postgres would change", () => {
  it.each([
    ["U+00AD", "\u00ad"],
    ["U+200B", "\u200b"],
    ["U+1680", "\u1680"],
    ["U+FE0F", "\ufe0f"],
  ])(
    "is refused before the role is made (%s), naming the file and not the value",
    async (_, character) => {
      const url = await freshDatabase();
      const role = `odd_${randomBytes(4).toString("hex")}`;
      const failed = await migrateDb(
        as(url, role, `s3cret${character}pw`),
        url.toString(),
      ).catch((err: unknown) => err as Error);
      expect(failed).toBeInstanceOf(Error);
      expect((failed as Error).message).toMatch(/password in database\.url/);
      expect((failed as Error).message).not.toMatch(/s3cret|pw/);
      expect(
        await admin(`select 1 from pg_roles where rolname = '${role}'`),
      ).toEqual([]);
      expect(await tables(url)).toEqual([]);
    },
  );
});

describe("the API in a container", () => {
  it("never migrates: an empty or older database is refused and left as it is", async () => {
    const url = await freshDatabase();
    await expect(openRuntimeDb(runtime(url))).rejects.toThrow(
      /needs a migration/,
    );
    expect(await tables(url)).toEqual([]);

    await olderInstall(url);
    await expect(openRuntimeDb(runtime(url))).rejects.toThrow(
      /needs a migration/,
    );
    expect(await applied(url)).toBe(10);

    // Up to date, but last migrated by v0.1.0: its runtime role could not see that.
    await migrateDb(runtime(url), url.toString());
    await admin(
      `revoke all on schema drizzle from ${inject("runtimeUser")}`,
      url,
    );
    await expect(openRuntimeDb(runtime(url))).rejects.toThrow(
      /needs a migration/,
    );
  });

  it("refuses a role that owns the tables or can act as their owner", async () => {
    const url = await freshDatabase();
    const id = randomBytes(4).toString("hex");
    // The tables belong to a plain role here: being its member is enough to disable a trigger.
    await admin(
      `create role owner_${id} login password 'pw'; create role member_${id} login password 'pw' in role owner_${id};
       alter database ${pg.escapeIdentifier(url.pathname.slice(1))} owner to owner_${id}`,
    );
    const owner = as(url, `owner_${id}`, "pw");
    await migrateDb(runtime(url), owner);
    await (await openRuntimeDb(runtime(url))).close();
    for (const role of [owner, as(url, `member_${id}`, "pw"), url.toString()])
      await expect(openRuntimeDb(role)).rejects.toThrow(/owns the tables/);
  });

  it("refuses a superuser, also one that logs in as the runtime role", async () => {
    const url = await freshDatabase();
    const id = randomBytes(4).toString("hex");
    const app = inject("runtimeUser");
    // Also before there is a table to own.
    await expect(openRuntimeDb(url.toString())).rejects.toThrow(
      /plain runtime role/,
    );
    await migrateDb(runtime(url), url.toString());
    const refused = async (login: string) => {
      const client = new pg.Client({ connectionString: login });
      await client.connect();
      try {
        // What the disguise is worth: seen from inside, it is the runtime role until it resets it.
        const { rows } = await client.query<{ u: string }>(
          "select current_user as u",
        );
        expect(rows[0]!.u).toBe(app);
      } finally {
        await client.end();
      }
      await expect(openRuntimeDb(login)).rejects.toThrow(/plain runtime role/);
    };
    const superuser = async (name: string) => {
      await admin(`create role ${name} login superuser password 'pw'`);
      return as(url, name, "pw");
    };
    await expect(openRuntimeDb(await superuser(`super_${id}`))).rejects.toThrow(
      /plain runtime role/,
    );

    // 1. An option in the URL.
    const option = new URL(as(url, `super_${id}`, "pw"));
    option.searchParams.set("options", `-c role=${app}`);
    await refused(option.toString());
    // 2. The environment.
    vi.stubEnv("PGOPTIONS", `-c role=${app}`);
    try {
      await refused(as(url, `super_${id}`, "pw"));
    } finally {
      vi.unstubAllEnvs();
    }
    // 3. A setting of the role, and 4. one of the database, for whoever logs in to it.
    const set = await superuser(`set_${id}`);
    await admin(`alter role set_${id} set role = '${app}'`);
    await refused(set);
    // No superuser and no owner, but not who it says it is either.
    await admin(
      `create role acts_${id} login password 'pw' in role ${app}; alter role acts_${id} set role = '${app}'`,
    );
    await refused(as(url, `acts_${id}`, "pw"));
    await admin(
      `alter database ${pg.escapeIdentifier(url.pathname.slice(1))} set role = '${app}'`,
    );
    await refused(as(url, `super_${id}`, "pw"));
    // The runtime role itself is still welcome.
    await (await openRuntimeDb(runtime(url))).close();
  });

  it("refuses a role that can become a superuser, directly or through another role", async () => {
    const url = await freshDatabase();
    const id = randomBytes(4).toString("hex");
    await migrateDb(runtime(url), url.toString());
    await admin(
      `create role boss_${id} superuser; create role team_${id} in role boss_${id}`,
    );
    for (const [name, how] of [
      ["direct", `in role boss_${id}`],
      ["through", `in role team_${id}`],
      ["noinherit", `noinherit in role boss_${id}`],
    ] as const) {
      const role = `${name}_${id}`;
      await admin(`create role ${role} login password 'pw' ${how}`);
      // It is no superuser when it logs in: one SET ROLE makes it one.
      await expect(openRuntimeDb(as(url, role, "pw")), name).rejects.toThrow(
        /plain runtime role/,
      );
    }
    await (await openRuntimeDb(runtime(url))).close();
  });

  /** A runtime role of its own that the API starts with, and what makes it more than that. */
  const refusedOnce = async (url: URL, change: (role: string) => string) => {
    const role = `role_${randomBytes(4).toString("hex")}`;
    await admin(`create role ${role} login noinherit password 'pw'`);
    const login = as(url, role, "pw");
    await migrateDb(login, url.toString());
    await (await openRuntimeDb(login)).close();
    await admin(change(role), url);
    await expect(openRuntimeDb(login), change("role")).rejects.toThrow(
      /plain runtime role/,
    );
    return login;
  };

  it("refuses a role that can run programs or write files as the server", async () => {
    const url = await freshDatabase();
    for (const strong of [
      "pg_execute_server_program",
      "pg_write_server_files",
    ]) {
      await refusedOnce(url, (role) => `grant ${strong} to ${role}`);
      await refusedOnce(
        url,
        (role) =>
          `create role team_${role} in role ${strong}; grant team_${role} to ${role}`,
      );
    }
  });

  it("refuses a role that can act as the owner of either schema, which can drop its tables", async () => {
    const url = await freshDatabase();
    const database = pg.escapeIdentifier(url.pathname.slice(1));
    // Whoever owns the database is pg_database_owner, which owns public (Postgres 15 and later).
    const owner = await refusedOnce(
      url,
      (role) => `alter database ${database} owner to ${role}`,
    );
    // The tables are not its own. What it could do all the same:
    await admin("begin; drop table audit_events cascade; rollback", owner);
    await refusedOnce(
      url,
      (role) =>
        `create role owner_${role}; alter database ${database} owner to owner_${role}; grant owner_${role} to ${role}`,
    );
    await admin(`alter database ${database} owner to ${url.username}`);
    for (const schema of ["public", "drizzle"])
      await refusedOnce(
        url,
        (role) => `alter schema ${schema} owner to ${role}`,
      );
  });

  it("starts with the role v0.1.0 made, by its own script", async () => {
    // v0.1.0's infra/postgres-init/10-runtime-role.sh, then its API: the owner migrates and grants.
    const url = await freshDatabase();
    const role = `v010_${randomBytes(4).toString("hex")}`;
    await admin(`CREATE ROLE ${role} LOGIN PASSWORD 'pw'`, url);
    const login = as(url, role, "pw");
    await (await openDb(login, url.toString())).close();
    await migrateDb(login, url.toString());
    await (await openRuntimeDb(login)).close();
  });

  it("starts after the migration step and holds, approves and hands out an action", async () => {
    const t = await startTestApi({
      freshDatabase: true,
      env: { container: true },
    });
    try {
      await t.reset();
      const held = await t.proposeRaw();
      expect(held.decision).toBe("ASK");
      expect((await t.approve(held.id)).status).toBe(200);
      expect(await t.claimAll()).toEqual([held.id]);
      expect(await t.audit.verify()).toMatchObject({ valid: true });
      // The same API on a database nobody migrated: it changes nothing there.
      const owner = await freshDatabase();
      const tables = () =>
        admin("select 1 from pg_tables where tablename = 'actions'", owner);
      const empty = { ...t.env, databaseUrl: runtime(owner) };
      await expect(createApi(empty)).rejects.toThrow(/needs a migration/);
      expect(await tables()).toHaveLength(0);
      // Without the setting the API migrates by itself, as in a checkout.
      const { container, ...outside } = empty;
      expect(container).toBe(true);
      const api = await createApi(
        { ...outside, migrationDatabaseUrl: owner.toString() },
        { logLevels: [] },
      );
      await api.close();
      expect(await tables()).toHaveLength(1);
    } finally {
      await t.close();
    }
  });
});

describe("upgrading from passkey activation (0007)", () => {
  it("ends every session opened before it, and unlinks enrolments that claim a taken credential id", async () => {
    const url = await freshDatabase();

    const old = new pg.Pool({ connectionString: url.toString() });
    await migrate(drizzle(old), {
      migrationsFolder: migrationsUpTo("0007_passkey_activation"),
    });
    await old.query(
      "insert into auth_user (id, name, email, email_verified) values ('owner', 'Owner', 'owner@consent-layer.invalid', true)",
    );
    await old.query(
      "insert into auth_session (id, expires_at, token, user_id) values ('s1', now() + interval '1 day', 't1', 'owner'), ('s2', now() + interval '1 day', 't2', 'owner')",
    );
    // Two enrolments claiming one credential id (possible before 0008): the earlier one keeps it.
    await old.query(
      `insert into auth_enrollment_codes (code_hash, id, created_at, expires_at, consumed_at, credential_id, activate_by) values
         ('h1', 'e1', now() - interval '2 minutes', now(), now(), 'cred', now() + interval '5 minutes'),
         ('h2', 'e2', now() - interval '1 minute', now(), now(), 'cred', now() + interval '5 minutes')`,
    );
    await old.end();

    const { close } = await openDb(url.toString());
    await close();
    const after = new pg.Pool({ connectionString: url.toString() });
    try {
      expect((await after.query("select id from auth_session")).rows).toEqual(
        [],
      );
      expect(
        (
          await after.query(
            "select id, credential_id, activate_by is null as unlinked from auth_enrollment_codes order by id",
          )
        ).rows,
      ).toEqual([
        { id: "e1", credential_id: "cred", unlinked: false },
        { id: "e2", credential_id: null, unlinked: true },
      ]);
      // And from now on one credential id belongs to one enrolment.
      await expect(
        after.query(
          "update auth_enrollment_codes set credential_id = 'cred' where id = 'e2'",
        ),
      ).rejects.toThrow(/unique/);
    } finally {
      await after.end();
    }
  });
});

describe("upgrading to phone pairing (0010)", () => {
  it("keeps the older actions in their order, before every new one (0018)", async () => {
    const url = await freshDatabase();
    await migrateFolder(url, migrationsUpTo("0017_audit_details"));
    const ids = ["01B", "01D", "01A", "01C"];
    for (const id of ids)
      await admin(
        `insert into actions (id, agent, server, tool, action, risk, provenance, decision, rule_id, reason, status, params_preview, limit_params, created_at, updated_at) values ('${id}', 'a', 's', 't', 's.t', 0, 'agent', 'ALLOW', 'r', 'r', 'done', '{}', '{}', now(), now())`,
        url,
      );
    await migrateFolder(url, MIGRATIONS);
    await admin(
      `insert into actions (id, agent, server, tool, action, risk, provenance, decision, rule_id, reason, status, params_preview, limit_params, created_at, updated_at) values ('00Z', 'a', 's', 't', 's.t', 0, 'agent', 'ALLOW', 'r', 'r', 'done', '{}', '{}', now(), now())`,
      url,
    );
    expect(
      (await admin("select id from actions order by seq", url)).map(
        (r) => r.id,
      ),
    ).toEqual(["01A", "01B", "01C", "01D", "00Z"]);
  });

  it("marks every passkey and enrolment from before it as a desktop one", async () => {
    const url = await freshDatabase();

    const old = new pg.Pool({ connectionString: url.toString() });
    await migrate(drizzle(old), {
      migrationsFolder: migrationsUpTo("0009_actions_agent_idx"),
    });
    await old.query(
      "insert into auth_user (id, name, email, email_verified) values ('owner', 'Owner', 'owner@consent-layer.invalid', true)",
    );
    await old.query(
      "insert into auth_passkey (id, public_key, user_id, credential_id, counter, device_type, backed_up, activated_at) values ('pk', 'key', 'owner', 'cred', 0, 'singleDevice', false, now())",
    );
    await old.query(
      "insert into auth_enrollment_codes (code_hash, id, created_at, expires_at) values ('h', 'e', now(), now())",
    );
    await old.end();

    const { close } = await openDb(url.toString());
    await close();
    const after = new pg.Pool({ connectionString: url.toString() });
    try {
      expect(
        (
          await after.query(
            "select channel, device_key_fingerprint from auth_passkey",
          )
        ).rows,
      ).toEqual([{ channel: "desktop", device_key_fingerprint: null }]);
      expect(
        (
          await after.query(
            "select channel, pairing_attempts from auth_enrollment_codes",
          )
        ).rows,
      ).toEqual([{ channel: "desktop", pairing_attempts: 0 }]);
      await expect(
        after.query("update auth_passkey set channel = 'tablet'"),
      ).rejects.toThrow(/check/);
    } finally {
      await after.end();
    }
  });
});
