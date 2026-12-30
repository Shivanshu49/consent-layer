import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { expect } from "@playwright/test";
import {
  approver,
  auditOf,
  clearHeld,
  confirmDelayPolicy,
  phoneLink,
  proposeHeld,
  test,
} from "./helpers";

/**
 * The built mobile app on an Android emulator, against the real API through the real web app: its
 * secure storage, its fingerprint reader and its lock screen. `.github/workflows/mobile.yml` builds
 * the app, starts the emulator, and sets E2E_ANDROID.
 */
test.skip(process.env.E2E_ANDROID !== "1", "needs the emulator of mobile.yml");
test.setTimeout(10 * 60_000);

const APP = "dev.consentlayer.app";
const PIN = "1111";
const adb = (...args: string[]) =>
  execFileSync("adb", args, { encoding: "utf8", timeout: 60_000 });
const shell = (line: string) => adb("shell", line);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const finger = (id: number) => adb("emu", "finger", "touch", String(id));

interface Node {
  text: string;
  x: number;
  y: number;
}
/** Every text on the screen and its middle. An animation makes one dump fail, so ask again. */
function screen(): Node[] {
  let xml: string;
  try {
    // It says that it worked, also when it wrote nothing. The file before must not count again.
    xml = shell("rm -f /sdcard/ui.xml; uiautomator dump /sdcard/ui.xml >/dev/null; cat /sdcard/ui.xml"); // prettier-ignore
  } catch {
    return [];
  }
  return [...xml.matchAll(/<node [^>]*>/g)].flatMap(([node]) => {
    const get = (name: string) =>
      new RegExp(` ${name}="([^"]*)"`).exec(node)?.[1] ?? "";
    const at = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(get("bounds"));
    const [x1, y1, x2, y2] = (at?.slice(1) ?? []).map(Number);
    return [get("text"), get("content-desc")]
      .filter(Boolean)
      .map((text) => ({ text, x: (x1! + x2!) / 2, y: (y1! + y2!) / 2 }));
  });
}
async function see(what: RegExp, ms = 60_000): Promise<Node> {
  const end = Date.now() + ms;
  for (;;) {
    const nodes = screen();
    // The last one: a button can have the words of the title above it.
    const found = nodes.findLast(({ text }) => what.test(text));
    if (found) return found;
    if (Date.now() > end)
      throw new Error(
        `${what} is not on the screen:\n${nodes.map((n) => n.text).join("\n")}`,
      );
    await sleep(500);
  }
}
const tap = async (what: RegExp) => {
  const { x, y } = await see(what);
  shell(`input tap ${x} ${y}`);
};
/**
 * In short pieces. All keys of one `input text` have the time of its start, and Android drops a key
 * that is 10 seconds old. On a slow runner that was the end of a long text.
 */
const type = (text: string) => {
  for (const piece of text.match(/.{1,8}/g) ?? [])
    shell(`input text '${piece}'`);
};
/** For the eye: the workflow keeps these for three days. */
function shot(name: string) {
  mkdirSync("test-results/android", { recursive: true });
  const png = execFileSync("adb", ["exec-out", "screencap", "-p"], {
    maxBuffer: 20_000_000,
  });
  writeFileSync(`test-results/android/${name}.png`, png);
}
const open = () => shell(`am start -W -n ${APP}/.MainActivity`);
const status = async (id: string) =>
  ((await approver("GET", `/actions/${id}`)).body as { status: string }).status;

/** A PIN and one finger, as a person adds them: the settings differ between Android versions. */
async function addFinger() {
  shell(`locksettings set-pin ${PIN}`);
  shell("am start -a android.settings.FINGERPRINT_ENROLL");
  const enrolled = () => /"count":[1-9]/.test(shell("dumpsys fingerprint"));
  for (let i = 0; i < 80 && !enrolled(); i++) {
    const nodes = screen();
    const button = nodes.find(({ text }) =>
      /^(more|i agree|agree|next|start|continue)$/i.test(text),
    );
    if (nodes.some(({ text }) => /(re-?enter|enter|confirm).*pin/i.test(text)))
      shell(`input text ${PIN} && input keyevent 66`);
    else if (button) shell(`input tap ${button.x} ${button.y}`);
    else finger(1);
    await sleep(700);
  }
  if (!enrolled())
    throw new Error(
      `No finger was added:\n${screen()
        .map((n) => n.text)
        .join("\n")}\n${shell("dumpsys fingerprint").slice(0, 2000)}`,
    );
  shell("input keyevent 3");
}

