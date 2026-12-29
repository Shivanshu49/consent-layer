import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { ChatConfig } from "./chat-config.js";

export type ChatName = keyof ChatConfig;
/** Everything that a chat can ask for. Nothing here can approve or loosen anything. */
export type Order = "status" | "stop" | { deny: string };

export interface ChatMessage {
  text: string;
  /** A part of the text to show as code: apps make links from plain text (`x.zip`). */
  code?: string;
  buttons?: ({ label: string } & ({ order: Order } | { url: string }))[];
}

/** What to say to this user, or nothing if it is not you. It never throws. */
export type Answer = (
  user: string,
  order: Order,
) => Promise<ChatMessage | undefined>;

export interface Bot {
  readonly name: ChatName;
  /** Your id in this service. */
  readonly user: string;
  /** Listens until `signal` aborts or the connection ends, which is an error. */
  listen(answer: Answer, up: () => void, signal: AbortSignal): Promise<never>;
  send(message: ChatMessage): Promise<void>;
}

export interface ChatHosts {
  telegram: string;
  slack: string;
  slackSocket: RegExp;
  discord: string;
  discordSocket: string;
  /** Slack and Discord both speak first. A socket that stays silent would never end by itself. */
  helloMs: number;
}
/** Only tests use others: a setting for these would tell a program where to get your tokens. */
export const CHAT_HOSTS: ChatHosts = {
  telegram: "https://api.telegram.org",
  slack: "https://slack.com/api",
  slackSocket: /^wss:\/\/[a-z0-9.-]+\.slack\.com\//,
  discord: "https://discord.com/api/v10",
  discordSocket: "wss://gateway.discord.gg/?v=10&encoding=json",
  helloMs: 30_000,
};

/** Its message is safe to log: never a URL (Telegram's has the token) or a text of a service. */
export class ChatError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs = 0,
    /** A connection that ends as planned: no reason for a warning. */
    readonly expected = false,
  ) {
    super(message);
  }
}

/** The words on a button's back. A service only gives them back to us. */
const encode = (order: Order) =>
  typeof order === "string" ? order : `deny:${order.deny}`;
const decode = (data: string | undefined): Order | undefined => {
  if (data === "status" || data === "stop") return data;
  const id = /^deny:([0-9A-HJKMNP-TV-Z]{26})$/.exec(data ?? "")?.[1];
  return id ? { deny: id } : undefined;
};
const orderIn = (text: string): Order =>
  /^\s*\/?stop( everything)?[.!]?\s*$/i.test(text) ? "stop" : "status";

const TIMEOUT_MS = 10_000;
const RetryAfter = z.object({
  retry_after: z.number().optional().catch(undefined),
  parameters: z.object({ retry_after: z.number() }).optional().catch(undefined),
});

async function post(
  url: string,
  body: object,
  authorization?: string,
  signal: AbortSignal = AbortSignal.timeout(TIMEOUT_MS),
): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      // Discord wants this form.
      "user-agent":
        "DiscordBot (https://www.npmjs.com/package/consent-layer, 1)",
      ...(authorization ? { authorization } : {}),
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal,
  });
  const json: unknown = await res.json().catch(() => undefined);
  if (res.ok) return json;
  const { data } = RetryAfter.safeParse(json);
  const seconds =
    data?.retry_after ??
    data?.parameters?.retry_after ??
    Number(res.headers.get("retry-after") ?? 0);
  throw new ChatError(`HTTP ${res.status}`, (seconds || 0) * 1000);
}

/** A socket until it ends, which is an error. `onMessage` may throw to end it. */
const socket = (
  url: string,
  signal: AbortSignal,
  onMessage: (
    data: unknown,
    send: (value: object) => void,
    end: (reason: string, expected?: boolean) => void,
  ) => void,
  helloMs: number,
) =>
  new Promise<never>((_, reject) => {
    // ponytail: Node's client waits without a limit for the other side to close. Only a service
    // that neither speaks nor closes keeps such a socket.
    const ws = new WebSocket(url);
    const end = (reason: string, expected = false) => {
      clearTimeout(hello);
      signal.removeEventListener("abort", stopped);
      reject(new ChatError(reason, 0, expected));
      ws.close();
    };
    const hello = setTimeout(() => end("no answer"), helloMs);
    const stopped = () => end("stopped", true);
    signal.addEventListener("abort", stopped);
    if (signal.aborted) stopped();
    ws.onclose = ({ code }) => end(`the connection closed (${code})`);
    ws.onerror = () => end("the connection failed");
    ws.onmessage = ({ data }) => {
      clearTimeout(hello);
      try {
        onMessage(
          JSON.parse(String(data)),
          (value) => ws.send(JSON.stringify(value)),
          end,
        );
      } catch {
        end("a message that we cannot read");
      }
    };
  });

