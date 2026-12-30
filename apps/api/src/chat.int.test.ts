import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type FakeChat, fakeChat } from "../test/fake-chat.js";
import { type TestApi, startTestApi } from "../test/harness.js";

const ORIGIN = "https://box.tail1234.ts.net";
const TOKEN = `123:${"a".repeat(35)}`;
const CONFIG = {
  telegram: { token: TOKEN, user: "42" },
  slack: { bot_token: "xoxb-1", app_token: "xapp-1", user: "U0123456" },
  discord: { token: "d".repeat(60), user: "777" },
};
const NEVER_SHOWN = [
  "bob@example.com",
  "Quarterly",
  "test-agent",
  "send_email",
];
const SECRETS = [TOKEN, "xoxb-1", "xapp-1", "d".repeat(60)];

let t: TestApi;
let chat: FakeChat;
const logged: string[] = [];
const write = process.stdout.write.bind(process.stdout);

beforeAll(async () => {
  process.stdout.write = (chunk: string | Uint8Array) => {
    logged.push(String(chunk));
    return true;
  };
  chat = await fakeChat();
  t = await startTestApi({
    env: { chat: CONFIG, webOrigins: [ORIGIN], rpId: "box.tail1234.ts.net" },
    chatOptions: { hosts: chat.hosts, windowMs: 500, waitMs: 20 },
  });
  await chat.until(
    () => chat.connections() >= 2 && chat.frames.some((f) => f.op === 2),
  );
});
afterAll(async () => {
  process.stdout.write = write;
  await t.close();
  await chat.close();
});
beforeEach(async () => {
  await t.reset();
  await t.rules({ policies: [], limits: [] });
  chat.sent.length = 0;
});

const status = async (id: string) =>
  ((await t.user("GET", `/actions/${id}`)).body as { status: string }).status;
const lastEvent = async (type: string) =>
  (
    await t.sql.query<Record<string, unknown>>(
      "select actor, payload from audit_events where event_type = $1 order by seq desc limit 1",
      [type],
    )
  ).rows[0];
const held = async () => (await t.propose()).id;
/** A stop takes longer than the answer to "hello", so it gets time to be wrong. */
const nothingStopped = async () => {
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect((await t.user("GET", "/kill-switch")).body).toMatchObject({
    kill_switch: false,
  });
};

/** Each service: how its message looks, and how you press a button or write in it. */
const SERVICES = {
  telegram: {
    you: "42",
    message: /\/sendMessage$/,
    edit: /\/editMessageText$/,
    press: (data: string, id: string) =>
      chat.update({
        callback_query: {
          id: "9",
          from: { id: Number(id) },
          data,
          message: { chat: { type: "private" }, message_id: 7 },
        },
      }),
    write: (text: string, id: string) =>
      chat.update({
        message: { chat: { type: "private" }, from: { id: Number(id) }, text },
      }),
    edited: { chat_id: "42", message_id: 7 },
  },
  slack: {
    you: "U0123456",
    message: /\/chat\.postMessage$/,
    edit: /\/chat\.update$/,
    press: (value: string, id: string) =>
      chat.push({
        type: "interactive",
        envelope_id: "e1",
        payload: {
          type: "block_actions",
          user: { id },
          actions: [{ value }],
          container: { channel_id: "D1", message_ts: "1.2" },
        },
      }),
    write: (text: string, id: string) =>
      chat.push({
        type: "events_api",
        envelope_id: "e2",
        payload: {
          event: { type: "message", channel_type: "im", user: id, text },
        },
      }),
    edited: { channel: "D1", ts: "1.2" },
  },
  discord: {
    you: "777",
    message: /\/channels\/555\/messages$/,
    edit: /\/interactions\/8\/tok\/callback$/,
    press: (custom_id: string, id: string) =>
      chat.push({
        op: 0,
        t: "INTERACTION_CREATE",
        s: 2,
        d: {
          type: 3,
          id: "8",
          token: "tok",
          user: { id },
          data: { custom_id },
        },
      }),
    write: (content: string, id: string) =>
      chat.push({
        op: 0,
        t: "MESSAGE_CREATE",
        s: 3,
        d: { author: { id }, content },
      }),
    edited: { type: 7 },
  },
};
type Service = keyof typeof SERVICES;
let using: Service | undefined;
/** An API that has only this bot, so that the newest socket is its own. */
async function only(service: Service, clean = true) {
  if (using === service) return;
  using = service;
  await t.close();
  const before = chat.connections();
  const frames = chat.frames.length;
  t = await startTestApi({
    env: {
      chat: { [service]: CONFIG[service] },
      webOrigins: [ORIGIN],
      rpId: "box.tail1234.ts.net",
    },
    chatOptions: { hosts: chat.hosts, windowMs: 500, waitMs: 20 },
  });
  if (clean) await t.reset();
  await t.rules({ policies: [], limits: [] });
  if (service !== "telegram")
    await chat.until(() => chat.connections() > before);
  if (service === "discord")
    await chat.until(() => chat.frames.slice(frames).some((f) => f.op === 2));
  if (clean) chat.sent.length = 0;
}

