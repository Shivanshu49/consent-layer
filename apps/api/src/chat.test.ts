import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadChat } from "./chat-config.js";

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
