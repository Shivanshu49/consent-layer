import { createHash, createHmac, pbkdf2Sync } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Engine, Kind, Result, RunOptions } from "../src/engine.js";
import { MARK, type Stack } from "../src/stack.js";

export const NAME = "consent-layer-test-unit";
const sha = (c: string) => `x/y@sha256:${c.repeat(64)}`;
export const images = {
  postgres: sha("a"),
  redis: sha("b"),
  api: sha("c"),
  web: sha("d"),
};
export const stack: Stack = { name: NAME, images };
export const OURS = { [MARK]: NAME };

const text = (all: unknown[]) =>
  all.map((o) => `${typeof o === "string" ? o : JSON.stringify(o)}\n`).join("");
const good = (stdout = "") => ({ status: 0, stdout, stderr: "" });
const bad = (stderr: string) => ({ status: 1, stdout: "", stderr });

interface FakeContainer {
  name: string;
  status?: string;
  labels?: Record<string, string>;
  mounts?: { Name?: string; Source?: string }[];
}

/** An engine that answers questions, and writes down every command that changes something. */
export class Fake implements Engine {
  host = "";
  version = "9.9.9";
  selinux = false;
  calls: string[][] = [];
  /** Answers instead: undefined goes on as usual. */
  reply: (args: string[]) => string | null | undefined | Promise<undefined> =
    () => undefined;
  constructor(
    readonly kind: Kind,
    readonly volumes: Record<string, Record<string, string>> = {},
    readonly containers: FakeContainer[] = [],
  ) {}
  async run(args: string[]): Promise<Result> {
    const own = await this.reply(args);
    if (own !== undefined) {
      this.calls.push(args);
      return own === null
        ? { status: null, stdout: "", stderr: "" }
        : good(own);
    }
    const [first, second] = args;
    if (first === "ps") return good(text(this.containers.map((c) => c.name)));
    if (first === "inspect" && args[2]?.includes(".ID"))
      return good(
        text(
          this.containers.map((c) => ({
            id: c.name,
            name: `/${c.name}`,
            status: c.status ?? "running",
            labels: c.labels ?? null,
            mounts: c.mounts ?? null,
          })),
        ),
      );
    if (first === "volume" && second === "ls")
      return good(text(Object.keys(this.volumes)));
    if (first === "volume" && second === "inspect")
      return good(
        text(
          Object.entries(this.volumes)
            .filter(([name]) => args.includes(name))
            .map(([name, labels]) => ({
              name,
              labels,
              path: `/${this.kind}/volumes/${name}/_data`,
              created: this.created(name),
            })),
        ),
      );
    this.calls.push(args);
    return bad("the fake ends here");
  }
  created(name: string) {
    return `2026-12-01T10:00:00Z${name ? "" : "?"}`;
  }
}

interface Volume {
  labels: Record<string, string>;
  created: string;
  /** The names in it. */
  files: Set<string>;
  /** What Postgres has for each role: a SCRAM verifier. None: there is no database yet. */
  roles: Map<string, string>;
  /** Changes when a server starts on it. */
  control: number;
  ours: boolean;
}
interface Container {
  name: string;
  status: string;
  labels: Record<string, string>;
  mounts: { Name?: string; Source?: string }[];
  /** The key files as they were when it was made: a new file under the same name is another one. */
  files: Record<string, string>;
}

const hmac = (key: Buffer, what: string) =>
  createHmac("sha256", key).update(what).digest();
/** What Postgres stores for a password, and whether one is right (RFC 5803). */
export function verifier(password: string, salt = Buffer.from("salt")): string {
  const salted = pbkdf2Sync(password, salt, 4096, 32, "sha256");
  const stored = createHash("sha256").update(hmac(salted, "Client Key")).digest("base64"); // prettier-ignore
  return `SCRAM-SHA-256$4096:${salt.toString("base64")}$${stored}:${hmac(salted, "Server Key").toString("base64")}`;
}
const accepts = (stored: string, password: string) =>
  verifier(password, Buffer.from(/:([^$]+)\$/.exec(stored)![1]!, "base64")) ===
  stored;

/** An engine that remembers its containers and volumes, with a Postgres that checks passwords. */
export class Machine implements Engine {
  version = "9.9.9";
  selinux = false;
  /** Every command that changes something, with what went in on stdin. */
  calls: { args: string[]; input: string }[] = [];
  volumes = new Map<string, Volume>();
  /** Files on the disk of volumes that Podman forgot: a new one with that name has them again. */
  left = new Map<string, Volume>();
  /** Where the volumes are. */
  root = "";
  /** Which of several engines of this kind. */
  host = "unix:///run/fake.sock";
  containers: Container[] = [];
  networks = new Set<string>();
  /** Answers instead, or does something first. */
  before: (call: string, input: string) => Result | undefined = () => undefined;
  private clock = 0;
  constructor(
    readonly kind: Kind,
    readonly uid = process.getuid?.() ?? 0,
  ) {}

