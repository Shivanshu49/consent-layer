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
import { openDb } from "./db.js";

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

describe("upgrading from passkey activation (0007)", () => {
  it("ends every session opened before it, and unlinks enrolments that claim a taken credential id", async () => {
    const database = `t_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: inject("ownerUrl") });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();
    const url = new URL(inject("ownerUrl"));
    url.pathname = `/${database}`;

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
    const database = `t_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: inject("ownerUrl") });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();
    const url = new URL(inject("ownerUrl"));
    url.pathname = `/${database}`;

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