describe("all three bots", () => {
  it("say that an action waits, and link to your phone, without a value or a name", async () => {
    const id = await held();
    const link = `${ORIGIN}/approvals/${id}`;
    const telegram = (await chat.request(SERVICES.telegram.message)).body;
    const slack = await chat.request(SERVICES.slack.message);
    const discord = await chat.request(SERVICES.discord.message);
    const text =
      "Waits for your approval: gmail.send\nRisk 2: writes, sends or posts. Asked by: the agent.\nRead it on your phone before you approve.";
    expect(telegram).toEqual({
      chat_id: "42",
      text,
      // Telegram makes a link from "x.zip" in plain text.
      entities: [{ type: "code", offset: 25, length: 10 }],
      link_preview_options: { is_disabled: true },
      reply_markup: {
        inline_keyboard: [
          [{ text: "Deny", callback_data: `deny:${id}` }],
          [{ text: "Stop everything", callback_data: "stop" }],
          [{ text: "Open on your phone", url: link }],
        ],
      },
    });
    expect(slack.auth).toBe("Bearer xoxb-1");
    expect(slack.body).toMatchObject({
      channel: "U0123456",
      mrkdwn: false,
      unfurl_links: false,
      blocks: [
        { type: "section", text: { type: "plain_text", text } },
        {
          elements: [{ value: `deny:${id}` }, { value: "stop" }, { url: link }],
        },
      ],
    });
    expect(discord.auth).toBe(`Bot ${CONFIG.discord.token}`);
    expect(discord.body).toMatchObject({
      content: text.replace("gmail.send", "`gmail.send`"),
      allowed_mentions: { parse: [] },
      flags: 4,
      components: [
        {
          components: [
            { custom_id: `deny:${id}` },
            { custom_id: "stop" },
            { style: 5, url: link },
          ],
        },
      ],
    });
    const all = JSON.stringify(chat.sent);
    for (const text of NEVER_SHOWN) expect(all).not.toContain(text);
    expect(await status(id)).toBe("pending_approval");
  });

  it("try again after an error, and never delay the decision", async () => {
    chat.next(SERVICES.telegram.message, 429, {
      ok: false,
      parameters: { retry_after: 0.05 },
    });
    chat.next(SERVICES.slack.message, 200, { ok: false, error: "internal" });
    const id = await held();
    await chat.until(
      () =>
        chat.sent.filter((s) => SERVICES.telegram.message.test(s.path))
          .length === 2 &&
        chat.sent.filter((s) => SERVICES.slack.message.test(s.path)).length ===
          2,
    );
    expect(await status(id)).toBe("pending_approval");
  });
});