const Telegram = z.object({
  result: z.array(z.looseObject({ update_id: z.int() })),
});
// In a group, others can read along.
const TelegramChat = z.object({ type: z.literal("private") });
const TelegramText = z.object({
  message: z.object({
    chat: TelegramChat,
    from: z.object({ id: z.int() }),
    text: z.string().optional(),
  }),
});
const TelegramPress = z.object({
  callback_query: z.object({
    id: z.string(),
    from: z.object({ id: z.int() }),
    data: z.string().optional(),
    message: z.object({ chat: TelegramChat, message_id: z.int() }),
  }),
});
/** Telegram waits 25 s before it says that there is nothing. Something that does not is broken. */
const EMPTY_WAIT_MS = 1000;

export class TelegramBot implements Bot {
  readonly name = "telegram";
  readonly user: string;
  private readonly url: string;
  /** Kept when a request fails: Telegram repeats what it has no confirmation for. */
  private offset = 0;

  constructor(
    { token, user }: NonNullable<ChatConfig["telegram"]>,
    hosts: ChatHosts,
  ) {
    this.user = user;
    this.url = `${hosts.telegram}/bot${token}`;
  }

  private body({ text, code, buttons = [] }: ChatMessage) {
    const offset = code ? text.indexOf(code) : -1;
    return {
      text,
      ...(offset >= 0
        ? { entities: [{ type: "code", offset, length: code!.length }] }
        : {}),
      link_preview_options: { is_disabled: true },
      reply_markup: {
        inline_keyboard: buttons.map((b) => [
          {
            text: b.label,
            ...("url" in b
              ? { url: b.url }
              : { callback_data: encode(b.order) }),
          },
        ]),
      },
    };
  }

  async send(message: ChatMessage) {
    // In a private chat, the chat's id is the user's.
    await post(`${this.url}/sendMessage`, {
      chat_id: this.user,
      ...this.body(message),
    });
  }

  async listen(
    answer: Answer,
    up: () => void,
    signal: AbortSignal,
  ): Promise<never> {
    for (;;) {
      const asked = Date.now();
      const { result } = Telegram.parse(
        await post(
          `${this.url}/getUpdates`,
          {
            offset: this.offset,
            timeout: 25,
            allowed_updates: ["message", "callback_query"],
          },
          undefined,
          AbortSignal.any([signal, AbortSignal.timeout(40_000)]),
        ),
      );
      up();
      if (!result.length && Date.now() - asked < EMPTY_WAIT_MS)
        await sleep(EMPTY_WAIT_MS, undefined, { signal, ref: false });
      for (const update of result) {
        // First: an update that we cannot read must not come back.
        this.offset = update.update_id + 1;
        const press = TelegramPress.safeParse(update).data?.callback_query;
        const message = TelegramText.safeParse(update).data?.message;
        const user = press?.from ?? message?.from;
        const order = press
          ? decode(press.data)
          : message && orderIn(message.text ?? "");
        const reply = user && order && (await answer(`${user.id}`, order));
        // Not awaited: the next update can be your "stop".
        // ponytail: two presses on one message can leave the older text there. Both orders count.
        if (reply)
          void (press ? this.replace(press, reply) : this.send(reply)).catch(
            () => undefined,
          );
      }
    }
  }

  private async replace(
    press: { id: string; message: { message_id: number } },
    reply: ChatMessage,
  ) {
    // This ends the button's progress bar. The text itself follows.
    await post(`${this.url}/answerCallbackQuery`, {
      callback_query_id: press.id,
    }).catch(() => undefined);
    try {
      await post(`${this.url}/editMessageText`, {
        chat_id: this.user,
        message_id: press.message.message_id,
        ...this.body(reply),
      });
    } catch {
      await this.send(reply);
    }
  }
}

