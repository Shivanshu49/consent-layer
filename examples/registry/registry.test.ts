import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collect } from "./registry.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "consent-registry-example-"));
  for (const it of ["servers", "revoked.json"])
    cpSync(join(import.meta.dirname, it), join(dir, it), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "registry.ts"), ...args],
    { cwd: dir, encoding: "utf8" },
  );
  return { status, out: stdout + stderr };
};
const mail = () =>
  JSON.parse(readFileSync(join(dir, "servers/acme-mail.json"), "utf8")) as {
    reviews: {
      by: string;
      at: string;
      versions?: string[];
      risks?: Record<string, number>;
    }[];
    versions?: string[];
  };
const save = (entry: object) =>
  writeFileSync(join(dir, "servers/acme-mail.json"), JSON.stringify(entry));
const options = { name: "Test", days: 30, now: Date.UTC(2026, 11, 29) };

// The first test starts the program nine times.
describe("a registry from a folder", { timeout: 30_000 }, () => {
  it("signs, and shows what a gateway will read", () => {
    const [, key] = /public_key: (\S{44})\n/.exec(
      run("keys", "--key", "signing.pem").out,
    )!;
    expect(statSync(join(dir, "signing.pem")).mode & 0o777).toBe(0o600);
    // It never replaces a key.
    expect(run("keys", "--key", "signing.pem").status).toBe(1);
    const pem = readFileSync(join(dir, "signing.pem"), "utf8");
    symlinkSync("signing.pem", join(dir, "link.json"));
    for (const out of ["signing.pem", "./signing.pem", "link.json"])
      expect(
        run("build", ".", "--name", "Acme", "--key", "signing.pem", "--out", out), // prettier-ignore
      ).toMatchObject({
        status: 1,
        out: expect.stringContaining("your signing key") as string,
      });
    expect(readFileSync(join(dir, "signing.pem"), "utf8")).toBe(pem);
    const built = run("build", ".", "--name", "Acme", "--key", "signing.pem", "--out", "index.json"); // prettier-ignore
    expect(built).toMatchObject({ status: 0 });
    expect(built.out).toContain("1 servers and 1 revocations");
    expect(built.out).toContain(
      "Waits for a review: pypi:acme-notes 0.4.0 (1 of 2)",
    );
    const shown = run("check", "index.json", "--public-key", key!);
    expect(shown.out).toContain(
      "npm:@acme/mail 1.2.3\n  read_mail: risk 1\n  send_mail: risk 3\nREVOKED npm:acme-mail",
    );
    writeFileSync(
      join(dir, "index.json"),
      readFileSync(join(dir, "index.json"), "utf8").replace("1.2.3", "1.2.4"),
    );
    expect(run("check", "index.json", "--public-key", key!)).toMatchObject({
      status: 1,
      out: expect.stringContaining("does not match") as string,
    });
  });

  it("counts the highest rating, and never a lower one", () => {
    const entry = mail();
    const review = { at: "2026-12-23", versions: ["1.2.3"] };
    entry.reviews.push({ by: "ken", ...review, risks: { "*": 0 } });
    entry.reviews.push({ by: "rob", ...review, risks: { "*": 2 } });
    save(entry);
    const tools = collect(dir, options).index.servers[0]!.tools;
    expect(tools["read_mail"]!.risk).toBe(2);
    expect(tools["send_mail"]!.risk).toBe(3);
  });

  it("does not count the one who submitted it, or the same person twice", () => {
    const entry = mail();
    entry.reviews = ["Ada", "grace", "Grace"].map((by) => ({ by, at: "2026-12-23", versions: ["1.2.3"] })); // prettier-ignore
    save(entry);
    const { index, waiting } = collect(dir, options);
    expect(index.servers).toEqual([]);
    expect(waiting).toContainEqual({
      id: "npm:@acme/mail",
      version: "1.2.3",
      reviews: 1,
    });
  });

  it("lists only the versions that two people looked at", () => {
    const entry = mail();
    entry.versions = ["1.2.3", "1.2.4"];
    entry.reviews[0]!.versions = ["1.2.3", "1.2.4"];
    save(entry);
    const { index, waiting } = collect(dir, options);
    expect(index.servers).toMatchObject([
      { id: "npm:@acme/mail", versions: ["1.2.3"] },
    ]);
    expect(waiting).toContainEqual({
      id: "npm:@acme/mail",
      version: "1.2.4",
      reviews: 1,
    });
    // Nobody can review a version that is not submitted.
    entry.reviews[0]!.versions = ["1.2.5"];
    save(entry);
    expect(() => collect(dir, options)).toThrow('"1.2.5"');
    delete entry.reviews[0]!.versions;
    save(entry);
    expect(() => collect(dir, options)).toThrow("name the versions");
  });

  it("counts reviews of an address without a version", () => {
    const entry = mail();
    delete entry.versions;
    for (const it of entry.reviews) delete it.versions;
    save({ ...entry, id: "https://mcp.example.com/mcp" });
    expect(collect(dir, options).index.servers).toMatchObject([
      { id: "https://mcp.example.com/mcp" },
    ]);
    entry.reviews.pop();
    save({ ...entry, id: "https://mcp.example.com/mcp" });
    expect(collect(dir, options).waiting).toContainEqual({
      id: "https://mcp.example.com/mcp",
      reviews: 1,
    });
  });

  it("refuses a name that no gateway would ever find", () => {
    writeFileSync(
      join(dir, "revoked.json"),
      JSON.stringify([
        { id: "oci:redis", reason: "Bad.", since: "2026-12-22T09:00:00Z" },
      ]),
    );
    expect(() => collect(dir, options)).toThrow("oci:docker.io/owner/image");
  });

  it("prints no text of a file as it is", () => {
    writeFileSync(join(dir, "servers/evil.json"), "\x1b]0;evil\x07");
    const { status, out } = run("build", ".", "--name", "Acme", "--key", "none.pem", "--out", "index.json"); // prettier-ignore
    const text = out.replaceAll("\n", " ");
    expect(status).toBe(1);
    expect(text).toContain("evil");
    expect(text).not.toMatch(/\p{Cc}/u);
  });

  it("refuses a rating without a manifest, and a package without a version", () => {
    const entry = mail();
    save({
      ...entry,
      reviews: [
        {
          by: "ken",
          at: "2026-12-23",
          versions: ["1.2.3"],
          risks: { delete_mail: 3 },
        },
      ],
    });
    expect(() => collect(dir, options)).toThrow('"delete_mail"');
    delete entry.versions;
    save(entry);
    expect(() => collect(dir, options)).toThrow("name the versions");
  });
});