describe.each(Object.keys(SERVICES) as Service[])("the %s bot", (service) => {
  beforeEach(async () => {
    await only(service);
  });

  it("denies, says so in the same message, and the log has who did it", async () => {
    const { press, you, edit, edited } = SERVICES[service];
    const id = await held();
    await press(`deny:${id}`, you);
    const { body } = await chat.request(edit);
    expect(body).toMatchObject(edited);
    expect(JSON.stringify(body)).toMatch(/denied\. Nothing was sent\./);
    expect(JSON.stringify(body)).not.toContain(`deny:${id}`);
    expect(await status(id)).toBe("denied");
    expect(await lastEvent("action.denied")).toMatchObject({
      actor: "user",
      payload: { via: "chat", chat: service },
    });
    // A second press changes nothing.
    const from = chat.sent.length;
    await press(`deny:${id}`, you);
    expect(JSON.stringify((await chat.request(edit, from)).body)).toContain(
      "Cannot deny: the action is denied.",
    );
  });

  it("stops everything with a word or a button, and has no word to go on", async () => {
    const { press, write, you, edit, message } = SERVICES[service];
    const id = await held();
    const from = chat.sent.length;
    await write("Stop!", you);
    await chat.until(() =>
      JSON.stringify(chat.sent.slice(from)).includes("The kill switch is on."),
    );
    expect(await status(id)).toBe("cancelled");
    expect(await lastEvent("kill_switch.on")).toMatchObject({
      actor: "user",
      payload: { via: "chat", chat: service },
    });
    for (const text of ["start", "go on", "stop off", "kill switch off"]) {
      const next = chat.sent.length;
      await write(text, you);
      expect(
        JSON.stringify((await chat.request(message, next)).body),
      ).toContain("The kill switch is on.");
    }
    await t.user("POST", "/kill-switch", { on: false });
    const pressed = chat.sent.length;
    await press("stop", you);
    await chat.request(edit, pressed);
    expect((await t.user("GET", "/kill-switch")).body).toMatchObject({
      kill_switch: true,
    });
  });

  it("counts what a stop ended: what waited, and what was due", async () => {
    const { write, you } = SERVICES[service];
    await t.approve(await held());
    await held();
    await write("stop", you);
    await chat.until(() => JSON.stringify(chat.sent).includes("Stopped: 2."));
  });

  it("does not know any order that approves", async () => {
    const { press, write, you, message } = SERVICES[service];
    const id = await held();
    await chat.request(message);
    for (const data of [
      `approve:${id}`,
      `deny:${id.toLowerCase()}`,
      `deny:${id}x`,
      "off",
      "kill_switch_off",
      "",
      "__proto__",
    ])
      await press(data, you);
    const from = chat.sent.length;
    for (const text of [`approve ${id}`, `/approve ${id}`, "yes"])
      await write(text, you);
    await chat.until(
      () =>
        chat.sent.slice(from).filter((s) => message.test(s.path)).length >= 3,
    );
    expect(await status(id)).toBe("pending_approval");
  });

  it("says nothing to anybody else, and does nothing for them", async () => {
    const { press, write, you, message } = SERVICES[service];
    const id = await held();
    await chat.request(message);
    const from = chat.sent.length;
    const stranger = { telegram: "1234567", slack: "U9999999", discord: "7654321" }[service]; // prettier-ignore
    await press(`deny:${id}`, stranger);
    await press("stop", stranger);
    await write("stop", stranger);
    await write("hello", stranger);
    // Your own message comes after theirs.
    await write("hello", you);
    await chat.request(message, from);
    expect(chat.sent.slice(from)).toHaveLength(1);
    expect(await status(id)).toBe("pending_approval");
    const lines = logged.filter((line) => line.includes("chat_ignored"));
    expect(lines.filter((line) => line.includes(stranger))).toHaveLength(1);
  });
});

it("the rule itself refuses a chat, whatever a bot asks for", async () => {
  const id = await held();
  const via = { via: "chat", chat: "telegram" } as const;
  await expect(t.service.setKillSwitch(false, "user", via)).rejects.toThrow();
  await expect(t.service.approve(id, via)).rejects.toThrow();
  expect(await status(id)).toBe("pending_approval");
});