  addVolume(name: string, labels: Record<string, string>): Volume {
    const made = {
      ...{ labels, files: new Set<string>(), roles: new Map<string, string>() },
      created: new Date(Date.UTC(2026, 11, 1) + this.clock++ * 1000).toISOString(), // prettier-ignore
      ...{ control: 0, ours: false },
    };
    this.volumes.set(name, made);
    const old = this.left.get(name);
    if (old) Object.assign(made, { ...old, labels, created: made.created });
    this.left.delete(name);
    return made;
  }
  /** `volume rm` that was killed in the middle: Podman forgets a volume first. */
  forget(name: string) {
    this.left.set(name, this.volumes.get(name)!);
    this.volumes.delete(name);
  }
  find = (name: string) => this.containers.find((c) => c.name === name);
  runs = (name: string) => this.find(name)?.status === "running";
  text = () => this.calls.map(({ args }) => args.join(" "));

  /** The Postgres that answers to the network's name, and its volume. */
  private server(): Volume | undefined {
    const it = ["postgres-1", "backup"]
      .map((name) => this.find(`${NAME}-${name}`))
      .find((c) => c?.status === "running");
    const volume = it?.mounts.find(({ Name }) => Name)?.Name;
    return volume ? this.volumes.get(volume) : undefined;
  }
  /** Postgres's answer to a login with one of the URL files that a container has. */
  login(url: string): string | undefined {
    const { username, password } = new URL(url);
    const role = decodeURIComponent(username);
    const stored = this.server()?.roles.get(role);
    return stored && accepts(stored, decodeURIComponent(password))
      ? undefined
      : `password authentication failed for user "${role}"`;
  }

  run(args: string[], options: RunOptions = {}): Promise<Result> {
    const input = typeof options.input === "string" ? options.input : "";
    const call = args.join(" ");
    const reads =
      /^(?:ps|inspect|logs|image|volume (?:ls|inspect)|network ls)\b/.test(
        call,
      ) || /^exec .*(?:pg_isready|redis-cli)/.test(call);
    if (!reads) this.calls.push({ args, input });
    return Promise.resolve(
      this.before(call, input) ?? this.answer(args, call, input),
    );
  }

  private answer(args: string[], call: string, input: string): Result {
    const last = args.at(-1)!;
    const it = this.containers.find(({ name }) => name === last);
    switch (args[0]) {
      case "ps":
        return good(text(this.containers.map(({ name }) => name)));
      case "inspect":
        return call.includes(".ID")
          ? good(text(this.containers.map((c) => ({ ...c, files: undefined, id: c.name, name: `/${c.name}` })))) // prettier-ignore
          : good(`${it?.status} 0\n`);
      case "image":
      case "logs":
        return good();
      case "network": {
        if (args[1] === "create") this.networks.add(last);
        if (args[1] === "rm") this.networks.delete(last);
        return good(args[1] === "ls" ? text([...this.networks]) : "");
      }
      case "volume":
        return this.volume(args, last);
      case "create":
      case "run":
        return this.make(args, call);
      case "stop":
      case "kill":
        if (it) it.status = "exited";
        return good();
      case "start":
        if (it) it.status = "running";
        return good();
      case "rm":
        this.containers = this.containers.filter((c) => c !== it);
        return good();
      case "exec":
        return this.exec(args, call, input);
    }
    return bad(`the fake does not know ${args[0]}`);
  }

  private volume(args: string[], last: string): Result {
    if (args[1] === "ls") {
      const label = /--filter=label=([^= ]+)=(\S+)/.exec(args.join(" "));
      const listed = [...this.volumes].filter(([, { labels }]) => !label || labels[label[1]!] === label[2]); // prettier-ignore
      return good(text(listed.map(([name]) => name)));
    }
    if (args[1] === "create") {
      if (!this.volumes.has(last)) this.addVolume(last, labelsOf(args));
      return good();
    }
    if (args[1] === "inspect") {
      if (args[2]!.includes("index"))
        return good(this.volumes.get(last)?.labels[MARK] ?? "");
      const found = [...this.volumes].filter(([name]) => args.includes(name));
      return good(
        text(
          found.map(([name, { labels, created }]) => ({
            ...{ name, labels, created },
            path: `${this.root}/${this.kind}/volumes/${name}/_data`,
          })),
        ),
      );
    }
    for (const name of args.slice(2)) {
      if (!this.volumes.has(name)) return bad("no such volume");
      if (
        this.containers.some((c) => c.mounts.some(({ Name }) => Name === name))
      )
        return bad("volume is in use");
      this.volumes.delete(name);
    }
    return good();
  }

