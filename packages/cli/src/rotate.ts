import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  SASLPREP_ONLY,
  scramVerifier,
  writeSecret,
} from "@consent-layer/api/cli";
import { consentCommand, readSecretFile } from "@consent-layer/core";
import { fsync, PSQL } from "./backup.js";
import { StackError, type Engine } from "./engine.js";
import { keyFiles } from "./settings.js";
import { ask } from "./stack.js";

/** The passwords of the servers that `up` runs. For Postgres: the URL file that has the same one. */
export const PASSWORDS = {
  "postgres.password": "migration-database.url",
  "postgres-app.password": "database.url",
  "redis.password": undefined,
} as const;
export type Password = keyof typeof PASSWORDS;
type PostgresPassword = Exclude<Password, "redis.password">;
export const isPassword = (name: string | undefined): name is Password =>
  name !== undefined && Object.hasOwn(PASSWORDS, name);

/**
 * `<name>.next`, in the key directory: the new password of a rotation that you confirmed. While it is
 * there, Postgres and the files may have the old one or this one, so every `up` finishes the rotation.
 */
const nextFile = (keys: string, name: string) => join(keys, `${name}.next`);
const VALUE = /^[0-9a-f]{64}$/;
export const newPassword = () => randomBytes(32).toString("hex");

const NAMES = Object.keys(PASSWORDS).filter(
  (name): name is PostgresPassword => name !== "redis.password",
);
/** The rotations that did not end, by name. It reads no password. */
export const begun = (keys: string) =>
  NAMES.filter((name) => existsSync(nextFile(keys, name)));
/** The same with their new passwords, read like every other key file. */
export const unfinished = (keys: string) =>
  begun(keys).map((name) => {
    const path = nextFile(keys, name);
    const password = readSecretFile(`${name}.next`, path);
    if (!VALUE.test(password))
      throw new StackError(
        `${name}.next (${path}) has a value that setup --rotate did not write. Find out who changed it. Then remove that file, and set a new password: ${consentCommand(`setup --rotate ${name}`, { packaged: true })}. Nothing was changed.`,
      );
    return { name, password };
  });

/** The names once more. None if a file is damaged: its own message says what to do. */
export const waiting = (keys: string) => {
  try {
    return unfinished(keys).map(({ name }) => name);
  } catch {
    return [];
  }
};

/** From here on the rotation only goes forward. */
export function begin(keys: string, name: PostgresPassword) {
  writeSecret(nextFile(keys, name), newPassword(), true);
  fsync(keys);
}

/**
 * Gives a role a new password, inside the Postgres container: its local socket lets the owner in
 * without one. Postgres gets the SCRAM hash, on stdin, never the password. With `rollback` it only
 * shows whether that would work. A role that is not there yet gets its password from the migration step.
 */
export async function setPassword(
  engine: Engine,
  id: string,
  role: string,
  password: string,
  end: "commit" | "rollback",
) {
  if (SASLPREP_ONLY.test(password))
    throw new StackError(
      "The password in one of the URL files has an invisible character or an unusual space, which Postgres does not keep as written. Put another one there and in its password file.",
    );
  const text = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const sql = [
    "set standard_conforming_strings = on;",
    "begin;",
    `select format('alter role %I password %L', rolname, ${text(scramVerifier(password))}) from pg_roles where rolname = ${text(role)} \\gexec`,
    `${end};`,
    // Its open sessions would go on with the old one.
    ...(end === "commit"
      ? [
          `select count(pg_terminate_backend(pid, 5000)) from pg_stat_activity where usename = ${text(role)} and pid <> pg_backend_pid();`,
        ]
      : []),
    "",
  ].join("\n");
  await ask(
    engine,
    "Cannot change a password in Postgres",
    // Terse: else psql quotes the statement, with the hash.
    [
      ...["exec", "--interactive", id, "sh", "-c"],
      `${PSQL} -v VERBOSITY=terse`,
    ],
    { input: sql },
  );
}

/** Puts a new password in the URL file and the password file, each at once. Then the rotation is over. */
export function replaceFiles(
  env: NodeJS.ProcessEnv,
  home: string,
  keys: string,
  { name, password }: { name: PostgresPassword; password: string },
) {
  const files = keyFiles(env, home);
  const urlFile = files[PASSWORDS[name]]!;
  const url = new URL(readSecretFile(PASSWORDS[name], urlFile));
  url.password = password;
  writeSecret(urlFile, url.toString(), true);
  fsync(dirname(urlFile));
  writeSecret(files[name]!, password, true);
  fsync(dirname(files[name]!));
  rmSync(nextFile(keys, name));
  fsync(keys);
}
