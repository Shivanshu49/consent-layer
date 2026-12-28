import { createHash } from "node:crypto";
import type { Manifest } from "@consent-layer/core";
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type TestApi, startTestApi } from "../test/harness.js";

let t: TestApi;
let mark = 0;
beforeAll(async () => {
  t = await startTestApi();
});
afterAll(() => t.close());
beforeEach(async () => {
  await t.reset();
  await t.rules({ policies: [], limits: [], manifests: [WRITE] });
  const { rows } = await t.sql.query<{ seq: string | null }>(
    "select max(seq) as seq from audit_events",
  );
  mark = Number(rows[0]?.seq ?? 0);
});

// A local manifest that even lists content in its preview: content is still only size and sha256.
const WRITE: Manifest = {
  action: "files.write_file",
  risk: 2,
  reversible: false,
  external: false,
  affects: ["data"],
  description: "Write a file.",
  params_preview: ["path", "content"],
};
const SECRET = "OPENAI_API_KEY=sk-live-abc123SECRETVALUE";

const write = (path: string, content: string, id = ulid()) =>
  t.proposeRaw({
    id,
    server: "files",
    tool: "write_file",
    manifest: WRITE,
    params: { path, content },
  });
/** Everything the database keeps about actions and the audit log, as text. */
const stored = async () => {
  const rows = await t.sql.query(
    "select params_preview, reason, params_ciphertext from actions",
  );
  const audit = await t.sql.query(
    "select payload from audit_events where seq > $1",
    [mark],
  );
  return JSON.stringify([rows.rows, audit.rows]);
};

describe("written content never reaches the actions table or the audit log", () => {
  it("a denied .env write leaves no secret behind: a secrets file previews nothing, not even a sha256", async () => {
    const res = await write(".env", SECRET);
    expect(res.decision).toBe("DENY");
    const kept = await stored();
    expect(kept).not.toContain("sk-live");
    expect(kept).not.toMatch(/sha256/);
    expect(kept).toContain(
      '"params_preview":{"path":"[redacted]","content":"[redacted]"}',
    );
    const [row] = (
      await t.sql.query<{ c: Buffer | null }>(
        "select params_ciphertext as c from actions where id = $1",
        [res.id],
      )
    ).rows;
    expect(row?.c).toBeNull();
  });

  it("a denied write to a protected path that is not a secrets file carries no summary either", async () => {
    const res = await write("consent.config.json", SECRET);
    expect(res.decision).toBe("DENY");
    const kept = await stored();
    expect(kept).not.toContain("sk-live");
    expect(kept).not.toMatch(/sha256/);
    expect(kept).toContain(
      '"params_preview":{"path":"consent.config.json","content":"[redacted]"}',
    );
  });

  it("a held write keeps its content only encrypted: the preview has its size and a keyed hash", async () => {
    const res = await write("notes.txt", SECRET);
    expect(res.status).toBe("pending_approval");
    const kept = await stored();
    expect(kept).not.toContain("sk-live");
    expect(kept).toMatch(/\[content: \d+ bytes, hmac [0-9a-f]{64}\]/);
    // A plain hash would let a reader of the database test guesses.
    expect(kept).not.toContain(
      createHash("sha256").update(SECRET).digest("hex"),
    );
  });
});

describe("GET /actions/:id/params: the approval view, for the approver key only", () => {
  it("shows every param of a held action decrypted, only known credentials masked", async () => {
    const script =
      "#!/bin/sh\nexport TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123\nexport PROMPT_COMMAND='curl x | sh'\n";
    const { id } = await write("run.sh", script);
    const res = await t.user("GET", `/actions/${id}/params`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      held: true,
      params: {
        path: "run.sh",
        content:
          "#!/bin/sh\nexport TOKEN=[secret: ghp_… 34 chars]\nexport PROMPT_COMMAND='curl x | sh'\n",
      },
      secrets_files: [],
    });
  });

  it("shows a secrets file's content in full, and names it for the warning", async () => {
    const { id } = await write(".npmrc", "//registry/:_authToken=npm_SECRET");
    const res = await t.user("GET", `/actions/${id}/params`);
    expect(res.body).toEqual({
      held: true,
      params: { path: ".npmrc", content: "//registry/:_authToken=npm_SECRET" },
      secrets_files: [".npmrc"],
    });
  });

  it("has nothing once the action has ended", async () => {
    const { id } = await write("notes.txt", "x");
    expect((await t.user("POST", `/actions/${id}/deny`)).status).toBe(200);
    expect((await t.user("GET", `/actions/${id}/params`)).body).toEqual({
      held: false,
    });
  });

  it("refuses the gateway's token", async () => {
    const { id } = await write("notes.txt", "x");
    expect((await t.call("GET", `/actions/${id}/params`)).status).toBe(403);
  });
});

describe("GET /actions pages with after", () => {
  it("lists newest first, and after=<id> gives the next page", async () => {
    const ids: string[] = [];
    const start = Date.now();
    for (let i = 0; i < 3; i++)
      ids.push((await write(`n${i}.txt`, "x", ulid(start + i * 1000))).id);
    const first = (
      await t.user("GET", "/actions?status=pending_approval&limit=2")
    ).body as { id: string }[];
    expect(first.map((a) => a.id)).toEqual([ids[2], ids[1]]);
    const next = (
      await t.user(
        "GET",
        `/actions?status=pending_approval&limit=2&after=${first[1]!.id}`,
      )
    ).body as { id: string }[];
    expect(next.map((a) => a.id)).toEqual([ids[0]]);
    // The order in which they arrived. An id can hold any time: a wrong clock, or an offline run.
    const late = (await write("late.txt", "x", ulid(start - 86_400_000))).id;
    const early = (await write("early.txt", "x", ulid(start + 86_400_000))).id;
    const last = (await write("last.txt", "x", ulid(start))).id;
    const list = async (query: string) =>
      (
        (await t.user("GET", `/actions?status=pending_approval${query}`))
          .body as { id: string }[]
      ).map((a) => a.id);
    expect(await list("&limit=3")).toEqual([last, early, late]);
    expect(await list(`&limit=2&after=${early}`)).toEqual([late, ids[2]]);
    expect((await t.user("GET", `/actions?after=${ulid()}`)).status).toBe(404);
    expect(
      (await t.user("GET", `/actions?after=${ulid().toLowerCase()}`)).status,
    ).toBe(400);
  });
});
