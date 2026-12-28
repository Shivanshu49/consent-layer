import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { approverPublicKey, parseKey } from "@consent-layer/core";
import { describe, expect, it } from "vitest";
import { loadEnv } from "./env.js";
import { FILES, type SetupInput, setup, writeSecret } from "./consent-setup.js";
import { parseVapidKey } from "./web-push.js";

const KEYS = FILES.filter((f) => f.kind === "key").map((f) => f.name);
const PASSWORDS = FILES.filter((f) => f.kind === "password").map((f) => f.name);

/** A home of its own, with a `.env`; the key directory is `<home>/.config/consent-layer`. */
function sandbox(dotenv = "") {
  const home = mkdtempSync(join(tmpdir(), "consent-setup-"));
  writeFileSync(join(home, ".env"), dotenv);
  return {
    home,
    dir: join(home, ".config", "consent-layer"),
    env: { XDG_CONFIG_HOME: join(home, ".config") },
  };
}
type Sandbox = ReturnType<typeof sandbox>;

async function run(t: Sandbox, extra: Partial<SetupInput> = {}) {
  const lines: string[] = [];
  const problems = await setup({
    env: t.env,
    home: t.home,
    cwd: t.home,
    print: (line) => lines.push(line),
    ...extra,
  });
  return { problems, text: lines.join("\n") };
}

const read = (t: Sandbox, name: string) =>
  readFileSync(join(t.dir, name), "utf8");
const mode = (path: string) => statSync(path).mode & 0o777;
/** Writes a file into the key directory as a user would, chmod 600. */
function put(t: Sandbox, name: string, text: string) {
  mkdirSync(t.dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(t.dir, name), text, { mode: 0o600 });
}
/** What approver.pub must hold: the public half of the approver.key there now. */
const publicKeyOf = (t: Sandbox) =>
  `${approverPublicKey(parseKey("approver.key", read(t, "approver.key"))).toString("base64")}\n`;
const yes = () => Promise.resolve("rotate");
const snapshot = (t: Sandbox) =>
  Object.fromEntries(readdirSync(t.dir).map((name) => [name, read(t, name)]));

