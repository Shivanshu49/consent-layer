import { createHash } from "node:crypto";
import { type IncomingMessage, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

export interface Sent {
  path: string;
  auth: string | undefined;
  body: Record<string, unknown>;
}

/** One WebSocket of a client: text frames only, which is all that Slack and Discord send. */
class Socket {
  private buffer = Buffer.alloc(0);
  constructor(
    private readonly raw: Duplex,
    onText: (value: unknown) => void,
  ) {
    raw.on("error", () => undefined);
    raw.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      for (;;) {
        if (this.buffer.length < 6) return;
        const short = this.buffer[1]! & 0x7f;
        const start = short === 126 ? 4 : 2;
        const length = short === 126 ? this.buffer.readUInt16BE(2) : short;
        if (this.buffer.length < start + 4 + length) return;
        const mask = this.buffer.subarray(start, start + 4);
        const data = Buffer.from(
          this.buffer.subarray(start + 4, start + 4 + length),
        ).map((byte, i) => byte ^ mask[i % 4]!);
        const opcode = this.buffer[0]! & 0x0f;
        this.buffer = this.buffer.subarray(start + 4 + length);
        if (opcode === 1) onText(JSON.parse(data.toString()));
        else if (opcode === 8) this.raw.end();
      }
    });
  }
  private frame(opcode: number, data: Buffer) {
    const head =
      data.length < 126
        ? Buffer.from([0x80 | opcode, data.length])
        : Buffer.from([
            0x80 | opcode,
            126,
            data.length >> 8,
            data.length & 255,
          ]);
    this.raw.write(Buffer.concat([head, data]));
  }
  send(value: unknown) {
    this.frame(1, Buffer.from(JSON.stringify(value)));
  }
  close(code: number) {
    this.frame(8, Buffer.from([code >> 8, code & 255]));
    this.raw.end();
  }
}

async function until<T>(
  read: () => T | undefined | false,
  ms = 8000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const found = read();
    if (found) return found;
    if (Date.now() > end) throw new Error("the fake chat waited in vain");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Telegram, Slack and Discord on one port of 127.0.0.1. It keeps what the API sends. */
export async function fakeChat() {
  const sent: Sent[] = [];
  /** What the API sent on its sockets. */
  const frames: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  const answers: { path: RegExp; status: number; body: unknown }[] = [];
  let socket: Socket | undefined;
  let sockets = 0;
  let heartbeat = 40_000;
  let acknowledges = true;
  let updateId = 100;
  let silent = false;
  let polls = 0;

  const reply = (path: string, body: Record<string, unknown>): unknown => {
    if (path.endsWith("/getUpdates")) {
      // An offset confirms all updates before it: Telegram forgets them.
      const offset = Number(body.offset);
      const done = updates.filter((u) => Number(u.update_id) < offset).length;
      updates.splice(0, done);
      return { ok: true, result: [...updates] };
    }
    if (path.startsWith("/bot")) return { ok: true, result: true };
    if (path === "/slack/apps.connections.open")
      return { ok: true, url: `ws://127.0.0.1:${port}/socket/slack` };
    if (path.startsWith("/slack/"))
      return { ok: true, channel: "D1", ts: "1.2" };
    return { id: "555" };
  };
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", () => {
      const path = req.url ?? "";
      const text = Buffer.concat(parts).toString();
      const body = JSON.parse(text || "{}") as Record<string, unknown>;
      if (path.endsWith("/getUpdates")) polls++;
      else sent.push({ path, auth: req.headers.authorization, body });
      const at = answers.findIndex((a) => a.path.test(path));
      const [forced] = at < 0 ? [] : answers.splice(at, 1);
      if (forced?.status === 0) return;
      const send = () => {
        res.writeHead(forced?.status ?? 200, {
          "content-type": "application/json",
          ...(forced?.status === 307 ? { location: "/elsewhere" } : {}),
        });
        res.end(JSON.stringify(forced ? forced.body : reply(path, body)));
      };
      // As Telegram's: without news, a long poll waits.
      if (path.endsWith("/getUpdates") && !forced) {
        const offset = Number(body.offset);
        const news = () => updates.some((u) => Number(u.update_id) >= offset);
        void until(() => res.destroyed || news(), 2000)
          .catch(() => undefined)
          .then(send);
      } else send();
    });
  });
  server.on("upgrade", (req: IncomingMessage, raw: Duplex) => {
    const accept = createHash("sha1")
      .update(
        `${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`,
      )
      .digest("base64");
    raw.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const discord = req.url?.startsWith("/socket/discord");
    const mine: Socket = new Socket(raw, (value) => {
      const frame = value as Record<string, unknown>;
      frames.push(frame);
      if (discord && frame.op === 1 && acknowledges) mine.send({ op: 11 });
      if (discord && frame.op === 2) mine.send({ op: 0, t: "READY", s: 1, d: {} }); // prettier-ignore
    });
    socket = mine;
    sockets++;
    if (!silent) mine.send(discord ? { op: 10, d: { heartbeat_interval: heartbeat } } : { type: "hello" }); // prettier-ignore
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  return {
    hosts: {
      telegram: base,
      slack: `${base}/slack`,
      slackSocket: /^ws:\/\/127\.0\.0\.1:/,
      discord: `${base}/discord`,
      discordSocket: `ws://127.0.0.1:${port}/socket/discord`,
      helloMs: 200,
    },
    sent,
    frames,
    /** The next request to this path gets this answer. */
    next: (path: RegExp, status: number, body: unknown) =>
      answers.push({ path, status, body }),
    /** The next request to this path gets no answer. */
    hang: (path: RegExp) => answers.push({ path, status: 0, body: undefined }),
    forget: () => (answers.length = 0),
    /** Telegram's next update. */
    update: (value: Record<string, unknown>) =>
      updates.push({ update_id: updateId++, ...value }),
    /** On the newest socket. */
    push: async (value: unknown) => (await until(() => socket)).send(value),
    drop: (code: number) => socket?.close(code),
    connections: () => sockets,
    polls: () => polls,
    /** New sockets open, and then nothing comes. */
    silence: (on: boolean) => (silent = on),
    beat: (ms: number, answered = true) => {
      heartbeat = ms;
      acknowledges = answered;
    },
    until,
    /** The first request to this path, from `from` on. */
    request: (path: RegExp, from = 0) =>
      until(() => sent.slice(from).find((s) => path.test(s.path))),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
export type FakeChat = Awaited<ReturnType<typeof fakeChat>>;
