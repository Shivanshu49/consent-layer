import {
  chmodSync,
  existsSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createKeys } from "@consent-layer/api/cli";
import { NAME, verifier } from "../test/fake-engine.js";
import { Install } from "../test/fake-install.js";
import { status } from "./down.js";
import type { Password } from "./rotate.js";
import { up } from "./up.js";

const PG = `${NAME}_pgdata`;
const POSTGRES = [
  ["postgres.password", "migration-database.url", "consent"],
  ["postgres-app.password", "database.url", "consent_app"],
] as const;
const ALL = [...POSTGRES.map(([name]) => name), "redis.password"] as const;
const NEW = "a1".repeat(32);

describe.skipIf(process.platform === "win32")("setup --rotate", () => {
  let its: Install;
  beforeEach(async () => {
    its = new Install(47201);
    expect(await its.run(up), its.out()).toBe(0);
  });
  afterEach(() => its.end());
  const rotate = (name: Password, ...words: string[]) =>
    its.run(up, words, { rotate: name });
  const put = (name: string, value: string, mode = 0o600) => {
    writeFileSync(join(its.keys, name), value);
    chmodSync(join(its.keys, name), mode);
  };
  const next = () =>
    readdirSync(its.keys).filter((name) => /\.next|\.tmp/.test(name));
  /** One password everywhere, and everything runs. */
  const agrees = () => {
    expect(next()).toEqual([]);
    for (const [password, url] of POSTGRES) {
      const file = its.read(url);
      expect(new URL(file).password).toBe(its.read(password));
      expect(its.machine.login(file)).toBeUndefined();
    }
    expect(its.works()).toBe(true);
  };
  /** No password, and not the hash, in what is said or on a command line. */
  const quiet = (...secrets: string[]) => {
    const shown = [its.out(), ...its.machine.text()].join("\n");
    for (const secret of [...secrets, "SCRAM-SHA-256"])
      expect(shown).not.toContain(secret);
    for (const { input } of its.machine.calls)
      for (const secret of secrets) expect(input).not.toContain(secret);
  };

  it("changes nothing without a terminal, or without the word", async () => {
    const files = its.files(...ALL);
    const roles = [...its.machine.volumes.get(PG)!.roles];
    for (const name of ALL)
      for (const words of [[], ["yes"], ["Rotate"], ["rotate it"]]) {
        expect(await rotate(name, ...words)).toBe(1);
        expect(its.files(...ALL)).toEqual(files);
        expect(next()).toEqual([]);
        expect([...its.machine.volumes.get(PG)!.roles]).toEqual(roles);
        // Not even for a moment.
        expect(its.machine.text().join("\n")).not.toMatch(/^(?:stop|rm) .*-(?:api|web|1)$/m); // prettier-ignore
        expect(its.out()).toMatch(
          words.length ? /You did not confirm it/ : /run it in a terminal/,
        );
      }
    agrees();
  });

  it("gives a role a new password, in Postgres and in both files", async () => {
    for (const [name, url, role] of POSTGRES) {
      const [old, oldUrl] = its.files(name, url);
      expect(await rotate(name, "rotate"), its.out()).toBe(0);
      expect(its.out()).toContain(`the role ${role} of the database consent`);
      const [now] = its.files(name);
      expect(now).toMatch(/^[0-9a-f]{64}$/);
      expect(now).not.toBe(old);
      agrees();
      expect(its.machine.login(oldUrl!)).toContain("authentication failed");
      quiet(old!, now!);

      const calls = its.machine.calls.map(({ args, input }) => `${args.join(" ")}\n${input}`); // prettier-ignore
      const at = (what: RegExp) => calls.findIndex((call) => what.test(call));
      // First it sees whether Postgres lets it do this.
      expect(at(/rollback;/)).toBeGreaterThan(-1);
      expect(at(/rollback;/)).toBeLessThan(at(/^stop .*-api/));
      expect(at(/^stop .*-api/)).toBeLessThan(at(/commit;/));
      expect(calls[at(/commit;/)]).toContain("pg_terminate_backend");
      expect(at(/commit;/)).toBeLessThan(at(/^run .*-api /));
    }
  });

  it("makes Postgres again for its new file, on the same volume", async () => {
    const { created } = its.machine.volumes.get(PG)!;
    expect(await rotate("postgres.password", "rotate")).toBe(0);
    expect(its.machine.volumes.get(PG)!.created).toBe(created);
    const postgres = its.machine.find(`${NAME}-postgres-1`)!;
    expect(postgres.files["postgres.password"]).toBe(its.read("postgres.password")); // prettier-ignore
    // The next `up` has nothing to do.
    expect(await its.run(up)).toBe(0);
    expect(its.machine.text()).toEqual([]);
  });

  it("gives Redis a new password, and leaves Postgres alone", async () => {
    const old = its.read("redis.password");
    const postgres = its.machine.find(`${NAME}-postgres-1`);
    expect(await rotate("redis.password", "rotate"), its.out()).toBe(0);
    expect(its.read("redis.password")).toMatch(/^[0-9a-f]{64}$/);
    expect(its.read("redis.password")).not.toBe(old);
    agrees();
    quiet(old, its.read("redis.password"));
    expect(its.machine.find(`${NAME}-postgres-1`)).toBe(postgres);
  });

  it("starts Postgres first if everything is stopped", async () => {
    its.machine.containers = [];
    expect(await rotate("postgres-app.password", "rotate"), its.out()).toBe(0);
    agrees();
  });

  it("stops before the question if Postgres does not let it do this", async () => {
    const files = its.files(...ALL);
    its.machine.before = (_, input) =>
      input.includes("rollback;")
        ? { status: 2, stdout: "", stderr: "psql: error: no pg_hba.conf entry for host" } // prettier-ignore
        : undefined;
    for (const [name] of POSTGRES) {
      expect(await rotate(name, "rotate")).toBe(1);
      expect(its.out()).toContain("no pg_hba.conf entry");
      expect(its.asked).toEqual([]);
      expect(its.files(...ALL)).toEqual(files);
      expect(next()).toEqual([]);
    }
    its.machine.before = () => undefined;
    agrees();
  });

  it("goes on with a rotation that was cut off, by up and by itself", async () => {
    for (const [name, url, role] of POSTGRES)
      for (const by of ["up", "rotate"])
        // Where it was cut off: what is new already.
        for (const done of [[], ["role"], ["role", url], ["role", url, name]]) {
          const value = Buffer.from(`${name}${by}${done.length}`).toString("hex").padEnd(64, "0").slice(0, 64); // prettier-ignore
          put(`${name}.next`, value);
          if (done.includes("role"))
            its.machine.volumes.get(PG)!.roles.set(role, verifier(value));
          if (done.includes(url)) {
            const now = new URL(its.read(url));
            now.password = value;
            put(url, now.toString());
          }
          if (done.includes(name)) put(name, value);
          expect(await status([], its.terminal(), its.program())).toBeTypeOf("number"); // prettier-ignore
          expect(its.out()).toContain(`rotation of ${name} did not finish`);
          const code = by === "up" ? await its.run(up) : await rotate(name);
          expect(code, its.out()).toBe(0);
          expect(its.asked).toEqual([]);
          expect(its.out()).toContain(`Finishing the rotation of ${name}`);
          expect(its.read(name)).toBe(value);
          agrees();
        }
  });

  it("refuses a .next file that it did not write", async () => {
    const files = its.files(...ALL);
    for (const [value, mode, says] of [
      ["my own password", 0o600, "did not write"],
      ["", 0o600, "is empty"],
      [NEW, 0o644, "readable by other users"],
    ] as const) {
      put("postgres.password.next", value, mode);
      expect(await its.run(up)).toBe(1);
      expect(its.out()).toContain(says);
      // "Do not change that password" would be the opposite of what it says first.
      expect(its.out()).not.toContain("has begun");
      if (value) expect(its.out()).not.toContain(value);
      expect(its.machine.text()).toEqual([]);
      expect(its.files(...ALL)).toEqual(files);
    }
  });

  it("only replaces the files while there is no database", async () => {
    its.machine.containers = [];
    its.machine.volumes.clear();
    await its.end();
    its = new Install(47201);
    // The keys are there, and `up` has not run.
    its.machine.before = (call) =>
      call.startsWith("network create")
        ? { status: 1, stdout: "", stderr: "no" }
        : undefined;
    expect(await its.run(up)).toBe(1);
    for (const name of ALL) {
      const old = its.read(name);
      expect(await rotate(name, "no")).toBe(1);
      expect(its.read(name)).toBe(old);
      expect(await rotate(name, "rotate"), its.out()).toBe(0);
      expect(its.read(name)).not.toBe(old);
      expect(its.machine.text()).toEqual([]);
      expect(next()).toEqual([]);
    }
    for (const [name, url] of POSTGRES)
      expect(new URL(its.read(url)).password).toBe(its.read(name));
    its.machine.before = () => undefined;
    expect(await its.run(up), its.out()).toBe(0);
    agrees();
  });

  it("repairs passwords that the files and Postgres do not agree on", async () => {
    // As a v0.1.0 --rotate without ALTER ROLE leaves them: both, one after the other.
    for (const [name, url] of POSTGRES) {
      const now = new URL(its.read(url));
      now.password = verifier(name).slice(-20, -1).replace(/\W/g, "x");
      put(url, now.toString());
      put(name, now.password);
    }
    expect(await its.run(up)).toBe(1);
    expect(its.out()).toContain("Postgres does not accept the password that your files have for consent. That password was not changed."); // prettier-ignore
    expect(its.out()).toContain("setup --rotate postgres.password");
    expect(its.out()).toContain("If this database is not from this installation, stop here."); // prettier-ignore

    // The first one ends, and says that the second one is wrong too.
    expect(await rotate("postgres.password", "rotate")).toBe(1);
    expect(next()).toEqual([]);
    expect(its.out()).toContain("your files have for consent_app");
    expect(its.out()).toContain("setup --rotate postgres-app.password");
    expect(await rotate("postgres-app.password", "rotate"), its.out()).toBe(0);
    agrees();
  });

  it("repairs files that do not agree with each other, in any order", async () => {
    for (const first of [0, 1]) {
      for (const [name] of POSTGRES) put(name, `other-${name}-${first}`);
      expect(await its.run(up)).toBe(1);
      expect(its.out()).toMatch(/is not the one in .* or set a new one: .*setup --rotate /); // prettier-ignore
      expect(await rotate(POSTGRES[first]![0], "rotate")).toBe(1);
      expect(its.out()).toContain(`setup --rotate ${POSTGRES[1 - first]![0]}`);
      const second = await rotate(POSTGRES[1 - first]![0], "rotate");
      expect(second, its.out()).toBe(0);
      agrees();
    }
  });

  it("replaces a password that two files share, or that Redis cannot take", async () => {
    // Setup and `up` say: replace one.
    const same = its.read("postgres.password");
    for (const [, url] of POSTGRES) {
      const now = new URL(its.read(url));
      now.password = same;
      put(url, now.toString());
    }
    put("postgres-app.password", same);
    expect(await its.run(up)).toBe(1);
    expect(its.out()).toContain("hold the same value");
    expect(await rotate("postgres-app.password", "rotate"), its.out()).toBe(0);
    agrees();

    put("redis.password", "has a space");
    expect(await its.run(up)).toBe(1);
    expect(await rotate("redis.password", "rotate"), its.out()).toBe(0);
    agrees();
  });

  it("never starts an API on the old password after Postgres may have the new one", async () => {
    its.machine.before = (_, input) =>
      input.includes("commit;")
        ? { status: 3, stdout: "", stderr: "ERROR:  cannot execute ALTER ROLE in a read-only transaction" } // prettier-ignore
        : undefined;
    expect(await rotate("postgres-app.password", "rotate")).toBe(1);
    expect(its.out()).toContain("read-only transaction");
    expect(its.out()).toContain("The rotation of postgres-app.password has begun: Postgres can have the new password already."); // prettier-ignore
    expect(its.out()).toContain("The API does not run");
    expect(its.out()).not.toContain("SCRAM");
    expect(its.machine.text().join("\n")).not.toMatch(/^start /m);
    expect(next()).toEqual(["postgres-app.password.next"]);
    its.machine.before = () => undefined;
    expect(await its.run(up), its.out()).toBe(0);
    agrees();
  });

  it("asks about an engine that refuses you, as up --engine does", async () => {
    its.other = { state: "refused", why: "Podman does not answer." };
    expect(await rotate("redis.password", "rotate")).toBe(1);
    const words = ["no data in Podman", "rotate"];
    expect(await rotate("redis.password", ...words), its.out()).toBe(0);
  });

  it("says how to go on if the password files are lost", async () => {
    const files = POSTGRES.flatMap(([name, url]) => [name, url]);
    for (const lost of [POSTGRES.map(([name]) => name), files]) {
      for (const name of lost) rmSync(join(its.keys, name));
      expect(await its.run(up)).toBe(1);
      expect(its.out()).toMatch(/missing in .*make them again: \S+ setup\./);
      const { home, env } = its;
      expect(await createKeys({ home, env, cwd: undefined, print: () => {} })).toBe(0); // prettier-ignore
      for (const [name] of POSTGRES) {
        if (lost.length === 2) break;
        expect(await its.run(up)).toBe(1);
        expect(its.out()).toContain(`setup --rotate ${name}`);
        await rotate(name, "rotate");
      }
      expect(await its.run(up), its.out()).toBe(0);
      agrees();
    }
  });

  it("changes v0.1.0's data only after the checked backup", async () => {
    // A v0.1.0 whose files got a new password that its Postgres did not get.
    its.machine.containers = [];
    const volume = its.machine.volumes.get(PG)!;
    volume.labels = { "com.docker.compose.project": NAME };
    volume.files = new Set(["PG_VERSION", "migrated"]);
    volume.ours = false;
    const redis = its.machine.volumes.get(`${NAME}_redisdata`)!;
    redis.labels = volume.labels;
    volume.roles.set("consent", verifier("the one of before"));
    const takeOver = `take over ${PG} ${NAME}_redisdata`;

    expect(await its.run(up, [takeOver])).toBe(1);
    expect(its.out()).toContain("setup --rotate postgres.password");
    expect(its.out()).toContain("v0.1.0 can use it again");
    const roles = [...volume.roles];

    // The backup fails: only its copy got anything.
    its.machine.before = (call) =>
      call.includes("pg_restore")
        ? { status: 1, stdout: "", stderr: "a bad backup" }
        : undefined;
    const files = its.files("postgres.password", "migration-database.url");
    expect(await rotate("postgres.password", takeOver, "rotate")).toBe(1);
    expect(its.out()).toContain("a bad backup");
    expect([...volume.roles]).toEqual(roles);
    expect(its.files("postgres.password", "migration-database.url")).toEqual(files); // prettier-ignore
    // It has begun, but only the copy has the new one: v0.1.0 can go on.
    expect(next()).toEqual(["postgres.password.next"]);
    expect(its.out()).toContain("v0.1.0 can use it again");
    expect(its.out()).toContain("does not have the new password yet");
    expect(its.out()).not.toMatch(/Do not .*start v0\.1\.0/);

    // Cut off after Postgres has it: from now on the files of v0.1.0 are wrong.
    its.machine.before = (call, input) => {
      if (!/^exec .*-postgres-1 /.test(call) || !input.includes("commit;"))
        return undefined;
      its.machine.before = () => undefined;
      void its.machine.run(call.split(" "), { input });
      return { status: null, stdout: "", stderr: "" };
    };
    expect(await rotate("postgres.password", takeOver, "rotate")).toBe(1);
    const calls = its.machine.calls.map(({ args, input }) => `${args.join(" ")}\n${input}`); // prettier-ignore
    expect(next()).toEqual(["postgres.password.next"]);
    expect(its.out()).not.toContain("v0.1.0 can use it again");
    its.machine.before = (call) =>
      call.includes("pg_restore")
        ? { status: 1, stdout: "", stderr: "a bad backup" }
        : undefined;
    expect(await its.run(up, [takeOver])).toBe(1);
    expect(its.out()).toContain("a bad backup");
    expect(its.out()).not.toContain("v0.1.0 can use it again");
    expect(its.out()).toContain("Do not change that password or start v0.1.0");
    // Nor after v0.1.0 ran again: then it looks as if only v0.1.0 had used the data.
    volume.ours = false;
    expect(await its.run(up, [takeOver])).toBe(1);
    expect(its.out()).not.toContain("v0.1.0 can use it again");
    expect(its.out()).toContain("Do not change that password or start v0.1.0");

    its.machine.before = () => undefined;
    // Backups have the second in their name, and this engine is faster than that.
    rmSync(join(its.keys, "backups"), { recursive: true });
    expect(await its.run(up, [takeOver]), its.out()).toBe(0);
    const real = calls.findIndex((call) => /^exec .*-postgres-1 [^]*commit;/.test(call)); // prettier-ignore
    const checked = calls.findIndex((call) => call.includes("pg_restore"));
    expect(checked).toBeGreaterThan(-1);
    expect(real).toBeGreaterThan(checked);
    agrees();
  });

  it("repairs both passwords of v0.1.0, one after the other", async () => {
    its.machine.containers = [];
    const volume = its.machine.volumes.get(PG)!;
    volume.labels = { "com.docker.compose.project": NAME };
    its.machine.volumes.get(`${NAME}_redisdata`)!.labels = volume.labels;
    volume.files = new Set(["PG_VERSION", "migrated"]);
    volume.ours = false;
    for (const role of volume.roles.keys())
      volume.roles.set(role, verifier("the one of before"));
    const roles = [...volume.roles];
    const takeOver = `take over ${PG} ${NAME}_redisdata`;
    expect(await rotate("postgres.password", takeOver, "rotate")).toBe(1);
    expect(its.out()).toContain("setup --rotate postgres-app.password");
    expect([...volume.roles]).toEqual(roles);
    expect(await rotate("postgres-app.password", takeOver, "rotate"), its.out()).toBe(0); // prettier-ignore
    agrees();
  });

  it("does not touch a rotation when it only looks", async () => {
    put("postgres.password.next", NEW);
    await status([], its.terminal(), its.program());
    expect(existsSync(join(its.keys, "postgres.password.next"))).toBe(true);
    rmSync(join(its.keys, "postgres.password.next"));
  });
});