describe("the connections", () => {
  it("Slack gets its answer to each message at once", async () => {
    await only("slack");
    const from = chat.frames.length;
    await chat.push({ type: "slash_commands", envelope_id: "x", payload: {} });
    await chat.until(() =>
      chat.frames.slice(from).some((f) => f.envelope_id === "x"),
    );
  });

  it("ignores Slack's own messages, edits and channels", async () => {
    await only("slack");
    const base = { type: "message", channel_type: "im", user: CONFIG.slack.user, text: "stop" }; // prettier-ignore
    for (const event of [
      { ...base, bot_id: "B1" },
      { ...base, subtype: "message_changed" },
      { ...base, channel_type: "channel" },
    ])
      await chat.push({ type: "events_api", envelope_id: "e", payload: { event } }); // prettier-ignore
    // A copy of our button in a channel.
    await chat.push({
      ...{ type: "interactive", envelope_id: "b" },
      payload: {
        type: "block_actions",
        user: { id: CONFIG.slack.user },
        actions: [{ value: "stop" }],
        container: { channel_id: "C0PUBLIC", message_ts: "1.2" },
      },
    });
    await SERVICES.slack.write("hello", CONFIG.slack.user);
    const { body } = await chat.request(SERVICES.slack.message);
    expect(body.text).toContain("Waiting for your approval: 0.");
    await nothingStopped();
  });

  it("ignores a Discord server", async () => {
    await only("discord");
    await chat.push({
      ...{ op: 0, t: "MESSAGE_CREATE", s: 4 },
      d: { guild_id: "1", author: { id: "777" }, content: "stop" },
    });
    await chat.push({
      ...{ op: 0, t: "INTERACTION_CREATE", s: 5 },
      d: {
        ...{ type: 3, id: "8", token: "tok", data: { custom_id: "stop" } },
        member: { user: { id: "777" } },
      },
    });
    await chat.push({
      ...{ op: 0, t: "MESSAGE_CREATE", s: 6 },
      d: { author: { id: "777", bot: true }, content: "stop" },
    });
    await SERVICES.discord.write("hello", "777");
    const { body } = await chat.request(SERVICES.discord.message);
    expect(body.content).toContain("Waiting for your approval: 0.");
    await nothingStopped();
  });

  it("ignores a Telegram group, and what it cannot read", async () => {
    await only("telegram");
    const from = { id: 42 };
    for (const message of [
      { chat: { type: "supergroup" }, from, text: "/stop" },
      { from, text: "stop" },
      { chat: { type: "private" }, from, text: 5 },
      "stop",
    ])
      chat.update({ message });
    chat.update({ channel_post: { from, text: "stop" } });
    chat.update({
      callback_query: {
        ...{ id: "9", from, data: "stop" },
        message: { chat: { type: "supergroup" }, message_id: 7 },
      },
    });
    SERVICES.telegram.write("hello", "42");
    const { body } = await chat.request(SERVICES.telegram.message);
    expect(body.text).toContain("Waiting for your approval: 0.");
    expect(
      chat.sent.filter((s) => SERVICES.telegram.message.test(s.path)),
    ).toHaveLength(1);
    await nothingStopped();
  });

  it("Telegram stops at once, while an answer to an earlier order hangs", async () => {
    await only("telegram");
    const id = await held();
    // An id that no action has.
    const other = `${id.slice(0, -1)}${id.endsWith("Z") ? "Y" : "Z"}`;
    chat.hang(/answerCallbackQuery$/);
    SERVICES.telegram.press(`deny:${other}`, "42");
    SERVICES.telegram.write("stop", "42");
    // The message that the action waits can come first.
    await chat.until(() =>
      JSON.stringify(chat.sent).includes("The kill switch is on. Stopped: 1."),
    );
    expect(await status(id)).toBe("cancelled");
  });

  it("wait longer each time, and follow no redirect with a token", async () => {
    await only("telegram");
    for (let i = 0; i < 40; i++) chat.next(/getUpdates$/, 307, {});
    // The poll that waits already ends with this one.
    SERVICES.telegram.write("hello", "42");
    const before = chat.polls();
    await chat.until(() => chat.polls() > before);
    await new Promise((resolve) => setTimeout(resolve, 600));
    // 20, 40, 80, 160, 320 ms.
    expect(chat.polls() - before).toBeLessThan(8);
    expect(chat.sent.map((s) => s.path)).not.toContain("/elsewhere");
    chat.forget();
    const from = chat.sent.length;
    SERVICES.telegram.write("hello", "42");
    await chat.request(SERVICES.telegram.message, from);
  });

  it("Telegram is not asked without a pause if it does not wait", async () => {
    await only("telegram");
    for (let i = 0; i < 40; i++)
      chat.next(/getUpdates$/, 200, { ok: true, result: [] });
    // The poll that waits already ends with this one.
    SERVICES.telegram.write("hello", "42");
    const before = chat.polls();
    await chat.until(() => chat.polls() > before);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(chat.polls() - before).toBeLessThan(3);
    chat.forget();
  });

  it("a socket that says nothing ends, and Slack's must be Slack's", async () => {
    await only("discord");
    chat.silence(true);
    const before = chat.connections();
    chat.drop(1001);
    await chat.until(() => chat.connections() >= before + 2);
    chat.silence(false);

    await only("slack");
    const slack = chat.connections();
    const from = chat.sent.length;
    const open = /apps\.connections\.open$/;
    const { port } = new URL(chat.hosts.slack);
    chat.next(open, 200, { ok: true, url: `ws://localhost:${port}/socket/x` });
    chat.drop(1001);
    await chat.until(
      () => chat.sent.slice(from).filter((s) => open.test(s.path)).length === 2,
    );
    await chat.until(() => chat.connections() > slack);
    expect(chat.connections()).toBe(slack + 1);
  });

  it("come back after they end, and when Discord does not answer", async () => {
    await only("discord");
    let before = chat.connections();
    chat.beat(30, false);
    chat.drop(4000);
    // The new one gets no answer to its heartbeat, so it ends too.
    await chat.until(() => chat.connections() >= before + 2);
    chat.beat(40_000);
    before = chat.connections();
    chat.drop(1001);
    await chat.until(() => chat.connections() > before);
    await chat.until(() => chat.frames.at(-1)?.op === 2);
    const from = chat.sent.length;
    await SERVICES.discord.write("hello", "777");
    await chat.request(SERVICES.discord.message, from);
  });

  it("Telegram does not repeat an order whose answer it could not take", async () => {
    await only("telegram");
    chat.next(SERVICES.telegram.message, 500, {});
    chat.next(/getUpdates$/, 502, "no JSON");
    SERVICES.telegram.write("stop", "42");
    await chat.until(() =>
      chat.sent.some((s) => SERVICES.telegram.message.test(s.path)),
    );
    await t.user("POST", "/kill-switch", { on: false });
    const from = chat.sent.length;
    SERVICES.telegram.write("hello", "42");
    const { body } = await chat.request(SERVICES.telegram.message, from);
    expect(body.text).toContain("Waiting for your approval: 0.");
  });

  it("tell you after a start what waits, in one message if it is much", async () => {
    await only("telegram");
    await held();
    for (let i = 0; i < 4; i++)
      await t.propose({ params: { to: `u${i}@example.com` } });
    using = undefined;
    const from = chat.sent.length;
    const messages = () =>
      chat.sent
        .slice(from)
        .filter((s) => SERVICES.telegram.message.test(s.path))
        .map((s) => s.body.text);
    await only("telegram", false);
    await chat.until(() =>
      messages().includes("5 new actions wait for your approval."),
    );
    const before = messages().length;
    await t.propose({ params: { to: "last@example.com" } });
    await chat.until(() => messages().length > before);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(messages()).toHaveLength(before + 1);
    expect(messages().at(-1)).toContain("Waits for your approval: gmail.send");
  });

  it("never put a token in the log", () => {
    const all = logged.join("");
    expect(all).toContain("chat_down");
    expect(all).toContain('"service":"telegram"');
    // The name of an error, never its text.
    expect(all).toMatch(/"reason":"(ZodError|TypeError)"/);
    for (const secret of SECRETS) expect(all).not.toContain(secret);
  });
});
