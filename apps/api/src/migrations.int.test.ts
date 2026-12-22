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
import { describe, expect, inject, it } from "vitest";
import { startTestApi } from "../test/harness.js";
import { createApi } from "./app.module.js";
import { migrateDb, openDb, openRuntimeDb } from "./db.js";
import { loadMigrationEnv } from "./env.js";
import { runMigrations } from "./migrate.js";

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
async function olderInstall(url: URL) {
  const pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(drizzle(pool), {
    migrationsFolder: migrationsUpTo("0009_actions_agent_idx"),
  });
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

  it("goes from the two files to the container's address, and has no way onto the host's", async () => {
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
    // Only the containers' own network knows this name.
    expect(await run({ CONSENT_CONTAINER: "1" })).toMatch(
      /^1 Migration failed: getaddrinfo \S+ consent-layer-postgres/,
    );
    expect(await tables(url)).toEqual([]);
  });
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
      // The same API on a database nobody migrated.
      const empty = runtime(await freshDatabase());
      await expect(createApi({ ...t.env, databaseUrl: empty })).rejects.toThrow(
        /needs a migration/,
      );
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