const SlackReply = z.object({ ok: z.boolean(), error: z.string().optional() });
const SlackFrame = z.object({
  type: z.string(),
  envelope_id: z.string().optional(),
  payload: z.unknown().optional(),
});
const SlackPress = z.object({
  type: z.literal("block_actions"),
  user: z.object({ id: z.string() }),
  actions: z.array(z.object({ value: z.string().optional() })),
  container: z.object({
    // A direct message, as our own always are.
    channel_id: z.string().startsWith("D"),
    message_ts: z.string().optional(),
  }),
});
const SlackText = z.object({
  event: z.object({
    type: z.literal("message"),
    channel_type: z.literal("im"),
    user: z.string(),
    text: z.string(),
    bot_id: z.undefined().optional(),
    subtype: z.undefined().optional(),
  }),
});
/** The browser's WebSocket does not show Slack's pings. So a dead connection ends here. */
const SLACK_SOCKET_MS = 10 * 60_000;

export class SlackBot implements Bot {
  readonly name = "slack";
  readonly user: string;

  constructor(
    private readonly config: NonNullable<ChatConfig["slack"]>,
    private readonly hosts: ChatHosts,
  ) {
    this.user = config.user;
  }

  private async call(method: string, body: object, token?: string) {
    const json = await post(
      `${this.hosts.slack}/${method}`,
      body,
      `Bearer ${token ?? this.config.bot_token}`,
    );
    const { ok, error = "" } = SlackReply.parse(json);
    if (!ok) throw new ChatError(/^\w{1,40}$/.test(error) ? error : "an error");
    return json;
  }

  private body({ text, buttons = [] }: ChatMessage) {
    const plain = (text: string) => ({
      type: "plain_text",
      text,
      emoji: false,
    });
    return {
      // Only the notice shows this one, and Slack reads these three characters as markup.
      text: text
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;"),
      mrkdwn: false,
      unfurl_links: false,
      unfurl_media: false,
      blocks: [
        { type: "section", text: plain(text) },
        ...(buttons.length
          ? [
              {
                type: "actions",
                elements: buttons.map((b, i) => ({
                  type: "button",
                  action_id: `${i}`,
                  text: plain(b.label),
                  ...("url" in b ? { url: b.url } : { value: encode(b.order) }),
                })),
              },
            ]
          : []),
      ],
    };
  }

  async send(message: ChatMessage) {
    // With a user's id, Slack opens the direct message.
    await this.call("chat.postMessage", {
      channel: this.user,
      ...this.body(message),
    });
  }

  async listen(
    answer: Answer,
    up: () => void,
    signal: AbortSignal,
  ): Promise<never> {
    const { url } = z
      .object({ url: z.string().regex(this.hosts.slackSocket) })
      .parse(
        await this.call("apps.connections.open", {}, this.config.app_token),
      );
    return socket(
      url,
      AbortSignal.any([signal, AbortSignal.timeout(SLACK_SOCKET_MS)]),
      (data, send, end) => {
        const { type, envelope_id, payload } = SlackFrame.parse(data);
        if (envelope_id) send({ envelope_id });
        if (type === "hello") up();
        if (type === "disconnect")
          end("Slack asked for a new connection", true);
        // Slack sends more kinds than these two. We do not need them.
        const press = SlackPress.safeParse(payload).data;
        const text = SlackText.safeParse(payload).data?.event;
        const order = press
          ? decode(press.actions[0]?.value)
          : text && orderIn(text.text);
        const user = press?.user.id ?? text?.user;
        if (order && user)
          void answer(user, order)
            .then((reply) => reply && this.reply(reply, press?.container))
            .catch(() => undefined);
      },
      this.hosts.helloMs,
    );
  }

  private async reply(
    message: ChatMessage,
    at: { channel_id?: string; message_ts?: string } = {},
  ) {
    try {
      if (!at.message_ts) throw new ChatError("no message");
      await this.call("chat.update", {
        channel: at.channel_id,
        ts: at.message_ts,
        ...this.body(message),
      });
    } catch {
      await this.send(message);
    }
  }
}

