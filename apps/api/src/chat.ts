import { setTimeout as sleep } from "node:timers/promises";
import { Logger } from "@nestjs/common";
import {
  ASKED_BY_WORDS,
  RISK_WORDS,
  consentCommand,
} from "@consent-layer/core";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { ActionsService } from "./actions.service.js";
import {
  type Bot,
  CHAT_HOSTS,
  ChatError,
  type ChatHosts,
  type ChatMessage,
  DiscordBot,
  type Order,
  SlackBot,
  TelegramBot,
} from "./chat-bots.js";
import type { ChatConfig } from "./chat-config.js";
import { type Db, actions, settings } from "./db.js";
import { ConflictError, NotFoundError } from "./errors.js";

/** One round of messages in this time, with at most this many: an agent can ask very often. */
const WINDOW_MS = 15_000;
const PER_ROUND = 3;
const TRIES = 3;
/** While a service is down, no more than this wait for it. */
const MAX_QUEUE = 10;
const MIN_WAIT_MS = 1000;
const MAX_WAIT_MS = 5 * 60_000;
const HOUR_MS = 60 * 60_000;
const STRANGERS = 10;

export interface ChatOptions {
  hosts?: ChatHosts;
  windowMs?: number;
  waitMs?: number;
}

const PENDING = eq(actions.status, "pending_approval");
const STOP = { label: "Stop everything", order: "stop" } as const;

/**
 * Your bots in Telegram, Slack and Discord. They tell you what waits, they deny, and they turn the
 * kill switch on. They cannot approve: `requireTrustedDisplay()` refuses a chat, and an Order has
 * no word for it. A chat that does not work never changes or delays a decision.
 */
export class Chat {
  private readonly log = new Logger("Chat");
  private readonly bots: Bot[] = [];
  private readonly stop = new AbortController();
  private readonly queues = new Map<
    Bot,
    { size: number; last: Promise<void> }
  >();
  private readonly strangers = new Set<string>();
  private readonly windowMs: number;
  private readonly waitMs: number;
  /** Your phone's address. Without https there is no phone, and Telegram takes no such link. */
  private readonly origin?: string;
  private timer?: NodeJS.Timeout;
  private lastRound = 0;
  /** `seq` of the newest action that you know of. 0: after a start you hear what waits. */
  private seen = 0;

  constructor(
    private readonly db: Db,
    private readonly actionsService: Pick<
      ActionsService,
      "deny" | "setKillSwitch"
    >,
    config: ChatConfig,
    webOrigins: readonly string[],
    {
      hosts = CHAT_HOSTS,
      windowMs = WINDOW_MS,
      waitMs = MIN_WAIT_MS,
    }: ChatOptions = {},
  ) {
    this.windowMs = windowMs;
    this.waitMs = waitMs;
    this.origin = webOrigins.find((origin) => origin.startsWith("https://"));
    if (config.telegram)
      this.bots.push(new TelegramBot(config.telegram, hosts));
    if (config.slack) this.bots.push(new SlackBot(config.slack, hosts));
    if (config.discord) this.bots.push(new DiscordBot(config.discord, hosts));
  }

  start(): void {
    for (const bot of this.bots) void this.keepListening(bot);
    this.notify();
  }

  close(): void {
    clearTimeout(this.timer);
    this.stop.abort();
  }

  /** Called after commit, whenever what waits changed. */
  notify(): void {
    if (this.timer || this.stop.signal.aborted) return;
    this.timer = setTimeout(
      () => {
        // First, or an action that comes during this round would not start another one.
        this.timer = undefined;
        this.lastRound = Date.now();
        void this.round().catch((err: unknown) => {
          // The database is away. What waits is still there afterwards.
          this.warn("chat_failed", err);
          this.notify();
        });
      },
      Math.max(0, this.lastRound + this.windowMs - Date.now()),
    ).unref();
  }

  private warn(event: string, err: unknown, bot?: Bot) {
    this.log.warn({
      event,
      ...(bot ? { service: bot.name } : {}),
      // Never another message: it can have a URL with the token, or a text of the service.
      reason:
        err instanceof ChatError
          ? err.message
          : err instanceof Error
            ? err.name
            : "error",
    });
  }

  private async keepListening(bot: Bot): Promise<void> {
    const { signal } = this.stop;
    let wait = this.waitMs;
    let up = false;
    while (!signal.aborted) {
      const began = Date.now();
      try {
        await bot.listen(
          (user, order) => this.answer(bot, user, order),
          () => {
            if (!up) this.log.log({ event: "chat_up", service: bot.name });
            up = true;
          },
          signal,
        );
      } catch (err) {
        if (signal.aborted) return;
        if (!(err instanceof ChatError && err.expected)) {
          this.warn("chat_down", err, bot);
          up = false;
        }
        // Discord allows 1,000 new sessions a day: only a connection that lasted starts from 1 s.
        if (Date.now() - began > MAX_WAIT_MS) wait = this.waitMs;
        const after = err instanceof ChatError ? err.retryAfterMs : 0;
        // A timer above 24 days would end at once.
        await sleep(Math.max(wait, Math.min(after, HOUR_MS)), undefined, {
          signal,
          ref: false,
        }).catch(() => undefined);
        wait = Math.min(wait * 2, MAX_WAIT_MS);
      }
    }
  }

