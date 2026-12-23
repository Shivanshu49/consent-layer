import { pathToFileURL } from "node:url";
import { forTerminal } from "@consent-layer/core";
import { DrizzleQueryError } from "drizzle-orm";
import { checkDb, migrateDb } from "./db.js";
import { type MigrationEnv, loadMigrationEnv } from "./env.js";

/**
 * Runs the migration step once and says what it did. With `--check` it changes nothing, and its last
 * line is for `up` (packages/cli): {"pending":15,"empty":false,"checkpoints":true}. Returns the exit code.
 */
export async function runMigrations(
  load: () => MigrationEnv,
  print: (line: string) => void,
  args: string[] = [],
): Promise<number> {
  const check = args.length === 1 && args[0] === "--check";
  if (args.length && !check) {
    print("Usage: consent-migrate.mjs [--check]. Nothing was changed.");
    return 2;
  }
  try {
    const { databaseUrl, migrationDatabaseUrl, warnings } = load();
    for (const warning of warnings) print(`Warning: ${warning}`);
    if (check) {
      print(JSON.stringify(await checkDb(databaseUrl, migrationDatabaseUrl)));
      return 0;
    }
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
      `${check ? "Check" : "Migration"} failed: ${forTerminal(reason.message || (reason.code ?? "unknown error"), 600)}`,
    );
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await runMigrations(
    loadMigrationEnv,
    console.log,
    process.argv.slice(2),
  );
