import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ProposeRequest,
  TRUST_APPROVALS,
  TRUST_WIDE_APPROVALS,
  type TrustView,
} from "@consent-layer/core";
import { ulid } from "ulid";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { GATEWAY, type TestApi, startTestApi } from "../test/harness.js";
import type { modelInput } from "./trust-model.js";

const directory = join(
  mkdtempSync(join(tmpdir(), "consent-m-")),
  "consent-layer",
);
mkdirSync(directory, { mode: 0o700 });
const socket = join(directory, "trust-model.sock");

let t: TestApi;
beforeAll(async () => {
  t = await startTestApi({ env: { trustModelSocket: socket } });
});
afterAll(() => t.close());
let tool_hash: string;
const fresh = async () => {
  await t.reset();
  await t.rules({ policies: [], limits: [] });
  ({ tool_hash } = await t.define());
};
beforeEach(fresh);

const MINE = ["example.com"];
const COLLEAGUES = ["ann", "bob", "cy", "dee", "eli"].map(
  (name) => `${name}@example.com`,
);
const send = (to: string, over: Partial<ProposeRequest> = {}) =>
  t.proposeRaw({
    ...{ my_domains: MINE, tool_hash, ...over },
    params: { to, subject: ulid(), body: "Hi", ...over.params },
  });
const list = async () => (await t.user("GET", "/trust")).body as TrustView[];
/** Approves calls to one colleague after the other, and gives the last offer. */
async function approve(times: number, people = COLLEAGUES) {
  let offer: string | undefined;
  for (let i = 0; i < times; i += 1) {
    const asked = await send(people[i % people.length]!);
    expect(asked.status).toBe("pending_approval");
    const reply = await t.approve(asked.id);
    expect(reply.status).toBe(200);
    offer = (reply.body as { trust_offer?: string }).trust_offer ?? offer;
  }
  return offer;
}
async function confirm(id: string | undefined) {
  const it = (await list()).find((row) => row.id === id)!;
  const { content_hash } = it;
  const reply = await t.user("POST", `/trust/${id}/confirm`, { content_hash });
  expect(reply.status).toBe(200);
  return it;
}
const confirmWide = async () => confirm(await approve(TRUST_WIDE_APPROVALS));

