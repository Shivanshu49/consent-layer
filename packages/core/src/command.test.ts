import { describe, expect, it } from "vitest";
import { consentCommand, installedCommand } from "./command.js";

describe("consentCommand", () => {
  it("is the repo's script in a checkout", () => {
    expect(consentCommand("approve X")).toBe("pnpm consent:approve X");
    expect(consentCommand("setup --rotate approver.pub")).toBe(
      "pnpm consent:setup --rotate approver.pub",
    );
    expect(consentCommand("up")).toBe("pnpm infra:up");
    expect(consentCommand("down")).toBe("pnpm infra:down");
  });

  it("is the installed file from the npm package, ready to paste into a shell", () => {
    const from = (env: NodeJS.ProcessEnv, home: string) =>
      consentCommand("approve X", { packaged: true, env, home });
    expect(from({}, "/home/me")).toBe(
      "~/.config/consent-layer/bin/consent-layer approve X",
    );
    expect(from({ XDG_CONFIG_HOME: "/srv/conf" }, "/home/me")).toBe(
      "/srv/conf/consent-layer/bin/consent-layer approve X",
    );
    expect(from({ XDG_CONFIG_HOME: "/srv/it's mine" }, "/home/me")).toBe(
      "'/srv/it'\\''s mine/consent-layer/bin/consent-layer' approve X",
    );
    expect(from({ XDG_CONFIG_HOME: "/home/me/a b" }, "/home/me")).toBe(
      "'/home/me/a b/consent-layer/bin/consent-layer' approve X",
    );
    // A folder beside the home directory is not in it.
    expect(from({ XDG_CONFIG_HOME: "/home/me2" }, "/home/me")).toBe(
      "/home/me2/consent-layer/bin/consent-layer approve X",
    );
  });
});

it("the installed command is in the key directory", () => {
  expect(installedCommand({}, "/home/me")).toBe(
    "/home/me/.config/consent-layer/bin/consent-layer",
  );
});
