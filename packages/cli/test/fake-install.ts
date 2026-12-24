import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Found, Kind } from "../src/engine.js";
import type { Terminal } from "../src/install.js";
import { up } from "../src/up.js";
import { Machine, NAME, stack } from "./fake-engine.js";

/** A whole installation on a `Machine`: `up` makes it, and its API answers if its files fit. */
export class Install {
  readonly home = mkdtempSync(join(tmpdir(), "cl-fake-"));
  readonly keys = join(this.home, ".config", "consent-layer");
  readonly machine: Machine;
  env: NodeJS.ProcessEnv;
  said: string[] = [];
  asked: string[] = [];
  /** The other engine. */
  other: Found = { state: "absent" };
  private servers = new Map<string, Server>();

  constructor(
    port: number,
    readonly kind: Kind = "docker",
  ) {
    this.machine = new Machine(kind);
    this.env = {
      API_PORT: String(port),
      CONSENT_WEB_ORIGINS: `http://localhost:${port + 1}`,
    };
    const { machine, servers } = this;
    const make = machine.run.bind(machine);
    machine.run = async (args, options) => {
      const result = await make(args, options);
      // A port is taken only while its container runs.
      for (const [name, at] of [
        ["api", port],
        ["web", port + 1],
      ] as const) {
        // prettier-ignore
        const now = machine.runs(`${NAME}-${name}`);
        const server = servers.get(name);
        if (now && !server) {
          const made = createServer((_, reply) => {
            reply.statusCode = this.works() ? 200 : 503;
            reply.end('{"status":"ok"}');
          }).listen(at, "127.0.0.1");
          servers.set(name, made);
          await new Promise((done) => made.once("listening", done));
        } else if (!now && server) {
          servers.delete(name);
          server.closeAllConnections();
          await new Promise((done) => server.close(done));
        }
      }
      return result;
    };
  }
  /** The API's own files open the database and Redis. */
  works(): boolean {
    const { machine } = this;
    const api = machine.find(`${NAME}-api`)?.files;
    const redis = machine.find(`${NAME}-redis-1`);
    return (
      !!api &&
      redis?.status === "running" &&
      !machine.login(api["database.url"]!) &&
      api["redis.password"] === redis.files["redis.password"]
    );
  }
  read = (name: string) => readFileSync(join(this.keys, name), "utf8").trim();
  files = (...names: string[]) => names.map(this.read);
  /** A terminal that types these words, or none. */
  terminal(...words: string[]): Terminal {
    return {
      ...{ home: this.home, cwd: this.home, env: this.env, assets: this.home },
      interactive: words.length > 0,
      print: (line) => this.said.push(line),
      ask: (question) => {
        this.asked.push(question);
        this.said.push(question);
        return Promise.resolve(words.shift() ?? "");
      },
    };
  }
  program() {
    const mine: Found = { state: "ready", engine: this.machine };
    const found = (kind: Kind) => (kind === this.kind ? mine : this.other);
    return {
      ...{ stack, installed: true, locks: join(this.home, "locks") },
      find: () =>
        Promise.resolve({ docker: found("docker"), podman: found("podman") }),
    };
  }
  /** Runs one command from a clean page. Its exit code. */
  async run(command: typeof up, words: string[] = [], more: object = {}) {
    this.said = [];
    this.asked = [];
    this.machine.calls = [];
    return command([], this.terminal(...words), { ...this.program(), ...more });
  }
  out = () => this.said.join("\n");
  async end() {
    for (const server of this.servers.values()) {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
    rmSync(this.home, { recursive: true, force: true });
  }
}
