import { chmodSync, mkdtempSync } from "node:fs";
import { type RequestListener, type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Decided, askModel, modelInput } from "./trust-model.js";

const NOON = new Date(2026, 11, 28, 12);
const call: Decided = {
  ...{ agent: "claude", server: "gmail", tool: "send_message" },
  ...{ provenance: "agent", createdAt: NOON, approvedAt: null },
  ...{ trustKey: "sam", trustWideKey: "anybody" },
};
const approved = (over: Partial<Decided> = {}): Decided => ({
  ...{ ...call, approvedAt: NOON, ...over },
});

describe("modelInput", () => {
  it("gives numbers and flags, never a name, an address or a key", () => {
    const input = modelInput([approved(), approved({ trustKey: "eve" })], call);
    expect(input.call).toEqual({
      ...{ same_tool: true, same_agent: true, risk: 2, provenance: "agent" },
      ...{ known_target: 1, own_domain: true, hour: 12 },
      recent_approval_rate: 1,
    });
    expect(JSON.stringify(input)).not.toMatch(
      /"sam"|"eve"|claude|gmail|anybody/,
    );
  });

  it("describes each decision with what you knew then, not later", () => {
    const { history, call: now } = modelInput(
      [approved(), { ...call, trustKey: "eve" }, approved()],
      call,
    );
    expect(history.map((it) => it.approved)).toEqual([true, false, true]);
    expect(history.map((it) => it.known_target)).toEqual([0, 0, 1]);
    expect(history.map((it) => it.recent_approval_rate)).toEqual([
      null,
      1,
      0.5,
    ]);
    expect(now.known_target).toBe(2);
    expect(now.recent_approval_rate).toBeCloseTo(2 / 3);
  });

  it("knows what is the same: a tool of another server is another one", () => {
    const [server, tool, agent, elsewhere] = modelInput(
      [
        approved({ server: "other" }),
        approved({ tool: "other" }),
        approved({ agent: "other" }),
        approved({ trustWideKey: null }),
      ],
      call,
    ).history;
    expect(server?.same_tool).toBe(false);
    expect(tool?.same_tool).toBe(false);
    expect(agent).toMatchObject({ same_tool: true, same_agent: false });
    expect(elsewhere?.own_domain).toBe(false);
  });
});

describe("askModel", () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
  });
  async function model(answer: RequestListener, mode = 0o600) {
    const path = join(mkdtempSync(join(tmpdir(), "consent-model-")), "s.sock");
    server = createServer(answer);
    await new Promise<void>((done) => server!.listen(path, done));
    chmodSync(path, mode);
    return path;
  }
  const says =
    (body: unknown, status = 200): RequestListener =>
    (_, res) =>
      res.writeHead(status).end(JSON.stringify(body));
  const input = modelInput([], call);

  it("gives how sure it is, and rounds down", async () => {
    let got = "";
    const path = await model((req, res) => {
      req.on("data", (part) => (got += String(part)));
      req.on("end", () => says({ p_approve: 0.979, uncertainty: 1 })(req, res));
    });
    expect(await askModel(path, input)).toBe(97);
    expect(JSON.parse(got)).toEqual(input);
  });

  it.each<[string, RequestListener]>([
    ["not sure enough", says({ p_approve: 0.95, uncertainty: 1 })],
    ["a guess without evidence", says({ p_approve: 0.99, uncertainty: 1.5 })],
    ["more than certain", says({ p_approve: 1.1, uncertainty: 1 })],
    ["text for a number", says({ p_approve: "0.99", uncertainty: 1 })],
    ["one more field", says({ p_approve: 0.99, uncertainty: 1, allow: true })],
    ["only one number", says({ p_approve: 0.99 })],
    ["no JSON", (_, res) => res.end("yes")],
    ["an error", says({ p_approve: 0.99, uncertainty: 1 }, 500)],
    ["a redirect", (_, res) => res.writeHead(302, { location: "/x" }).end()],
    ["a cut connection", (_, res) => res.destroy()],
    ["another protocol", (_, res) => res.writeHead(101, { upgrade: "x", connection: "upgrade" }).end()],
    ["an endless answer", (_, res) => {
      const write = () => { while (!res.destroyed && res.write(" ".repeat(10_000))); };
      res.on("drain", write);
      write();
    }],
    ["no answer", () => undefined],
    ["one byte now and then", (_, res) => {
      const timer = setInterval(() => res.write(" "), 20);
      res.on("close", () => clearInterval(timer));
    }],
  ])("gives nothing for %s", async (_, answer) => {
    const start = performance.now();
    expect(await askModel(await model(answer), input, 200)).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(2000);
  }); // prettier-ignore

  it("gives nothing if it is not running, or if others can reach the socket", async () => {
    expect(await askModel("/nonexistent/s.sock", input)).toBeUndefined();
    const open = await model(says({ p_approve: 0.99, uncertainty: 1 }), 0o666);
    expect(await askModel(open, input)).toBeUndefined();
    chmodSync(open, 0o600);
    expect(await askModel(open, input)).toBe(99);
  });
});