/**
 * Between the phone and the web app. Android keeps a `Secure` cookie only from an https address,
 * which the one of a real phone always is, and this test has no certificate. So on the way to the
 * phone the cookies get other names, and on the way back their own ones.
 */
const withoutHttps = (port: string) =>
  createServer((req, res) => {
    const headers = { ...req.headers };
    if (headers.cookie)
      headers.cookie = headers.cookie.replaceAll("plain-", "__Secure-");
    const { url: path, method } = req;
    const to = request(
      { host: "127.0.0.1", port, path, method, headers },
      (from) => {
        const back = { ...from.headers };
        if (back["set-cookie"])
          back["set-cookie"] = back["set-cookie"].map((it) =>
            it.replace("__Secure-", "plain-").replace(/; *secure/i, ""),
          );
        res.writeHead(from.statusCode!, back);
        from.pipe(res);
      },
    );
    to.on("error", () => res.destroy());
    req.pipe(to);
  });

test("on a phone, nothing is approved without the finger", async () => {
  const port = process.env.E2E_WEB_PORT!;
  const server = withoutHttps(port).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port: here } = server.address() as AddressInfo;
  adb("reverse", `tcp:${port}`, `tcp:${here}`);
  await clearHeld();
  await confirmDelayPolicy();

  // Without a fingerprint, the app does not even pair.
  open();
  await see(/^Add a fingerprint or a face first$/);
  shot("1-no-finger");
  await addFinger();
  shell(`am force-stop ${APP}`);
  open();

  const { id: enrolment, url } = await phoneLink();
  await tap(/^Pairing link$/);
  type(url);
  await see(new RegExp(`${url.split("#")[1]}$`));
  shell("input keyevent 66");
  await tap(/^Pair this phone$/);
  await see(new RegExp(`^Pair with localhost:${port}$`));
  finger(1);
  const { text: code } = await see(/^[0-9A-Z]{4} [0-9A-Z]{4}$/);
  shot("2-code");
  const activated = await approver("POST", `/enrollments/${enrolment}/activate`, { pairing_code: code }); // prettier-ignore
  expect(activated).toMatchObject({
    status: 200,
    body: { channel: "phone", provider: "Consent Layer app" },
  });
  await tap(/^I typed the code$/);
  await tap(/^Sign in$/);
  await see(/^Open Consent Layer$/);
  finger(1);
  await see(/^Nothing waits for you/);

  const id = await proposeHeld({ agent: "android" });
  await see(/^mail\.send$/);
  shot("3-inbox");
  await tap(/^mail\.send$/);
  await see(/^Approve$/);
  shot("4-action");
  await tap(/^Approve$/);
  await see(/^Approve mail\.send$/);
  // Another person's finger.
  finger(2);
  await sleep(2000);
  expect(await status(id)).toBe("pending_approval");
  // Your phone gets locked while it asks, and is woken again.
  shell("input keyevent 223");
  await sleep(1000);
  shell("input keyevent 224");
  await sleep(2000);
  expect(await status(id)).toBe("pending_approval");
  shell("wm dismiss-keyguard");
  await sleep(1000);
  shell(`input text ${PIN} && input keyevent 66`);
  open();
  // The refusal is above the buttons now, so they are further down.
  await see(/^Not approved\./);
  shot("5-refused");
  shell("input swipe 540 1600 540 800 500");
  await tap(/^Approve$/);
  await see(/^Approve mail\.send$/);
  expect(await status(id)).toBe("pending_approval");
  finger(1);
  await see(/^Approved\. It runs now\.$/);
  expect(await status(id)).toBe("executing");
  expect((await auditOf("android")).map((e) => e.payload)).toContainEqual(
    expect.objectContaining({ to: "approved", via: "passkey" }),
  );

  await tap(/^Stop everything$/);
  await see(/^Everything is stopped$/);
  shot("6-stopped");
  await tap(/^Turn off$/);
  await see(/^Turn the kill switch off$/);
  const on = async () =>
    ((await approver("GET", "/kill-switch")).body as { kill_switch: boolean })
      .kill_switch;
  expect(await on()).toBe(true);
  finger(1);
  await see(/^Agents can ask$/);
  expect(await on()).toBe(false);
  await tap(/^Today$/);
  await see(/^The last 24 hours$/);
  await sleep(1000);
  shell("cmd uimode night yes");
  await sleep(1000);
  shot("7-today-dark");
});
