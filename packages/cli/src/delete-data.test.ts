import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Machine, NAME, verifier } from "../test/fake-engine.js";
import { Install } from "../test/fake-install.js";
import { deleteData } from "./delete-data.js";
import { down, status } from "./down.js";
import { up } from "./up.js";

const PG = `${NAME}_pgdata`;
const REDIS = `${NAME}_redisdata`;
const LOG = "audit-checkpoints.log";
const MARKER = "delete-data.json";
const WORDS = "delete data";

describe.skipIf(process.platform === "win32")("delete-data", () => {
  let its: Install;
  beforeEach(async () => {
    its = new Install(47211);
    expect(await its.run(up), its.out()).toBe(0);
    writeFileSync(join(its.keys, LOG), '{"seq":100}\n', { mode: 0o600 });
    const backup = join(its.keys, "backups", "2026-12-20T10-00-00Z");
    mkdirSync(backup, { recursive: true });
    writeFileSync(join(backup, "database.dump"), "PGDMP");
  });
  afterEach(() => its.end());
  const remove = (...words: string[]) => its.run(deleteData, words);
  const volumes = () => [...its.machine.volumes.keys()].sort();
  const logs = () =>
    readdirSync(its.keys).filter((name) => name.startsWith(`${LOG}.deleted-`));
  /** Every file but the log, the marker and the lock. */
  const rest = () =>
    Object.fromEntries(
      readdirSync(its.keys, { recursive: true, withFileTypes: true })
        .filter(
          (it) => it.isFile() && !it.name.startsWith(LOG) && it.name !== MARKER,
        ) // prettier-ignore
        .map((it) => join(it.parentPath, it.name))
        .sort()
        .map((path) => [path, readFileSync(path, "utf8")]),
    );
  const untouched = () => {
    expect(volumes()).toEqual([PG, REDIS]);
    expect(its.machine.text()).toEqual([]);
    expect(existsSync(join(its.keys, MARKER))).toBe(false);
    expect(logs()).toEqual([]);
  };
  /** The next `up` makes an empty installation that works, with a new log. */
  const startsEmpty = async () => {
    expect(await its.run(up), its.out()).toBe(0);
    expect(its.works()).toBe(true);
    expect(statSync(join(its.keys, LOG)).size).toBe(0);
    expect(existsSync(join(its.keys, MARKER))).toBe(false);
  };

  it("deletes nothing without a terminal, or without the exact words", async () => {
    for (const words of [[], ["delete"], ["Delete data"], ["yes"], [""]]) {
      expect(await remove(...words)).toBe(1);
      expect(its.out()).toMatch(
        words.length ? /You did not confirm it/ : /run it in a terminal/,
      );
      untouched();
    }
    expect(await deleteData(["--yes"], its.terminal(WORDS), its.program())).toBe(2); // prettier-ignore
    untouched();
  });

  it("deletes both volumes, and keeps the keys, the settings and the backups", async () => {
    const files = rest();
    const log = readFileSync(join(its.keys, LOG), "utf8");
    expect(await remove(WORDS), its.out()).toBe(0);
    expect(its.machine.volumes.size).toBe(0);
    expect(its.machine.containers).toEqual([]);
    expect(its.machine.networks.size).toBe(0);
    expect(rest()).toEqual(files);
    // Archived, not deleted.
    expect(existsSync(join(its.keys, LOG))).toBe(false);
    expect(logs()).toHaveLength(1);
    expect(readFileSync(join(its.keys, logs()[0]!), "utf8")).toBe(log);

    const [before, after] = its.out().split(`Type "${WORDS}"`);
    for (const shown of ["Docker", PG, REDIS, "made by up", its.keys])
      expect(before).toContain(shown);
    const backups = join(its.keys, "backups");
    expect(after).toContain(backups);
    expect(after).toContain("private data");
    expect(after).toContain("rm -r ~/.config/consent-layer/backups");
    // Never by force: that would take a volume from a container.
    expect(its.machine.text().join("\n")).not.toMatch(/volume rm .*(?:-f\b|--force)/); // prettier-ignore
    await startsEmpty();
  });

  it("says that the data is from v0.1.0, and looks into data that nobody marked", async () => {
    for (const { labels } of its.machine.volumes.values())
      for (const name of Object.keys(labels)) delete labels[name];
    its.machine.volumes.get(PG)!.labels["com.docker.compose.project"] = NAME;
    expect(await remove("no")).toBe(1);
    expect(its.out()).toMatch(new RegExp(`${PG}.*from v0\\.1\\.0`));
    expect(its.out()).toMatch(new RegExp(`${REDIS}.*not known who made it`));
    expect(volumes()).toEqual([PG, REDIS]);
  });

  it("refuses if another container has the data, also a stopped one, by volume or by path", async () => {
    const other = new Machine("podman");
    its.other = { state: "ready", engine: other };
    for (const machine of [its.machine, other])
      for (const status of ["running", "exited", "created"])
        for (const mount of [
          { Name: PG },
          { Name: REDIS },
          { Source: `/docker/volumes/${PG}/_data` },
          { Source: `/docker/volumes/${REDIS}/_data/appendonlydir` },
        ]) {
          // The name is the same, but the volume is another engine's.
          if (machine === other && mount.Name) continue;
          const theirs = { name: "someone-else", status, labels: {}, mounts: [mount], files: {} }; // prettier-ignore
          machine.containers.push(theirs);
          expect(await remove(WORDS)).toBe(1);
          expect(its.out()).toContain("The container someone-else in");
          expect(its.asked).toEqual([]);
          untouched();
          machine.containers.splice(machine.containers.indexOf(theirs), 1);
        }
  });

  it("looks again right before it deletes", async () => {
    let done = false;
    its.machine.before = (call) => {
      // It came while the containers stopped.
      if (/^rm .*-postgres-1$/.test(call) && !done) {
        done = true;
        its.machine.containers.push({ name: "late", status: "running", labels: {}, mounts: [{ Name: REDIS }], files: {} }); // prettier-ignore
      }
      return undefined;
    };
    expect(await remove(WORDS)).toBe(1);
    expect(its.out()).toContain("The container late in");
    expect(its.out()).toContain("Your data is unchanged");
    expect(volumes()).toEqual([PG, REDIS]);
    expect(existsSync(join(its.keys, MARKER))).toBe(false);
    expect(logs()).toEqual([]);
  });

  it("refuses if the other engine cannot be checked", async () => {
    its.other = { state: "refused", why: "Podman does not answer." };
    expect(await remove(WORDS)).toBe(1);
    expect(its.out()).toContain("Podman does not answer.");
    expect(its.asked).toEqual([]);
    untouched();
    its.other = { state: "stopped" };
    expect(await remove(WORDS)).toBe(1);
    expect(its.out()).toContain("Podman is not running");
    expect(its.asked).toEqual([]);
    untouched();
  });

  it("never picks between two engines that both have the data", async () => {
    const other = new Machine("podman");
    other.addVolume(PG, {});
    its.other = { state: "ready", engine: other };
    // settings.json says which one `up` uses.
    expect(await remove("no")).toBe(1);
    expect(its.out()).toContain(`Podman also has a volume ${PG}`);
    rmSync(join(its.keys, "settings.json"));
    expect(await remove(WORDS)).toBe(1);
    expect(its.out()).toContain("cannot know which");
    expect(its.asked).toHaveLength(0);
    untouched();
    expect([...other.volumes.keys()]).toEqual([PG]);
  });

  it("refuses data that is in another engine than settings.json says", async () => {
    const other = new Machine("podman");
    for (const [name, volume] of its.machine.volumes) other.volumes.set(name, volume); // prettier-ignore
    its.machine.volumes.clear();
    its.machine.containers = [];
    its.other = { state: "ready", engine: other };
    expect(await remove(WORDS)).toBe(1);
    expect(its.out()).toContain("settings.json says Docker");
    expect(other.volumes.size).toBe(2);
    expect(other.calls).toEqual([]);
  });

  it("says that there is nothing to delete", async () => {
    its.machine.containers = [];
    its.machine.volumes.clear();
    expect(await remove(WORDS)).toBe(1);
    expect(its.out()).toContain("There is no data of Consent Layer");
    // The log can be all that is left of a database that is somewhere else.
    expect(logs()).toEqual([]);
    expect(existsSync(join(its.keys, LOG))).toBe(true);
  });

  const cutOff = (call: RegExp, after = false) => {
    let killed = false;
    its.machine.before = (text) => {
      if (killed || !call.test(text)) return undefined;
      killed = true;
      if (after) its.machine.volumes.delete(text.split(" ").at(-1)!);
      return { status: null, stdout: "", stderr: "" };
    };
  };

  it("finishes after it was cut off, by up and by itself, and asks again while there is a database", async () => {
    for (const by of ["up", "delete-data"])
      for (const [call, after, asks] of [
        [new RegExp(`^volume rm ${PG}$`), false, true],
        [new RegExp(`^volume rm ${PG}$`), true, false],
        [new RegExp(`^volume rm ${REDIS}$`), false, false],
        [new RegExp(`^volume rm ${REDIS}$`), true, false],
      ] as const) {
        writeFileSync(join(its.keys, LOG), '{"seq":100}\n', { mode: 0o600 });
        const before = logs().length;
        cutOff(call, after);
        expect(await remove(WORDS)).toBe(1);
        its.machine.before = () => undefined;
        expect(existsSync(join(its.keys, MARKER))).toBe(true);
        expect(statSync(join(its.keys, MARKER)).mode & 0o777).toBe(0o600);
        await status([], its.terminal(), its.program());
        expect(its.out()).toContain("delete-data did not finish");

        const command = by === "up" ? up : deleteData;
        if (asks) {
          // The words count for one run: a database is never deleted without them.
          expect(await its.run(command)).toBe(1);
          expect(await its.run(command, ["no"])).toBe(1);
          expect(volumes()).toEqual([PG, REDIS]);
        }
        const code = await its.run(command, asks ? [WORDS] : ["not asked"]);
        expect(its.asked).toHaveLength(asks ? 1 : 0);
        expect(code, its.out()).toBe(0);
        expect(existsSync(join(its.keys, MARKER))).toBe(false);
        expect(logs()).toHaveLength(before + 1);
        await startsEmpty();
      }
  });

  it("does not take new data for what it began to delete", async () => {
    cutOff(new RegExp(`^volume rm ${PG}$`));
    expect(await remove(WORDS)).toBe(1);
    its.machine.before = () => undefined;
    // You restored your data by hand.
    const old = its.machine.volumes.get(PG)!;
    its.machine.volumes.set(PG, {
      ...old,
      created: "2026-12-24T00:00:00.000Z",
    });
    expect(await its.run(up), its.out()).toBe(0);
    expect(its.asked).toEqual([]);
    expect(volumes()).toEqual([PG, REDIS]);
    expect(existsSync(join(its.keys, MARKER))).toBe(false);
    expect(logs()).toEqual([]);
  });

  it("deletes only the volumes that you confirmed, not newer ones", async () => {
    cutOff(new RegExp(`^volume rm ${REDIS}$`));
    expect(await remove(WORDS)).toBe(1);
    its.machine.before = () => undefined;
    const old = its.machine.volumes.get(REDIS)!;
    const now = { ...old, created: "2026-12-24T00:00:00.000Z" };
    its.machine.volumes.set(REDIS, now);
    expect(await remove("not asked"), its.out()).toBe(0);
    expect(its.machine.volumes.get(REDIS)).toBe(now);
    // Between the question and the deletion.
    await startsEmpty();
    its.machine.before = (call) => {
      if (/^network rm/.test(call)) its.machine.volumes.get(PG)!.created = "x";
      return undefined;
    };
    const before = logs().length;
    expect(await remove(WORDS)).toBe(1);
    expect(its.out()).toContain("is not the one that you confirmed");
    expect(volumes()).toEqual([PG, REDIS]);
    expect(logs()).toHaveLength(before);
    expect(existsSync(join(its.keys, MARKER))).toBe(false);
  });

  it("refuses a delete-data.json that it did not write", async () => {
    for (const [text, mode] of [
      [
        '{"version":1,"engine":"docker","volumes":{"woodhouse_data":"x"}}',
        0o600,
      ],
      ["{}", 0o600],
      ["not json", 0o600],
      ["{}", 0o644],
    ] as const) {
      writeFileSync(join(its.keys, MARKER), text);
      chmodSync(join(its.keys, MARKER), mode);
      for (const command of [up, deleteData]) {
        expect(await its.run(command, [WORDS])).toBe(1);
        expect(its.asked).toEqual([]);
        expect(volumes()).toEqual([PG, REDIS]);
        expect(its.machine.text()).toEqual([]);
      }
    }
  });

  it("keeps the data if the engine refuses to delete it", async () => {
    its.machine.before = (call) =>
      call === `volume rm ${PG}`
        ? { status: 1, stdout: "", stderr: "Error: volume is being used by the following container(s): f00" } // prettier-ignore
        : undefined;
    expect(await remove(WORDS)).toBe(1);
    expect(its.out()).toContain("is being used by");
    expect(its.out()).toContain("Your data is unchanged");
    expect(volumes()).toEqual([PG, REDIS]);
    expect(existsSync(join(its.keys, MARKER))).toBe(false);
    its.machine.before = () => undefined;
    expect(await its.run(up), its.out()).toBe(0);
    expect(its.asked).toEqual([]);
  });

  it("ends a rotation that was cut off with the new, empty database", async () => {
    const next = join(its.keys, "postgres-app.password.next");
    writeFileSync(next, "b2".repeat(32), { mode: 0o600 });
    its.machine.volumes.get(PG)!.roles.set("consent_app", verifier("b2".repeat(32))); // prettier-ignore
    expect(await remove(WORDS), its.out()).toBe(0);
    await startsEmpty();
    expect(existsSync(next)).toBe(false);
    expect(its.read("postgres-app.password")).toBe("b2".repeat(32));
  });

  it("down does not finish it", async () => {
    cutOff(new RegExp(`^volume rm ${PG}$`));
    expect(await remove(WORDS)).toBe(1);
    its.machine.before = () => undefined;
    expect(await its.run(down)).toBe(0);
    expect(volumes()).toEqual([PG, REDIS]);
    expect(existsSync(join(its.keys, MARKER))).toBe(true);
  });
});