describe("anybody at your domain, with a model that a test controls", () => {
  type Input = ReturnType<typeof modelInput>;
  const SURE = { p_approve: 0.97, uncertainty: 0.5 };
  let server: Server | undefined;
  let asked: Input[];
  let answer: () => Promise<object> | object;
  const stop = () => {
    server?.closeAllConnections();
    server?.close();
    server = undefined;
    rmSync(socket, { force: true });
  };
  beforeEach(async () => {
    asked = [];
    answer = () => SURE;
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (part) => (body += String(part)));
      req.on("end", () => {
        asked.push(JSON.parse(body) as Input);
        void Promise.resolve(answer()).then((it) =>
          res.end(JSON.stringify(it)),
        );
      });
    });
    const before = process.umask(0o177);
    await new Promise<void>((done) => server!.listen(socket, done));
    process.umask(before);
  });
  afterEach(stop);

  it("is offered after ten approvals for three people, and only while the model runs", async () => {
    expect(await approve(TRUST_WIDE_APPROVALS - 1)).toBeUndefined();
    const offer = await approve(1);
    expect(await list()).toEqual([
      expect.objectContaining({
        id: offer,
        targets: ["anybody at example.com"],
        approvals: TRUST_WIDE_APPROVALS,
      }),
    ]);
    // An offer changes nothing, and nobody asks the model yet.
    expect((await send("new@example.com")).decision).toBe("ASK");
    expect(asked).toEqual([]);
    await fresh();
    const two = COLLEAGUES.slice(0, 2);
    await approve(TRUST_WIDE_APPROVALS, two);
    expect((await list()).flatMap((it) => it.targets).sort()).toEqual(two);
    // Two people together are not a third one.
    await fresh();
    const both = [...two, two.join(", ")];
    expect(await approve(TRUST_WIDE_APPROVALS - 1, both)).toBeUndefined();
    expect(await approve(3, [both[2]!])).toBeTruthy();
    expect((await list()).flatMap((it) => it.targets).sort()).toEqual(two);
    await fresh();
    stop();
    expect(await approve(TRUST_WIDE_APPROVALS)).toBeUndefined();
    expect(await list()).toEqual([]);
  });

  it("delays a call to a new colleague only while the model is sure, and says why", async () => {
    await confirmWide();
    const staged = await send("new@example.com");
    expect(staged).toMatchObject({
      ...{ decision: "DELAY", rule_id: "trust_model", status: "staged" },
      reason: expect.stringMatching(
        /^Runs after an undo window: you approved such calls 10 times, and confirmed on [\d-]{10} that they need no question\. The trust model is 97% sure that you would approve this one\.$/,
      ) as string,
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.history).toHaveLength(TRUST_WIDE_APPROVALS);
    expect(asked[0]!.history.every((it) => it.approved)).toBe(true);
    expect(asked[0]!.call).toMatchObject({
      ...{ same_tool: true, known_target: 0, own_domain: true },
    });
    // It got no name, no address and no text.
    expect(JSON.stringify(asked)).not.toMatch(/example|new@|send_email|test-/);

    for (const unsure of [
      { p_approve: 0.95, uncertainty: 0.5 },
      { p_approve: 0.99, uncertainty: 1.6 },
      { p_approve: 0.99 },
      { ...SURE, decision: "ALLOW" },
    ]) {
      answer = () => unsure;
      expect((await send("new@example.com")).decision).toBe("ASK");
    }
    answer = () => new Promise(() => undefined);
    expect((await send("new@example.com")).decision).toBe("ASK");
    stop();
    expect((await send("new@example.com")).decision).toBe("ASK");
  });

  it("never counts for anything else, however sure the model is", async () => {
    await confirmWide();
    const others: [string, string, Partial<ProposeRequest>][] = [
      ["another domain", "sam@example.org", {}],
      ["one more in another domain", "ann@example.com, sam@example.org", {}],
      ["no definition", "new@example.com", { tool_hash: undefined }],
      ["a mail relay", "sam%evil.example@example.com", {}],
      ["a hidden copy", "ann@example.com", { params: { bcc: "x@evil.example" } }],
      ["one more parameter", "ann@example.com", { params: { attachments: ["/a"] } }],
      ["a domain that is not yours any more", "new@example.com", { my_domains: [] }],
      ["untrusted content", "new@example.com", { provenance: "untrusted_content" }],
      ["another agent", "new@example.com", { agent: "cursor" }],
      ["another tool", "new@example.com", { tool: "send_other" }],
    ]; // prettier-ignore
    for (const [name, to, over] of others)
      expect((await send(to, over)).decision, name).not.toBe("DELAY");
    await t.rules({
      ...{ limits: [], policies: [{ id: "no-new", effect: "deny" as const, action: "*", when: [{ param: "to", op: "contains" as const, value: "new@" }] }] },
    }); // prettier-ignore
    expect((await send("new@example.com")).decision).toBe("DENY");
  });

  it("a trust that ends while the model thinks does not count", async () => {
    const { id } = await confirmWide();
    answer = async () => {
      expect((await t.user("POST", `/trust/${id}/reset`)).status).toBe(200);
      return SURE;
    };
    expect((await send("new@example.com")).decision).toBe("ASK");
    expect(asked).toHaveLength(1);
  });

  it("ends when you deny or cancel one call, with all that waits because of it", async () => {
    for (const how of ["deny", "cancel"] as const) {
      await fresh();
      await confirmWide();
      const [one, two] = [
        await send("new@example.com"),
        await send("other@example.com"),
      ];
      expect([one.status, two.status]).toEqual(["staged", "staged"]);
      answer = () => ({ p_approve: 0.5, uncertainty: 1 });
      const third = how === "deny" ? await send("eve@example.com") : one;
      answer = () => SURE;
      expect((await t.user("POST", `/actions/${third.id}/${how}`)).status).toBe(
        200,
      );
      expect((await t.get(two.id)).status).toBe("cancelled");
      expect((await send("new@example.com")).decision).toBe("ASK");
      expect(await list()).toEqual([]);
    }
  });

  it("the narrow one and the wide one end together, but only the wide one alone", async () => {
    await confirm(await approve(TRUST_APPROVALS, ["ann@example.com"]));
    const { id } = await confirmWide2();
    const [ann, other] = [
      await send("ann@example.com"),
      await send("new@example.com"),
    ];
    expect([ann.rule_id, other.rule_id]).toEqual(["trust", "trust_model"]);
    expect((await t.user("POST", `/trust/${id}/reset`)).body).toMatchObject({
      cancelled: 1,
    });
    expect((await t.get(ann.id)).status).toBe("staged");
    expect((await t.get(other.id)).status).toBe("cancelled");

    await confirmWide2();
    expect((await send("new@example.com")).rule_id).toBe("trust_model");
    const narrow = (await list()).find(
      (it) => it.targets[0] === "ann@example.com",
    )!;
    // "Ask me again about Ann" must not be answered by "anybody at example.com".
    const reply = await t.user("POST", `/trust/${narrow.id}/reset`);
    expect(reply.body).toMatchObject({ cancelled: 2 });
    expect((await send("ann@example.com")).decision).toBe("ASK");
    expect((await list()).filter((it) => it.confirmed_at)).toEqual([]);
  });
  /** Ann's calls do not ask any more. */
  const confirmWide2 = async () =>
    confirm(await approve(TRUST_WIDE_APPROVALS, COLLEAGUES.slice(1)));

  it("does not learn from what you erased", async () => {
    await confirmWide();
    for (const id of await t.claimAll())
      await t.call("POST", `/actions/${id}/result`, {
        ...{ gateway_id: GATEWAY, status: "done" },
      });
    t.clock.advance(1);
    const reply = await t.user("POST", "/data/erase", { before: "now" });
    expect(reply.status).toBe(200);
    await send("new@example.com");
    expect(asked.at(-1)!.history).toEqual([]);
  });
});

