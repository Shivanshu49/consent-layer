import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadChat } from "./chat-config.js";
import { Chat } from "./chat.js";
import type { Db } from "./db.js";

const TELEGRAM = { token: `123:${"a".repeat(35)}`, user: "42" };
const SLACK = { bot_token: "xoxb-1", app_token: "xapp-1", user: "U0123456" };
const DISCORD = { token: "d".repeat(60), user: "123456789012345678" };

function load(content: unknown, mode = 0o600) {
  const home = mkdtempSync(join(tmpdir(), "consent-chat-"));
  const env = { XDG_CONFIG_HOME: home };
  if (content === undefined) return loadChat(env, home);
  const dir = join(home, "consent-layer");
  mkdirSync(dir);
  const file = join(dir, "chat.json");
  writeFileSync(
    file,
    typeof content === "string" ? content : JSON.stringify(content),
  );
  chmodSync(file, mode);
  return loadChat(env, home);
}

describe("chat.json", () => {
  it("is optional, and holds one user for each service", () => {
    expect(load(undefined)).toBeUndefined();
    const all = { telegram: TELEGRAM, slack: SLACK, discord: DISCORD };
    expect(load(all)).toEqual(all);
  });

  it("must be private", () => {
    expect(() => load({ telegram: TELEGRAM }, 0o644)).toThrow("chmod 600");
  });

  it.each([
    ["{ secret-token", "is not JSON"],
    [{ telegram: { ...TELEGRAM, token: "secret-token" } }, "telegram.token"],
    [{ telegram: { ...TELEGRAM, user: "@secret-token" } }, "telegram.user"],
    // A Discord id as a number loses its last digits.
    [{ discord: { ...DISCORD, user: 1 } }, "discord.user"],
    [{ slack: { ...SLACK, app_token: "xoxb-secret-token" } }, "slack.app_token"], // prettier-ignore
    [{ telegram: { ...TELEGRAM, "secret-token": 1 } }, "telegram has a field"],
    [{ "secret-token": 1 }, "the file has a field"],
  ])("names what is wrong and never its value: %j", (content, says) => {
    let message = "";
    try {
      load(content);
    } catch (err) {
      ({ message } = err as Error);
    }
    expect(message).toContain(says);
    expect(message).not.toContain("secret-token");
  });
});

describe("a chat that does not work", () => {
  const hosts = {
    telegram: "http://127.0.0.1:1",
    slack: "http://127.0.0.1:1",
    slackSocket: /^$/,
    discord: "http://127.0.0.1:1",
    discordSocket: "ws://127.0.0.1:1",
    helloMs: 50,
  };
  const broken = () => {
    throw new TypeError("no database for secret-token");
  };
  const make = (select: () => never = broken) =>
    new Chat(
      { select } as unknown as Db,
      { deny: broken, setKillSwitch: broken },
      { telegram: TELEGRAM },
      [],
      { hosts, windowMs: 5, waitMs: 1 },
    );

  it("never says that it did something", async () => {
    const chat = make();
    const bot = chat["bots"][0]!;
    for (const order of ["stop", "status", { deny: "x" }] as const)
      expect((await chat["answer"](bot, "42", order))?.text).toMatch(
        /^That did not work\. In the terminal: /,
      );
  });

  it("asks the database again, and keeps few messages", async () => {
    const select = vi.fn(broken);
    const chat = make(select);
    const warn = vi.spyOn(chat["log"], "warn").mockImplementation(() => {});
    chat.notify();
    await vi.waitFor(() => expect(select.mock.calls.length).toBeGreaterThan(2));
    expect(warn).toHaveBeenCalledWith({
      event: "chat_failed",
      reason: "TypeError",
    });
    chat["bots"][0]!.send = () => new Promise(() => undefined);
    warn.mockClear();
    for (let i = 0; i < 12; i++) chat["sendAll"]({ text: "x" });
    expect(
      warn.mock.calls.filter(([line]) =>
        JSON.stringify(line).includes("too many wait"),
      ),
    ).toHaveLength(2);
    chat.close();
  });
});