  private make(args: string[], call: string): Result {
    const name = /--name=(\S+)/.exec(call)?.[1] ?? "";
    const mounts = args
      .filter((arg) => arg.startsWith("--mount="))
      .map((arg) => Object.fromEntries(arg.slice(8).split(",").map((part) => part.split("="))) as Record<string, string>); // prettier-ignore
    const files = Object.fromEntries(
      mounts
        .filter(({ type }) => type === "bind")
        .map(({ src, dst }) => [dst!.split("/").at(-1), readFileSync(src!, "utf8").trim()]), // prettier-ignore
    ) as Record<string, string>;
    const data = mounts.find(({ type }) => type === "volume")?.src;
    const volume = this.volumes.get(data ?? "");

    if (files["mount-check"])
      return good(`${this.uid} 600 ${files["mount-check"]}`);
    if (name.endsWith("-check"))
      return good(
        // prettier-ignore
        text([
          ...[...volume!.files].map((it) => `name ${it}`),
          ...(volume!.roles.size ? ["version 16"] : []),
          `control ${volume!.control}`,
          ...(volume!.ours ? ["ours yes"] : []),
          ...["wants 16", "used 1", "free 9000000000", "end"],
        ]),
      );
    if (name.endsWith("-migrate")) {
      const app = new URL(files["database.url"]!);
      const role = decodeURIComponent(app.username);
      const server = this.server();
      const wrong =
        this.login(files["migration-database.url"]!) ??
        (server!.roles.has(role)
          ? this.login(files["database.url"]!)
          : undefined);
      if (wrong)
        return { status: 1, stdout: `Check failed: ${wrong}\n`, stderr: "" };
      if (call.endsWith("--check"))
        return good(
          `${JSON.stringify({ pending: server!.files.has("migrated") ? 0 : 15, empty: !server!.files.has("migrated"), checkpoint: 0 })}\n`,
        );
      if (!server!.roles.has(role))
        server!.roles.set(role, verifier(decodeURIComponent(app.password)));
      server!.files.add("migrated");
      return good("Database migrated\n");
    }
    if (call.includes("cp -a /from/.")) {
      const [from, to] = mounts
        .filter(({ type }) => type === "volume")
        .map(({ src }) => this.volumes.get(src!));
      to!.files = new Set(from!.files);
      to!.roles = new Map(from!.roles);
      return good();
    }
    if (this.find(name)) return bad(`the name ${name} is already in use`);
    const detached = call.includes("--detach");
    this.containers.push({
      ...{ name, labels: labelsOf(args), files },
      status: detached ? "running" : "created",
      mounts: mounts.map(({ type, src }) => (type === "volume" ? { Name: src! } : { Source: src! })), // prettier-ignore
    });
    if (detached && volume && /-(?:postgres-1|backup|restore)$/.test(name)) {
      volume.control++;
      volume.ours = call.includes("cluster_name=consent-layer");
      if (!volume.roles.size) {
        volume.files.add("PG_VERSION");
        const owner = /--env=POSTGRES_USER=(\S+)/.exec(call)![1]!;
        volume.roles.set(owner, verifier(files["postgres.password"] ?? ""));
      }
    }
    return good(`${name}\n`);
  }

  private exec(args: string[], call: string, input: string): Result {
    if (call.includes("redis-cli")) return good("PONG");
    if (call.includes("pg_isready")) return good("1");
    if (call.includes("consent-layer.ready")) {
      this.volumes.get(`${NAME}_pgdata`)!.files.add("consent-layer.ready");
      return good();
    }
    if (call.includes("pg_dump") || call.includes("pg_restore")) return good();
    if (!input) return good();
    const name = args.find((arg) => this.find(arg))!;
    const data = this.find(name)!.mounts.find(({ Name }) => Name)!.Name!;
    const roles = this.volumes.get(data)!.roles;
    const sql = /'(SCRAM-SHA-256[^']+)'\) from pg_roles where rolname = '((?:[^']|'')*)'/.exec(input); // prettier-ignore
    const role = sql?.[2]?.replaceAll("''", "'");
    if (role && roles.has(role) && /^commit;$/m.test(input))
      roles.set(role, sql![1]!);
    return good();
  }
}
const labelsOf = (args: string[]) =>
  Object.fromEntries(
    args
      .filter((arg) => arg.startsWith("--label="))
      .map((arg) => arg.slice(8).split("=") as [string, string]),
  );
