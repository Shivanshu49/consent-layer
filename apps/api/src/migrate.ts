import { pathToFileURL } from "node:url";
import { forTerminal } from "@consent-layer/core";
import { DrizzleQueryError } from "drizzle-orm";
import { migrateDb } from "./db.js";
import { type MigrationEnv, loadMigrationEnv } from "./env.js";

/** Runs the migration step once and says what it did. Returns the exit code. */
export async function runMigrations(
  load: () => MigrationEnv,
  print: (line: string) => void,
): Promise<number> {
  try {
    const { databaseUrl, migrationDatabaseUrl, warnings } = load();
    for (const warning of warnings) print(`Warning: ${warning}`);
    const applied = await migrateDb(databaseUrl, migrationDatabaseUrl);
    print(
      applied
        ? `Database migrated: ${applied} applied.`
        : "Database up to date: nothing to migrate.",
    );
    return 0;
  } catch (err) {
    // Drizzle's own message quotes the whole statement; Postgres's reason is its cause.
    const reason = (
      err instanceof DrizzleQueryError ? err.cause : err
    ) as NodeJS.ErrnoException;
    // Node gives a refused connection a code and no message.
    print(
      `Migration failed: ${forTerminal(reason.message || (reason.code ?? "unknown error"), 600)}`,
    );
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await runMigrations(loadMigrationEnv, console.log);