describe("with the real model (apps/trust-ml)", () => {
  it("needs many approvals, and asks again after one denial", async () => {
    const project = join(import.meta.dirname, "../../trust-ml");
    const model = spawn(
      "uv",
      ["run", "--locked", "--no-dev", "--project", project, "consent-trust-model"],
      {
        env: { ...process.env, XDG_CONFIG_HOME: join(directory, "..") },
        stdio: "inherit",
      },
    ); // prettier-ignore
    try {
      await expect
        .poll(() => existsSync(socket), { timeout: 60_000 })
        .toBe(true);
      await confirmWide();
      // Ten approvals are enough for the offer, and not for the model.
      let approvals = 0;
      let staged = await send("new-0@example.com");
      while (staged.decision === "ASK" && approvals < 40) {
        expect((await t.approve(staged.id)).status).toBe(200);
        approvals += 1;
        staged = await send(`new-${approvals}@example.com`);
      }
      expect(approvals).toBeGreaterThan(5);
      expect(staged).toMatchObject({
        ...{ decision: "DELAY", rule_id: "trust_model" },
        reason: expect.stringMatching(
          /The trust model is 9[5-9]% sure that you would approve this one\.$/,
        ) as string,
      });
      // One denial of another kind of call: your trust stays, but the model is not sure any more.
      const other = await send("x@example.org");
      expect((await t.user("POST", `/actions/${other.id}/deny`)).status).toBe(
        200,
      );
      expect((await send("second@example.com")).decision).toBe("ASK");
      expect((await t.get(staged.id)).status).toBe("staged");
    } finally {
      const ended = new Promise((done) => model.once("exit", done));
      model.kill("SIGTERM");
      await ended;
    }
    expect(existsSync(socket)).toBe(false);
  }, 90_000);
});