const DiscordFrame = z.object({
  op: z.int(),
  s: z.int().nullish(),
  t: z.string().nullish(),
  d: z.unknown().optional(),
});
const DiscordHello = z.object({ heartbeat_interval: z.number().positive() });
const DiscordPress = z.object({
  type: z.literal(3),
  id: z.string().regex(/^\d+$/),
  token: z.string(),
  // Only a direct message has it. In a server it is `member`.
  user: z.object({ id: z.string() }),
  data: z.object({ custom_id: z.string() }),
});
const DiscordText = z.object({
  guild_id: z.undefined().optional(),
  author: z.object({ id: z.string(), bot: z.literal(false).optional() }),
  content: z.string(),
});

export class DiscordBot implements Bot {
  readonly name = "discord";
  readonly user: string;
  private channel?: string;

  constructor(
    private readonly config: NonNullable<ChatConfig["discord"]>,
    private readonly hosts: ChatHosts,
  ) {
    this.user = config.user;
  }

  private call(path: string, body: object) {
    return post(
      `${this.hosts.discord}${path}`,
      body,
      `Bot ${this.config.token}`,
    );
  }

  private body({ text, code, buttons = [] }: ChatMessage) {
    return {
      content: code ? text.replace(code, () => `\`${code}\``) : text,
      // Suppresses link previews.
      flags: 4,
      allowed_mentions: { parse: [] },
      components: buttons.length
        ? [
            {
              type: 1,
              components: buttons.map((b) => ({
                type: 2,
                label: b.label,
                ...("url" in b
                  ? { style: 5, url: b.url }
                  : { style: 2, custom_id: encode(b.order) }),
              })),
            },
          ]
        : [],
    };
  }

  async send(message: ChatMessage) {
    this.channel ??= z
      .object({ id: z.string().regex(/^\d+$/) })
      .parse(
        await this.call("/users/@me/channels", { recipient_id: this.user }),
      ).id;
    await this.call(`/channels/${this.channel}/messages`, this.body(message));
  }

  async listen(
    answer: Answer,
    up: () => void,
    signal: AbortSignal,
  ): Promise<never> {
    let last: number | null = null;
    let answered = true;
    let timer: NodeJS.Timeout | undefined;
    try {
      // ponytail: a new session each time, no resume. A press in that moment has to be repeated.
      return await socket(
        this.hosts.discordSocket,
        signal,
        (data, send, end) => {
          const { op, s, t, d } = DiscordFrame.parse(data);
          if (s != null) last = s;
          const beat = () => {
            if (!answered) return end("Discord did not answer");
            answered = false;
            send({ op: 1, d: last });
          };
          if (op === 10) {
            const every = DiscordHello.parse(d).heartbeat_interval;
            clearTimeout(timer);
            const next = () => {
              beat();
              timer = setTimeout(next, every);
            };
            timer = setTimeout(next, every * Math.random());
            send({
              op: 2,
              d: {
                token: this.config.token,
                // Direct messages.
                intents: 1 << 12,
                properties: { os: "linux", browser: "bot", device: "bot" },
              },
            });
          } else if (op === 11) answered = true;
          else if (op === 1) send({ op: 1, d: last });
          else if (op === 7 || op === 9)
            end("Discord asked for a new connection", op === 7);
          else if (t === "READY") up();
          else if (t === "INTERACTION_CREATE" || t === "MESSAGE_CREATE") {
            const press = DiscordPress.safeParse(d).data;
            const text = DiscordText.safeParse(d).data;
            const order = press
              ? decode(press.data.custom_id)
              : text && orderIn(text.content);
            const user = press?.user.id ?? text?.author.id;
            if (order && user)
              void answer(user, order)
                .then((reply) => reply && this.reply(reply, press))
                .catch(() => undefined);
          }
        },
        this.hosts.helloMs,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async reply(
    message: ChatMessage,
    press?: { id: string; token: string },
  ) {
    try {
      if (!press) throw new ChatError("no message");
      // 7 replaces the message that has the button.
      await this.call(
        `/interactions/${press.id}/${encodeURIComponent(press.token)}/callback`,
        { type: 7, data: this.body(message) },
      );
    } catch {
      await this.send(message);
    }
  }
}