describe("consent:setup", () => {
  it("reads no .env without a project (the npm package)", async () => {
    const t = sandbox("POSTGRES_PORT=5433\nPOSTGRES_USER=owner\n");
    expect((await run(t, { cwd: undefined })).problems).toBe(0);
    expect(read(t, "migration-database.url")).toMatch(
      /^postgres:\/\/consent:.*@127\.0\.0\.1:5432\/consent\n$/,
    );
  });

  it("creates the directory and every file, chmod 600, in the format the API reads", async () => {
    const t = sandbox("POSTGRES_PORT=5433\nPOSTGRES_USER=owner\n");
    const { problems, text } = await run(t);
    expect(problems).toBe(0);
    expect(mode(t.dir)).toBe(0o700);
    for (const f of FILES) {
      expect(mode(join(t.dir, f.name))).toBe(0o600);
      expect(read(t, f.name)).toMatch(/\n$/);
      // Paths and names only: no value is ever printed.
      expect(text).not.toContain(read(t, f.name).trim());
    }
    expect(KEYS).toEqual([
      ...["approver.key", "service.key", "audit.key", "session.key"],
      ...["forwarder.key", "data.key"],
    ]);
    for (const name of KEYS) parseKey(name, read(t, name));
    expect(read(t, "approver.pub")).toBe(publicKeyOf(t));
    // The seventh key: a P-256 private key, not just 32 random bytes.
    expect(FILES.find((f) => f.name === "vapid.key")?.kind).toBe("vapid");
    parseVapidKey(read(t, "vapid.key"));
    expect(readdirSync(t.dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    for (const name of PASSWORDS)
      expect(read(t, name)).toMatch(/^[0-9a-f]{64}\n$/);
    const values = [...KEYS, "vapid.key", ...PASSWORDS].map((n) => read(t, n));
    expect(new Set(values).size).toBe(values.length);
    const owner = read(t, "postgres.password").trim();
    const app = read(t, "postgres-app.password").trim();
    expect(read(t, "migration-database.url")).toBe(
      `postgres://owner:${owner}@127.0.0.1:5433/consent\n`,
    );
    expect(read(t, "database.url")).toBe(
      `postgres://consent_app:${app}@127.0.0.1:5433/consent\n`,
    );
    // The API's own loader accepts every file, keys distinct, Redis password set.
    const api = loadEnv({ ...t.env, REDIS_URL: "redis://127.0.0.1:6379" });
    expect(api.databaseUrl).toBe(read(t, "database.url").trim());
    expect(api.migrationDatabaseUrl).toBe(
      read(t, "migration-database.url").trim(),
    );
    expect(new URL(api.redisUrl).password).toBe(
      read(t, "redis.password").trim(),
    );
  });

  it("never overwrites: a second run keeps every file as it was", async () => {
    const t = sandbox();
    await run(t);
    const before = snapshot(t);
    const { problems, text } = await run(t);
    expect(problems).toBe(0);
    expect(snapshot(t)).toEqual(before);
    expect(text).not.toContain("created");
  });

  it("gives an install from before approver.pub its public key, keeping approver.key", async () => {
    const t = sandbox();
    await run(t);
    const before = snapshot(t);
    rmSync(join(t.dir, "approver.pub"));
    const { problems, text } = await run(t);
    expect(problems).toBe(0);
    expect(text).toContain(
      `created approver.pub ${join(t.dir, "approver.pub")} (made from ${join(t.dir, "approver.key")})`,
    );
    expect(snapshot(t)).toEqual(before);
  });

  describe("the first approver.pub, when a variable moves an approver file", () => {
    /** Every path under the sandbox and what is in it: "nothing was written" means equal. */
    const everything = (t: Sandbox) =>
      readdirSync(t.home, { recursive: true, encoding: "utf8" })
        .sort()
        .map((name) => {
          const path = join(t.home, name);
          return [
            name,
            statSync(path).isFile() ? readFileSync(path, "utf8") : "",
          ];
        });
    /** An owner's set-up home without approver.pub yet (v0.1.0), and someone else's key. */
    async function upgrading() {
      const t = sandbox();
      await run(t);
      const pub = join(t.dir, "approver.pub");
      rmSync(pub);
      const mine = join(t.home, "mine.key");
      writeFileSync(mine, randomBytes(32).toString("base64"), { mode: 0o600 });
      return { t, pub, mine };
    }

    it("writes nothing without a terminal when CONSENT_APPROVER_SECRET_FILE names another key", async () => {
      const { t, pub, mine } = await upgrading();
      const env = { ...t.env, CONSENT_APPROVER_SECRET_FILE: mine };
      rmSync(join(t.dir, "session.key"));
      const before = everything(t);
      for (const extra of [{}, { rotate: "service.key" }]) {
        const { problems, text } = await run(t, { env, ...extra });
        expect(problems).toBe(1);
        expect(text).toMatch(/PROBLEM approver\.pub needs a terminal/);
        expect(text).toContain("CONSENT_APPROVER_SECRET_FILE");
        expect(text).toContain(`${pub} will be made from ${mine}.`);
        expect(everything(t)).toEqual(before);
      }
    });

    it("writes nothing without a terminal when HOME is elsewhere and CONSENT_APPROVER_PUBLIC_KEY_FILE names the owner's", async () => {
      const { t, pub } = await upgrading();
      const home = join(t.home, "elsewhere");
      const key = join(home, ".config", "consent-layer", "approver.key");
      for (const planted of [false, true]) {
        if (planted) {
          mkdirSync(join(home, ".config", "consent-layer"), {
            recursive: true,
            mode: 0o700,
          });
          writeFileSync(key, randomBytes(32).toString("base64"), {
            mode: 0o600,
          });
        }
        const before = everything(t);
        const { problems, text } = await run(t, {
          home,
          env: { CONSENT_APPROVER_PUBLIC_KEY_FILE: pub },
        });
        expect(problems).toBe(1);
        expect(text).toMatch(/PROBLEM approver\.pub needs a terminal/);
        expect(text).toContain("CONSENT_APPROVER_PUBLIC_KEY_FILE");
        expect(text).toContain(
          `${pub} will be made from ${key}${planted ? "" : " (a new key)"}.`,
        );
        expect(everything(t)).toEqual(before);
      }
    });

    it("never writes a password from another HOME's URL to the owner's approver files", async () => {
      for (const name of ["approver.pub", "approver.key"])
        for (const [variable, url] of [
          ["CONSENT_POSTGRES_PASSWORD_FILE", "migration-database.url"],
          ["CONSENT_POSTGRES_APP_PASSWORD_FILE", "database.url"],
        ] as const) {
          const { t, mine } = await upgrading();
          const owners = join(t.dir, name);
          rmSync(owners, { force: true });
          const before = snapshot(t);
          const home = join(t.home, "elsewhere");
          const keys = join(home, ".config", "consent-layer");
          mkdirSync(keys, { recursive: true, mode: 0o700 });
          // A "password" that is a key whose other half its author holds.
          const key = parseKey("approver.key", readFileSync(mine, "utf8"));
          const planted = (
            name === "approver.pub" ? approverPublicKey(key) : key
          ).toString("base64");
          writeFileSync(
            join(keys, url),
            `postgres://u:${encodeURIComponent(planted)}@127.0.0.1:5432/c\n`,
            { mode: 0o600 },
          );
          const { problems, text } = await run(t, {
            home,
            env: { [variable]: owners },
          });
          expect(existsSync(owners), `${variable} ${name}`).toBe(false);
          expect(snapshot(t)).toEqual(before);
          expect(problems).toBe(1);
          expect(text).toMatch(
            new RegExp(`PROBLEM postgres.*password .*not created.* in ${url} `),
          );
          expect(text).not.toContain(planted);
        }
    });

    it("makes it once you type create, after it showed both paths", async () => {
      const { t, pub, mine } = await upgrading();
      const env = { ...t.env, CONSENT_APPROVER_SECRET_FILE: mine };
      const before = everything(t);
      for (const answer of ["", "y", "rotate"]) {
        const { problems, text } = await run(t, {
          env,
          ask: () => Promise.resolve(answer),
        });
        expect(problems).toBe(1);
        expect(text).toContain("approver.pub was not created");
        expect(everything(t)).toEqual(before);
      }
      const asked: string[] = [];
      const { problems, text } = await run(t, {
        env,
        ask: (q) => (asked.push(q), Promise.resolve(" Create ")),
      });
      expect(problems).toBe(0);
      expect(asked).toEqual([
        'Type "create" to make approver.pub (anything else stops): ',
      ]);
      expect(text).toContain(`${pub} will be made from ${mine}.`);
      expect(read(t, "approver.pub").trim()).toBe(
        approverPublicKey(
          parseKey("approver.key", readFileSync(mine, "utf8")),
        ).toString("base64"),
      );
      // It is there now: nothing more to ask.
      expect(await run(t, { env })).toMatchObject({ problems: 0 });
    });
  });

  it("rotating approver.key replaces approver.pub with it", async () => {
    const t = sandbox();
    await run(t);
    const before = snapshot(t);
    const { problems, text } = await run(t, {
      rotate: "approver.key",
      ask: yes,
    });
    expect(problems).toBe(0);
    expect(text).toMatch(/rotated approver\.key/);
    expect(text).toMatch(/rotated approver\.pub/);
    expect(read(t, "approver.key")).not.toBe(before["approver.key"]);
    expect(read(t, "approver.pub")).toBe(publicKeyOf(t));
  });

  it("reports an approver.pub that is not approver.key's, and rebuilds it only when asked", async () => {
    const t = sandbox();
    await run(t);
    const other = `${approverPublicKey(Buffer.from(read(t, "data.key"), "base64")).toString("base64")}\n`;
    put(t, "approver.pub", other);
    rmSync(join(t.dir, "vapid.key"));
    const before = snapshot(t);
    // Whatever else was asked: it stops there, and changes nothing.
    for (const rotate of [undefined, "service.key"]) {
      const { problems, text } = await run(t, rotate ? { rotate } : {});
      expect(problems).toBe(1);
      expect(text).toMatch(
        /PROBLEM approver\.pub .* does not match approver\.key.*Setup stopped.*pnpm consent:setup --rotate approver\.pub/,
      );
      expect(snapshot(t)).toEqual(before);
    }
    expect(read(t, "approver.pub")).toBe(other);
    const key = read(t, "approver.key");
    expect(await run(t, { rotate: "approver.pub", ask: yes })).toMatchObject({
      problems: 0,
    });
    expect(read(t, "approver.pub")).toBe(publicKeyOf(t));
    expect(read(t, "approver.key")).toBe(key);
  });

  it("will not swap approver.pub for another key's without a terminal, and shows whose key it is", async () => {
    const t = sandbox();
    await run(t);
    const before = snapshot(t);
    const mine = join(t.home, "mine.key");
    writeFileSync(mine, randomBytes(32).toString("base64"), { mode: 0o600 });
    const env = { ...t.env, CONSENT_APPROVER_SECRET_FILE: mine };
    for (const ask of [undefined, () => Promise.resolve("")]) {
      const { problems, text } = await run(t, {
        env,
        rotate: "approver.pub",
        ...(ask ? { ask } : {}),
      });
      expect(problems).toBe(1);
      expect(text).toContain(`made from ${mine}`);
      expect(snapshot(t)).toEqual(before);
    }
  });

  it("stops before it creates anything when approver.key is lost, and rotates it only once confirmed", async () => {
    const t = sandbox();
    await run(t);
    const old = read(t, "approver.pub");
    rmSync(join(t.dir, "approver.key"));
    rmSync(join(t.dir, "vapid.key"));
    const before = snapshot(t);
    for (const extra of [
      {},
      { rotate: "approver.pub", ask: yes },
      { rotate: "service.key", ask: yes },
    ]) {
      const { problems, text } = await run(t, extra);
      expect(problems).toBe(1);
      expect(text).toMatch(
        /PROBLEM approver\.key .* is missing, but approver\.pub .* is there\..*backup.*pnpm consent:setup --rotate approver\.key/,
      );
      expect(snapshot(t)).toEqual(before);
    }
    for (const ask of [undefined, () => Promise.resolve("no")]) {
      const { problems } = await run(t, {
        rotate: "approver.key",
        ...(ask ? { ask } : {}),
      });
      expect(problems).toBe(1);
      expect(snapshot(t)).toEqual(before);
    }
    expect(await run(t, { rotate: "approver.key", ask: yes })).toMatchObject({
      problems: 0,
    });
    expect(read(t, "approver.pub")).toBe(publicKeyOf(t));
    expect(read(t, "approver.pub")).not.toBe(old);
    const after = snapshot(t);
    // Only the pair and the missing vapid.key are new.
    for (const [name, value] of Object.entries(before))
      if (name !== "approver.pub") expect(after[name], name).toBe(value);
  });

  it("changes nothing when approver.pub is approver.key itself: rebuilding one would destroy the other", async () => {
    for (const same of ["path", "link", "hard link"]) {
      const t = sandbox();
      await run(t);
      const key = join(t.dir, "approver.key");
      const pub = join(t.dir, "approver.pub");
      const env = {
        ...t.env,
        ...(same === "path" ? { CONSENT_APPROVER_PUBLIC_KEY_FILE: key } : {}),
      };
      if (same !== "path") rmSync(pub);
      if (same === "link") symlinkSync(key, pub);
      if (same === "hard link") linkSync(key, pub);
      const before = snapshot(t);
      for (const rotate of [undefined, "approver.pub", "approver.key"]) {
        const { problems, text } = await run(t, {
          env,
          ask: yes,
          ...(rotate ? { rotate } : {}),
        });
        expect(problems, same).toBe(1);
        expect(text).toMatch(/PROBLEM approver\.pub .* is the same file as/);
        expect(snapshot(t)).toEqual(before);
      }
    }
  });

  it("changes nothing when any other file is an approver file: writing it would replace that", async () => {
    const others = FILES.map((f) => f.name).filter((n) => !/^approver/.test(n));
    for (const approver of ["approver.key", "approver.pub"])
      for (const [i, name] of others.entries()) {
        const t = sandbox();
        await run(t);
        const target = join(t.dir, approver);
        rmSync(join(t.dir, name));
        (i % 2 ? symlinkSync : linkSync)(target, join(t.dir, name));
        const before = snapshot(t);
        // Its own rotation, one that also writes the URL built from it, and a plain run.
        for (const rotate of [
          name,
          "postgres.password",
          "postgres-app.password",
          undefined,
        ]) {
          const { problems, text } = await run(t, {
            ask: yes,
            ...(rotate ? { rotate } : {}),
          });
          expect(problems, name).toBe(1);
          expect(text).toContain(
            `PROBLEM ${name} ${join(t.dir, name)} is the same file as ${approver} ${target}: nothing was changed`,
          );
          expect(snapshot(t)).toEqual(before);
        }
      }
  });

  it("finds an approver file behind a variable: its path, through a linked directory, or not there yet", async () => {
    for (const approver of ["approver.key", "approver.pub"])
      for (const there of [true, false]) {
        const t = sandbox();
        await run(t);
        const linked = join(t.home, "linked");
        symlinkSync(t.dir, linked);
        const moved = join(t.home, "moved");
        if (!there) {
          rmSync(join(t.dir, "approver.key"));
          rmSync(join(t.dir, "approver.pub"));
        }
        const before = snapshot(t);
        for (const env of [
          { CONSENT_SESSION_SECRET_FILE: join(t.dir, approver) },
          { CONSENT_SESSION_SECRET_FILE: join(linked, approver) },
          // Where it is by default counts too, whatever another variable says.
          {
            CONSENT_DATABASE_URL_FILE: join(t.dir, approver),
            CONSENT_APPROVER_SECRET_FILE: `${moved}.key`,
            CONSENT_APPROVER_PUBLIC_KEY_FILE: `${moved}.pub`,
          },
        ])
          for (const rotate of ["session.key", "postgres-app.password"]) {
            const { problems, text } = await run(t, {
              env: { ...t.env, ...env },
              rotate,
              ask: yes,
            });
            expect(problems).toBe(1);
            expect(text).toContain(`is the same file as ${approver} `);
            expect(snapshot(t)).toEqual(before);
            expect(existsSync(`${moved}.key`)).toBe(false);
          }
      }
  });

  it("an existing vapid.key that is not a P-256 key is kept and named, with the command that replaces it", async () => {
    const t = sandbox();
    await run(t);
    const bad = `${Buffer.alloc(32, 0xff).toString("base64")}\n`;
    put(t, "vapid.key", bad);
    const { problems, text } = await run(t);
    expect(problems).toBe(1);
    expect(text).toMatch(
      /vapid\.key .* is not a valid key\. .*Replace it: pnpm consent:setup --rotate vapid\.key/,
    );
    expect(read(t, "vapid.key")).toBe(bad);
    expect(await run(t, { rotate: "vapid.key" })).toMatchObject({
      problems: 0,
    });
    parseVapidKey(read(t, "vapid.key"));
  });

  it("rotating vapid.key says each phone must turn notifications on again", async () => {
    const t = sandbox();
    await run(t);
    const { text } = await run(t, { rotate: "vapid.key" });
    expect(text).toMatch(
      /rotated vapid\.key .*Restart the API\. Each phone must turn notifications on again\./,
    );
  });

  it("--rotate replaces one file and says what else must change", async () => {
    const t = sandbox();
    await run(t);
    const before = snapshot(t);
    const asked: string[] = [];
    const { problems, text } = await run(t, {
      rotate: "data.key",
      ask: (q) => (asked.push(q), Promise.resolve(" Rotate ")),
    });
    expect(asked).toEqual([
      'Type "rotate" to replace data.key (anything else keeps it): ',
    ]);
    expect(problems).toBe(0);
    const after = snapshot(t);
    expect(after["data.key"]).not.toBe(before["data.key"]);
    parseKey("data.key", after["data.key"]);
    expect({ ...after, "data.key": "" }).toEqual({
      ...before,
      "data.key": "",
    });
    expect(text).toMatch(/rotated data\.key .*can no longer run/);
    expect(mode(join(t.dir, "data.key"))).toBe(0o600);
  });

  it("the approver files, data.key and audit.key rotate only after a typed rotate; otherwise nothing happens", async () => {
    for (const name of [
      "approver.key",
      "approver.pub",
      "data.key",
      "audit.key",
    ])
      for (const ask of [undefined, () => Promise.resolve("y")]) {
        const t = sandbox();
        await run(t);
        rmSync(join(t.dir, "session.key"));
        const before = snapshot(t);
        const { problems, text } = await run(t, {
          rotate: name,
          ...(ask ? { ask } : {}),
        });
        expect(problems).toBe(1);
        expect(text).toContain(
          ask ? `${name} was not rotated` : `${name} needs a terminal`,
        );
        // Not even a missing file is created.
        expect(snapshot(t)).toEqual(before);
      }
  });

  it("asks nothing to rotate the other files, or to create data.key", async () => {
    const t = sandbox();
    await run(t);
    const ask = () => Promise.reject(new Error("asked"));
    expect(await run(t, { rotate: "session.key", ask })).toMatchObject({
      problems: 0,
    });
    rmSync(join(t.dir, "data.key"));
    expect(await run(t, { rotate: "data.key", ask })).toMatchObject({
      problems: 0,
    });
    parseKey("data.key", read(t, "data.key"));
  });

  it("rotating a Postgres password moves its URL to the new one", async () => {
    const t = sandbox();
    await run(t);
    const migration = read(t, "migration-database.url");
    const { text } = await run(t, { rotate: "postgres-app.password" });
    const app = read(t, "postgres-app.password").trim();
    expect(read(t, "database.url")).toBe(
      `postgres://consent_app:${app}@127.0.0.1:5432/consent\n`,
    );
    expect(read(t, "migration-database.url")).toBe(migration);
    expect(text).toContain("ALTER ROLE");
    expect(text).not.toMatch(/kept\s+database\.url/);
  });

  it("leaves a socket URL alone when its password is rotated", async () => {
    const t = sandbox();
    const socket = "postgresql://consent_app@%2Frun%2Fpostgresql/consent\n";
    put(t, "database.url", socket);
    await run(t);
    await run(t, { rotate: "postgres-app.password" });
    expect(read(t, "database.url")).toBe(socket);
  });

  it("refuses an unknown --rotate name", async () => {
    await expect(run(sandbox(), { rotate: "id_rsa" })).rejects.toThrow(
      /--rotate takes one of: approver\.key/,
    );
  });

  it("takes a missing Postgres password from a URL that already has one", async () => {
    const t = sandbox();
    put(
      t,
      "database.url",
      "postgres://consent_app:old%2Fpass@127.0.0.1:5432/consent\n",
    );
    const { text } = await run(t);
    expect(read(t, "postgres-app.password")).toBe("old/pass\n");
    expect(text).toContain("taken from database.url");
  });

  it("reports a malformed or repeated file and leaves it untouched", async () => {
    const t = sandbox();
    const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString(
      "base64",
    );
    put(t, "approver.key", "not a key\n");
    put(t, "audit.key", `${key}\n`);
    put(t, "session.key", `${key}\n`);
    put(t, "redis.password", "\n");
    const { problems, text } = await run(t);
    expect(problems).toBe(4);
    expect(text).toMatch(/approver\.key .*--rotate approver\.key/);
    expect(text).toMatch(/approver\.pub .*: needs a usable approver\.key/);
    expect(text).toMatch(/redis\.password .*is empty/);
    expect(text).toMatch(/audit\.key and session\.key hold the same value/);
    expect(read(t, "approver.key")).toBe("not a key\n");
    expect(text).not.toContain(key);
  });

  it("checks existing files as their readers do: one others can read, or not yours, is a problem, not kept", async () => {
    const t = sandbox();
    await run(t);
    const before = snapshot(t);
    chmodSync(join(t.dir, "approver.key"), 0o644);
    const { problems, text } = await run(t);
    // approver.pub cannot be checked against a key nobody may read.
    expect(problems).toBe(2);
    expect(text).toContain(
      `PROBLEM approver.key: ${join(t.dir, "approver.key")} is readable by other users; run chmod 600`,
    );
    expect(text).toMatch(
      /PROBLEM approver\.pub .*: needs a usable approver\.key/,
    );
    expect(text).toContain(
      "(or replace it: pnpm consent:setup --rotate approver.key)",
    );
    expect(text).not.toMatch(/kept\s+approver\.key/);
    expect(snapshot(t)).toEqual(before);
    chmodSync(join(t.dir, "approver.key"), 0o600);
  });

  it("stops with a chown hint when the key directory is not yours (docker makes it as root)", async () => {
    const t = sandbox();
    await run(t);
    const before = snapshot(t);
    const uid = statSync(t.dir).uid;
    const { problems, text } = await run(t, { uid: uid + 1 });
    expect(problems).toBe(1);
    expect(text).toContain(
      `PROBLEM key directory ${t.dir} is owned by uid ${uid}, not you (uid ${uid + 1}): sudo chown -R "$(id -un)" ${t.dir}`,
    );
    expect(text).not.toContain("kept");
    expect(snapshot(t)).toEqual(before);
  });

  it("removes the temp files an interrupted setup left, and nothing else", async () => {
    const t = sandbox();
    await run(t);
    const stale = [
      ".approver.key.123.0badc0de.tmp",
      ".settings.json.7.0badc0de.tmp",
      "data.key.99.tmp",
    ];
    const others = [
      "github.token.1.tmp",
      "notes.tmp",
      ".data.key.1.xyz.tmp",
      // Another setup that runs now.
      `.data.key.${process.ppid}.0badc0de.tmp`,
    ];
    for (const name of [...stale, ...others]) put(t, name, "x");
    symlinkSync(
      join(t.dir, "notes.tmp"),
      join(t.dir, ".session.key.7.00000000.tmp"),
    );
    const { problems, text } = await run(t);
    expect(problems).toBe(0);
    for (const name of stale) {
      expect(existsSync(join(t.dir, name))).toBe(false);
      expect(text).toContain(`removed ${join(t.dir, name)} (a temp file`);
    }
    for (const name of [...others, ".session.key.7.00000000.tmp"])
      expect(readdirSync(t.dir)).toContain(name);
  });

  it("builds no URL from names it cannot read", async () => {
    const t = sandbox("POSTGRES_PORT=abc\n");
    const { problems, text } = await run(t);
    expect(text).toContain("POSTGRES_PORT");
    expect(problems).toBe(3);
    expect(existsSync(join(t.dir, "database.url"))).toBe(false);
  });

  describe("a directory where a file should be", () => {
    const withDirectory = (files: string[] = []) => {
      const t = sandbox();
      const path = join(t.dir, "postgres.password");
      mkdirSync(path, { recursive: true });
      for (const f of files) writeFileSync(join(path, f), "");
      return { t, path };
    };

    it("is removed if empty and you say yes", async () => {
      const { t, path } = withDirectory();
      const asked: string[] = [];
      const { problems } = await run(t, {
        ask: (q) => (asked.push(q), Promise.resolve("y")),
      });
      expect(asked[0]).toMatch(/postgres\.password is a directory/);
      expect(problems).toBe(0);
      expect(statSync(path).isFile()).toBe(true);
      expect(mode(path)).toBe(0o600);
    });

    it("stays if you say no, or nobody can be asked", async () => {
      for (const ask of [() => Promise.resolve("n"), undefined]) {
        const { t, path } = withDirectory();
        const { problems, text } = await run(t, ask ? { ask } : {});
        expect(statSync(path).isDirectory()).toBe(true);
        expect(text).toContain(`rmdir ${path}`);
        // Its URL cannot be built either.
        expect(problems).toBe(2);
        expect(existsSync(join(t.dir, "migration-database.url"))).toBe(false);
      }
    });

    it("is never removed if it has files in it", async () => {
      const { t, path } = withDirectory(["something"]);
      let asked = false;
      const { text } = await run(t, {
        ask: () => ((asked = true), Promise.resolve("y")),
      });
      expect(asked).toBe(false);
      expect(text).toContain("not empty");
      expect(existsSync(join(path, "something"))).toBe(true);
    });
  });

  it("writes atomically: a new file never replaces one, a rotation does, no temp file is left", () => {
    const t = sandbox();
    mkdirSync(t.dir, { recursive: true });
    const path = join(t.dir, "x.key");
    writeSecret(path, "one", false);
    expect(readFileSync(path, "utf8")).toBe("one\n");
    expect(mode(path)).toBe(0o600);
    expect(() => writeSecret(path, "two", false)).toThrow(/EEXIST/);
    expect(readFileSync(path, "utf8")).toBe("one\n");
    writeSecret(path, "three", true);
    expect(readFileSync(path, "utf8")).toBe("three\n");
    expect(mode(path)).toBe(0o600);
    expect(readdirSync(t.dir)).toEqual(["x.key"]);
  });

  it("tightens an existing key directory to 700", async () => {
    const t = sandbox();
    mkdirSync(t.dir, { recursive: true });
    chmodSync(t.dir, 0o755);
    await run(t);
    expect(mode(t.dir)).toBe(0o700);
  });
});

const compose = spawnSync("docker", ["compose", "version"]).status === 0;

// Needs the docker CLI with compose (no daemon: `compose config` only reads the files).
describe.skipIf(!compose)(
  "infra/check-secrets.sh (pnpm infra:up runs it before compose)",
  () => {
    const script = fileURLToPath(
      new URL("../../../infra/check-secrets.sh", import.meta.url),
    );
    const composeFile = fileURLToPath(
      new URL("../../../infra/docker-compose.yml", import.meta.url),
    );
    // The arguments pnpm infra:up passes, from a home with its own .env. `docker ps` never asks a
    // real engine: PS is its answer (undefined: it fails).
    const check = (
      t: Sandbox,
      { PS = "", ...env }: Record<string, string> = {},
    ) => {
      // prettier-ignore
      const path = process.env.PATH ?? "/usr/bin:/bin";
      const bin = join(t.home, "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(
        join(bin, "docker"),
        `#!/bin/sh\nif [ "$1" = ps ]; then [ "$PS" = fail ] && exit 1; [ "$3" = "volume=$PS_VOLUME" ] && printf "$PS"; exit 0; fi\nPATH="$REAL_PATH" exec docker "$@"\n`,
        { mode: 0o755 },
      );
      return spawnSync(
        "sh",
        [script, "--env-file", ".env", "-f", composeFile],
        {
          cwd: t.home,
          env: {
            PATH: `${bin}:${path}`,
            REAL_PATH: path,
            HOME: t.home,
            PS,
            PS_VOLUME: "consent-layer_pgdata",
            ...env,
          },
          encoding: "utf8",
        },
      );
    };

    it("refuses while another container uses a volume, and if it cannot know", async () => {
      const t = sandbox();
      await run(t);
      const own = "consent-layer-postgres-1\\tconsent-layer\\n";
      expect(check(t, { PS: own }).status).toBe(0);
      for (const other of ["consent-layer-postgres-1\\t\\n", "x\\tother\\n"]) {
        const r = check(t, { PS: own + other });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain(
          `${other.split("\\t")[0]} (consent-layer_pgdata)`,
        );
        expect(r.stderr).toContain("bin/consent-layer down first");
      }
      const unknown = check(t, { PS: "fail" });
      expect(unknown.status).toBe(1);
      expect(unknown.stderr).toContain("nothing was started");
    });

    it("pnpm infra:up ignores a relative XDG_CONFIG_HOME, as setup does", () => {
      const t = sandbox();
      const root = new URL("../../../", import.meta.url);
      const { scripts } = JSON.parse(
        readFileSync(new URL("package.json", root), "utf8"),
      ) as { scripts: Record<string, string> };
      const bin = join(t.home, "bin");
      mkdirSync(bin, { recursive: true });
      const password = join(t.home, "password");
      writeFileSync(password, "x");
      const config = JSON.stringify({
        services: {
          x: {
            volumes: [
              { type: "bind", source: password, target: "/run/secrets/x" },
            ],
          },
        },
      });
      writeFileSync(
        join(bin, "docker"),
        `#!/bin/sh\ncase "$*" in *" config "*) echo '${config}' ;; *" up "*) echo "up:$XDG_CONFIG_HOME" ;; esac\n`,
        { mode: 0o755 },
      );
      const up = (XDG_CONFIG_HOME: string) =>
        spawnSync("sh", ["-c", scripts["infra:up"]!], {
          cwd: fileURLToPath(root),
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            HOME: t.home,
            XDG_CONFIG_HOME,
          },
          encoding: "utf8",
        }).stdout.trim();
      expect(up("settings")).toBe("up:");
      expect(up("/x/settings")).toBe("up:/x/settings");
    });

    it("fails before setup, naming the file it checked and where setup writes it", () => {
      const t = sandbox();
      const r = check(t);
      expect(r.status).toBe(1);
      const file = join(t.dir, "postgres.password");
      expect(r.stderr).toContain(`checked ${file} `);
      expect(r.stderr).toContain(
        `run pnpm consent:setup first: it writes ${file}`,
      );
      expect(r.stderr.match(/run pnpm consent:setup first/g)).toHaveLength(3);
    });

    it("passes once setup has run", async () => {
      const t = sandbox();
      await run(t);
      expect(check(t).status).toBe(0);
    });

    it("fails on a directory in a file's place", async () => {
      const t = sandbox();
      await run(t);
      const redis = join(t.dir, "redis.password");
      spawnSync("rm", [redis]);
      mkdirSync(redis);
      const r = check(t);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`checked ${redis} `);
      expect(r.stderr).toContain("it is a directory, not a file");
    });

    it("looks where compose looks: CONSENT_CONFIG_DIR from the environment or .env, quotes and all", async () => {
      const t = sandbox();
      await run(t);
      const elsewhere = join(t.home, "else where");
      const fromEnv = check(t, { CONSENT_CONFIG_DIR: elsewhere });
      expect(fromEnv.status).toBe(1);
      expect(fromEnv.stderr).toContain(
        `checked ${join(elsewhere, "postgres.password")} `,
      );
      expect(fromEnv.stderr).toContain(
        `pnpm consent:setup writes ${join(t.dir, "postgres.password")} instead`,
      );
      writeFileSync(
        join(t.home, ".env"),
        `export CONSENT_CONFIG_DIR="${elsewhere}"\n`,
      );
      expect(check(t).stderr).toContain(
        `checked ${join(elsewhere, "postgres.password")} `,
      );
      writeFileSync(join(t.home, ".env"), `CONSENT_CONFIG_DIR='${t.dir}'\n`);
      expect(check(t).status).toBe(0);
    });

    it("follows an absolute XDG_CONFIG_HOME, as setup does, and catches a relative one", async () => {
      const t = sandbox();
      const xdg = join(t.home, "xdg");
      await run({ ...t, env: { XDG_CONFIG_HOME: xdg } });
      expect(check(t, { XDG_CONFIG_HOME: xdg }).status).toBe(0);
      // Setup ignores a relative one (~/.config); compose would resolve it against infra/.
      await run(t);
      const r = check(t, { XDG_CONFIG_HOME: ".config" });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(
        `pnpm consent:setup writes ${join(t.dir, "postgres.password")} instead`,
      );
    });

    it("names the variable that moves a file, never its value", () => {
      const t = sandbox();
      const key = "0123456789abcdef".repeat(4);
      const moved = [
        "CONSENT_POSTGRES_PASSWORD_FILE",
        "CONSENT_POSTGRES_APP_PASSWORD_FILE",
        "CONSENT_REDIS_PASSWORD_FILE",
      ];
      const r = check(t, Object.fromEntries(moved.map((name) => [name, key])));
      expect(r.status).toBe(1);
      expect(r.stdout + r.stderr).not.toContain(key);
      for (const name of moved)
        expect(r.stderr).toContain(
          `pnpm consent:setup writes the file that ${name} names instead`,
        );
    });

    it("refuses when compose cannot read its config", () => {
      const r = check(sandbox(), { XDG_CONFIG_HOME: "not-a-path" });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("docker compose config failed");
    });
  },
);
