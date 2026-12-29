import { afterEach, expect, it, vi } from "vitest";
import { command, commandPrefix, page } from "./command";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("names the checkout's command, and the installed one in our image", () => {
  expect(command("approve X")).toBe("pnpm consent:approve X");
  vi.stubEnv("CONSENT_CONTAINER", "1");
  expect(command("approve X")).toBe(
    "~/.config/consent-layer/bin/consent-layer approve X",
  );
});

it("in the browser says what the page was sent with", () => {
  const prefix = commandPrefix({ NODE_ENV: "test", CONSENT_CONTAINER: "1" });
  vi.stubGlobal("window", {});
  vi.stubGlobal("document", {
    documentElement: { dataset: { commandPrefix: prefix } },
  });
  expect(command("enroll --phone")).toBe(
    "~/.config/consent-layer/bin/consent-layer enroll --phone",
  );
});

it("in the mobile app says what the app set", () => {
  const { prefix } = page;
  vi.stubGlobal("window", {});
  page.prefix = () => "pnpm consent:";
  try {
    expect(command("enroll --phone")).toBe("pnpm consent:enroll --phone");
  } finally {
    page.prefix = prefix;
  }
});
