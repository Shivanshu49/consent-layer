import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  applySettings,
  readSettings,
  settingsFile,
  writeSettings,
  type Settings,
} from "./settings.js";

let home: string;
const good: Settings = {
  version: 1,
  engine: "podman",
  api_port: 3101,
  web_origins: ["http://localhost:3100"],
  files: { CONSENT_DATA_KEY_FILE: "/keys/data.key" },
};
const put = (value: unknown, mode = 0o600) => {
  const path = settingsFile({}, home);
  rmSync(path, { force: true });
  writeFileSync(
    path,
    typeof value === "string" ? value : JSON.stringify(value),
  );
  chmodSync(path, mode);
};
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cl-settings-"));
  mkdirSync(join(home, ".config", "consent-layer"), {
    recursive: true,
    mode: 0o700,
  });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

it("writes and reads back, chmod 600", () => {
  expect(readSettings({}, home)).toBeUndefined();
  writeSettings({}, home, good);
  expect(readSettings({}, home)).toEqual(good);
  if (process.platform !== "win32")
    expect(statSync(settingsFile({}, home)).mode & 0o777).toBe(0o600);
});

it("refuses every value that up does not write", () => {
  for (const [value, says] of [
    [{ ...good, image: "evil.example/api" }, /image/],
    [{ ...good, images: { api: "evil.example/api" } }, /images/],
    [{ ...good, name: "consent-layer" }, /name/],
    [{ ...good, network: "host" }, /network/],
    [{ ...good, version: 2 }, /version/],
    [{ ...good, engine: "nerdctl" }, /engine/],
    [{ ...good, api_port: "3001" }, /api_port/],
    [{ ...good, api_port: 0 }, /api_port/],
    [{ ...good, web_origins: [] }, /web_origins/],
    [{ ...good, web_origins: ["http://192.168.1.2:3000"] }, /web_origins/],
    [{ ...good, files: { PATH: "/x" } }, /files/],
    [{ ...good, files: { CONSENT_DATA_KEY_FILE: "data.key" } }, /files/],
    [{ ...good, creating_database: "x" }, /creating_database/],
    ['{"__proto__": {}}', /settings\.json|JSON/],
    ["{", /not valid JSON/],
    ["[]", /settings\.json/],
  ] as const) {
    put(value);
    expect(() => readSettings({}, home), JSON.stringify(value)).toThrow(says);
  }
});

it.skipIf(process.platform === "win32")(
  "is read like a key file: others may not read or write it",
  () => {
    put(good, 0o640);
    expect(() => readSettings({}, home)).toThrow("chmod 600");
    rmSync(settingsFile({}, home));
    mkdirSync(settingsFile({}, home));
    expect(() => readSettings({}, home)).toThrow("not a regular file");
  },
);

it("fills in only what you did not set", () => {
  writeSettings({}, home, good);
  const env: NodeJS.ProcessEnv = {};
  applySettings(env, home);
  expect(env).toEqual({
    API_PORT: "3101",
    CONSENT_WEB_ORIGINS: "http://localhost:3100",
    CONSENT_DATA_KEY_FILE: "/keys/data.key",
  });
  const own = { API_PORT: "4000", CONSENT_DATA_KEY_FILE: "/mine" };
  applySettings(own, home);
  expect(own).toMatchObject({
    API_PORT: "4000",
    CONSENT_DATA_KEY_FILE: "/mine",
  });
  const url: NodeJS.ProcessEnv = { CONSENT_API_URL: "http://127.0.0.1:5000" };
  applySettings(url, home);
  expect(url.API_PORT).toBeUndefined();
});