  /** The new waiting actions, oldest first. */
  private async round(): Promise<void> {
    const rows = await this.db
      .select({
        id: actions.id,
        action: actions.action,
        risk: actions.risk,
        provenance: actions.provenance,
        n: sql`count(*) over ()`.mapWith(Number),
        last: sql`max(${actions.seq}) over ()`.mapWith(Number),
      })
      .from(actions)
      .where(and(PENDING, gt(actions.seq, this.seen)))
      .orderBy(asc(actions.seq))
      .limit(PER_ROUND);
    const [first] = rows;
    if (!first) return;
    this.seen = first.last;
    if (first.n <= PER_ROUND)
      for (const row of rows) this.sendAll(this.waiting(row));
    else
      this.sendAll({
        text: `${first.n} new actions wait for your approval.`,
        buttons: [STOP, ...this.open("/")],
      });
  }

  private open(path: string) {
    return this.origin
      ? [{ label: "Open on your phone", url: `${this.origin}${path}` }]
      : [];
  }

  /**
   * No values, no summary line and no agent name: an agent with a chat tool can read this chat, and
   * the summary says which addresses you know.
   */
  private waiting(row: {
    id: string;
    action: string;
    risk: number;
    provenance: string;
  }): ChatMessage {
    return {
      text: [
        `Waits for your approval: ${row.action}`,
        `Risk ${row.risk}: ${RISK_WORDS.get(row.risk) ?? "unknown"}. Asked by: ${ASKED_BY_WORDS.get(row.provenance) ?? "unknown"}.`,
        this.origin
          ? "Read it on your phone before you approve."
          : `Read and approve it in the terminal: ${consentCommand(`approve ${row.id}`)}`,
      ].join("\n"),
      code: row.action,
      buttons: [
        { label: "Deny", order: { deny: row.id } },
        STOP,
        ...this.open(`/approvals/${row.id}`),
      ],
    };
  }

  /** In order for each bot, and a bot that fails does not hold up the others. */
  private sendAll(message: ChatMessage): void {
    for (const bot of this.bots) {
      const queue = this.queues.get(bot) ?? {
        size: 0,
        last: Promise.resolve(),
      };
      this.queues.set(bot, queue);
      if (queue.size >= MAX_QUEUE) {
        this.warn("chat_not_sent", new ChatError("too many wait"), bot);
        continue;
      }
      queue.size++;
      queue.last = queue.last
        .then(() => this.deliver(bot, message))
        .finally(() => queue.size--);
    }
  }

  private async deliver(bot: Bot, message: ChatMessage): Promise<void> {
    const { signal } = this.stop;
    for (let i = 1; !signal.aborted; i++)
      try {
        return await bot.send(message);
      } catch (err) {
        if (i === TRIES) return this.warn("chat_not_sent", err, bot);
        const after = err instanceof ChatError ? err.retryAfterMs : 0;
        await sleep(
          Math.min(Math.max(this.waitMs * 2 ** i, after), 60_000),
          undefined,
          { signal, ref: false },
        ).catch(() => undefined);
      }
  }

  private async answer(
    bot: Bot,
    user: string,
    order: Order,
  ): Promise<ChatMessage | undefined> {
    // The service says who it is. This is the only check, so it comes first.
    if (user !== bot.user) {
      const known = `${bot.name} ${user}`;
      if (this.strangers.size < STRANGERS && !this.strangers.has(known)) {
        this.strangers.add(known);
        // This is how you find your own id in Telegram.
        this.log.warn({
          event: "chat_ignored",
          service: bot.name,
          user: user.slice(0, 30),
        });
      }
      return undefined;
    }
    const via = { via: "chat", chat: bot.name } as const;
    try {
      if (order === "status") return await this.status();
      if (order === "stop") {
        const { cancelled, failed } = await this.actionsService.setKillSwitch(
          true,
          "user",
          via,
        );
        return {
          text: [
            `The kill switch is on. Stopped: ${cancelled + failed}.`,
            "A call that runs already goes on. Nothing new starts.",
            "To go on, turn the kill switch off on your phone or in the terminal.",
          ].join("\n"),
        };
      }
      const { action } = await this.actionsService.deny(order.deny, via);
      return { text: `${action} denied. Nothing was sent.`, code: action };
    } catch (err) {
      if (err instanceof ConflictError || err instanceof NotFoundError)
        return { text: `${err.message}.` };
      this.warn("chat_failed", err, bot);
      const command =
        order === "stop"
          ? "kill-switch on"
          : order === "status"
            ? "approve"
            : `deny ${order.deny}`;
      return {
        text: `That did not work. In the terminal: ${consentCommand(command)}`,
        ...(order === "stop" ? { buttons: [STOP] } : {}),
      };
    }
  }

  private async status(): Promise<ChatMessage> {
    const [row] = await this.db
      .select({
        on: settings.killSwitch,
        n: sql`(select count(*) from ${actions} where ${PENDING})`.mapWith(
          Number,
        ),
      })
      .from(settings)
      .where(eq(settings.id, 1));
    if (!row || row.on)
      return { text: "The kill switch is on. Nothing new starts." };
    return {
      text: `Waiting for your approval: ${row.n}. To stop everything, write "stop".`,
      buttons: [STOP, ...this.open("/")],
    };
  }
}
