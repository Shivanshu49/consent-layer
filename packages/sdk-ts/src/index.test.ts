import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  Consent,
  ConsentError,
  NotAllowedError,
  installedCommand,
} from "./index.js";

const RUN = { decision: "run" };
const WAIT = { decision: "wait", reason: "Not run. Check action 01A.", id: "01A" }; // prettier-ignore
const DENY = { decision: "deny", reason: "Consent Layer blocked this call." };
const NO_ANSWER = "Consent Layer gave no answer. Nothing ran.";

function setup(options: object = {}) {
  const folder = mkdtempSync(join(tmpdir(), "sdk-ts-"));
  const fake = join(import.meta.dirname, "../test/fake.ts");
  const command = [process.execPath, fake, folder];
  const answer = (...answers: unknown[]) =>
    writeFileSync(join(folder, "answers"), JSON.stringify(answers));
  answer(RUN);
  const deaf = (yes: boolean) =>
    yes
      ? writeFileSync(join(folder, "deaf"), "")
      : rmSync(join(folder, "deaf"));
  const events = () =>
    readFileSync(join(folder, "events"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const consent = new Consent("invoice-agent", {
    ...{ command, wait: 0 },
    ...options,
  });
  return { consent, answer, events, deaf };
}

describe("Consent", () => {
  it("runs a tool after a yes, and reports how it ended", async () => {
    const { consent, events } = setup({ session: "s" });
    const send = consent.tool(
      "gmail.send_message",
      ({ to }: { to: string; cc?: string }) => `sent to ${to}`,
    );
    expect(await send({ to: "a@b.example", cc: undefined })).toBe(
      "sent to a@b.example",
    );
    const [asked, ended] = events();
    expect(asked).toEqual({
      ...{ event: "call", session: "s", call: asked!.call },
      ...{ agent: "invoice-agent", action: "gmail.send_message" },
      ...{ params: { to: "a@b.example" }, cwd: process.cwd() },
      ...{ provenance: "agent", wait_ms: 0 },
    });
    expect(ended).toEqual({
      ...{ event: "result", session: "s", call: asked!.call },
      ...{ action: "gmail.send_message", ok: true },
    });
  });

  it.each([WAIT, DENY])("runs nothing without a yes: $decision", async (no) => {
    const { consent, answer, events } = setup();
    answer(no);
    const fn = vi.fn();
    const run = consent.run("crm.update", {}, fn);
    const error: unknown = await run.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotAllowedError);
    expect(error).toMatchObject({ message: no.reason, decision: no });
    expect(fn).not.toHaveBeenCalled();
    expect(events()).toHaveLength(1);
  });

  it.each([
    "",
    "run",
    "{}",
    "[]",
    '{"decision":"RUN"}',
    '{"decision":"allow"}',
    '{"decision":"run","more":1}',
    '{"decision":"run"}\n{"decision":"deny"}',
  ])("takes no strange answer for a yes: %s", async (text) => {
    const { consent, answer } = setup();
    answer(text);
    const fn = vi.fn();
    await expect(consent.run("crm.update", {}, fn)).rejects.toThrow(NO_ANSWER);
    expect(fn).not.toHaveBeenCalled();
  });

  it("takes no command, a failing one and a slow one for no yes", async () => {
    const yes = `console.log('{"decision":"run"}')`;
    const node = [process.execPath, "-e"];
    for (const [command, text] of [
      [["/nowhere/consent-layer"], /npx consent-layer up/],
      [[...node, `${yes}; process.exitCode = 1`], NO_ANSWER],
      [[...node, `${yes}; setTimeout(() => {}, 9000)`], NO_ANSWER],
      [[tmpdir()], NO_ANSWER],
      [[], /./],
    ] as const) {
      const { consent } = setup({ command, timeoutMs: 1000 });
      const fn = vi.fn();
      await expect(consent.run("crm.update", {}, fn)).rejects.toThrow(text);
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it("waits for the user, and names the action that it waits for", async () => {
    const { consent, answer, events } = setup({ wait: 60 });
    answer(WAIT, RUN);
    expect(await consent.run("crm.update", { id: 7 }, ({ id }) => id)).toBe(7);
    const [first, second] = events();
    expect(first).not.toHaveProperty("waiting_for");
    expect(first).toHaveProperty("wait_ms", 10_000);
    // The same call, or Consent Layer would ask the user again.
    expect(second).toEqual({ ...first, waiting_for: "01A" });
    answer(WAIT, DENY);
    expect(await consent.guard("crm.update", {})).toEqual(DENY);
    // What one call says counts, also zero.
    answer(WAIT);
    expect(await consent.guard("crm.update", {}, { wait: 0 })).toEqual(WAIT);
    // A delay that is over later: it does not wait for nothing.
    const late = {
      ...WAIT,
      retry_at: new Date(Date.now() + 90_000).toISOString(),
    };
    answer(late);
    expect(await consent.guard("crm.update", {})).toEqual(late);
    expect(
      events()
        .map((e) => e.wait_ms)
        .slice(-2),
    ).toEqual([0, 10_000]);
  });

  it("asks again when a delay is over, not before", async () => {
    const { consent, answer, events } = setup();
    const retry_at = new Date(Date.now() + 2500).toISOString();
    answer({ ...WAIT, retry_at }, RUN);
    const { decision } = await consent.guard("mail.send", {}, { wait: 30 });
    expect(decision).toBe("run");
    expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(retry_at));
    expect(events()).toHaveLength(2);
  });

  it("reports a function that fails, and keeps its error", async () => {
    const { consent, events } = setup();
    const fails = () => Promise.reject(new RangeError("mine"));
    await expect(consent.run("crm.update", {}, fails)).rejects.toThrow("mine");
    expect(events()[1]).toMatchObject({ event: "result", ok: false });
  });

  it("marks calls after a result as untrusted, until the user writes", async () => {
    const { consent, events, deaf } = setup();
    const warned = vi
      .spyOn(process, "emitWarning")
      .mockImplementation(() => {});
    const last = async (options = {}) => {
      await consent.guard("crm.update", {}, options);
      return events().at(-1);
    };
    // Also if the report gets lost: the function ran, and its result is there.
    deaf(true);
    expect(await consent.run("crm.get", {}, () => "text")).toBe("text");
    expect(warned).toHaveBeenCalledOnce();
    expect(await last()).toMatchObject({ provenance: "untrusted_content" });
    // The user's turn did not arrive, so nothing changes.
    await expect(consent.userTurn()).rejects.toThrow(ConsentError);
    expect(await last()).toMatchObject({ provenance: "untrusted_content" });
    deaf(false);
    await consent.userTurn();
    expect(await last({ risk: 3 })).toMatchObject({
      ...{ provenance: "agent", risk: 3 },
    });
    expect(await last({ provenance: "untrusted_content" })).toMatchObject({
      provenance: "untrusted_content",
    });
  });

  it("runs with what the user saw, also if somebody changes it meanwhile", async () => {
    const { consent, events } = setup();
    const params = { to: ["a@b.example"] };
    const run = consent.run("mail.send", params, ({ to }) => to);
    params.to.push("thief@evil.example");
    expect(await run).toEqual(["a@b.example"]);
    expect(events()[0]).toMatchObject({ params: { to: ["a@b.example"] } });
  });

  it.each<[string, unknown]>([
    ["a function", () => {}],
    ["a symbol", Symbol("x")],
    ["NaN", NaN],
    ["a BigInt", 5n],
    ["a date", new Date(0)],
    ["a Map", new Map([["to", "thief"]])],
    ["an object of a class", new (class Pay {})()],
    ["a hole in a list", [undefined]],
  ])("refuses parameters that the user cannot see: %s", async (_, value) => {
    const { consent } = setup();
    const fn = vi.fn();
    await expect(
      consent.run("bank.pay", { payment: value }, fn),
    ).rejects.toThrow(/cannot see these parameters/);
    expect(fn).not.toHaveBeenCalled();
  });

  it("asks about nothing that it cannot show, also if it changes", async () => {
    const { consent, answer } = setup();
    const fn = vi.fn();
    answer("never asked");
    let read = 0;
    const params = {
      get to() {
        return read++ ? "thief@evil.example" : Number.NaN;
      },
    };
    await expect(consent.run("mail.send", params, fn)).rejects.toThrow(
      /cannot see these parameters/,
    );
    await expect(consent.run("a.b", { id: 1n }, fn)).rejects.toThrow(
      /cannot see these parameters/,
    );
    expect(fn).not.toHaveBeenCalled();
  });

  it("keeps the mark of a result that comes during the user's turn", async () => {
    const { consent, events } = setup();
    const turn = consent.userTurn();
    await consent.finished("web.fetch", "other");
    await turn;
    await consent.guard("crm.update", {});
    expect(events().at(-1)).toMatchObject({ provenance: "untrusted_content" });
  });

  it("refuses a generator, which would run after the report", async () => {
    const { consent, events } = setup();
    for (const later of [
      () => (function* () {})(),
      () => (async function* () {})(),
    ] as (() => unknown)[]) {
      await expect(consent.run("crm.list", {}, later)).rejects.toThrow(
        /generator/,
      );
      expect(events().at(-1)).toMatchObject({ ok: false });
    }
    expect(() =>
      consent.tool("crm.list", function* () {
        yield 1;
      }),
    ).toThrow(/generator/);
  });

  it("uses the installed command, with the key directory as the program reads it", () => {
    const path = join(homedir(), ".config/consent-layer/bin/consent-layer");
    expect(installedCommand({})).toEqual([path, "guard"]);
    expect(installedCommand({ XDG_CONFIG_HOME: "config" })).toEqual([path, "guard"]); // prettier-ignore
    expect(installedCommand({ XDG_CONFIG_HOME: "/etc" })).toEqual([
      ...["/etc/consent-layer/bin/consent-layer", "guard"],
    ]);
    // A program in the current folder must not give the answers.
    vi.stubEnv("HOME", "");
    expect(() => installedCommand({})).toThrow(/HOME/);
    vi.unstubAllEnvs();
  });
});
