/**
 * Makes the signed file of a registry (docs/registry.md) from a folder: one file for each server in
 * `servers/`, and `revoked.json`. A server needs the reviews of two people who did not submit it.
 * Until then it waits. Who may change the folder, and so who can review, is up to its Git host.
 */
import {
  type KeyObject,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
} from "node:crypto";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  type RegistryIndex,
  RegistryIndexSchema,
  forTerminal,
  openRegistry,
  readBounded,
  readSecretFile,
  signRegistry,
} from "@consent-layer/core";
import { z } from "zod";

const REVIEWS = 2;
const { servers, revoked } = RegistryIndexSchema.shape;
const Person = z.string().regex(/^[A-Za-z0-9-]{1,39}$/);
const SubmissionSchema = servers.unwrap().extend({
  submitted_by: Person,
  reviews: z.array(
    z.strictObject({
      by: Person,
      at: z.iso.date(),
      note: z.string().max(1000).optional(),
      /** The risk of a tool as this reviewer sees it. "*": of each tool. */
      risks: z.record(z.string(), z.literal([0, 1, 2, 3])).default({}),
    }),
  ),
});

const read = (file: string) => {
  try {
    return JSON.parse(readBounded(file, 10_000_000)) as unknown;
  } catch (err) {
    throw new Error(`${file}: ${(err as Error).message}`, { cause: err });
  }
};
const parse = <T>(schema: z.ZodType<T>, file: string): T => {
  const result = schema.safeParse(read(file));
  if (!result.success)
    throw new Error(`${file}:\n${z.prettifyError(result.error)}`);
  return result.data;
};

/** The index of a folder, and the servers that wait for a review. */
export function collect(
  folder: string,
  {
    name,
    days,
    now = Date.now(),
  }: { name: string; days: number; now?: number },
): { index: RegistryIndex; waiting: { id: string; reviews: number }[] } {
  const listed: RegistryIndex["servers"] = [];
  const waiting: { id: string; reviews: number }[] = [];
  const dir = join(folder, "servers");
  for (const file of readdirSync(dir)
    .filter((it) => it.endsWith(".json"))
    .sort()) {
    const path = join(dir, file);
    const { submitted_by, reviews, ...entry } = parse(SubmissionSchema, path);
    if (!entry.versions && !entry.id.startsWith("http"))
      throw new Error(`${path}: name the versions that were reviewed`);
    for (const { by, risks } of reviews)
      for (const [tool, risk] of Object.entries(risks)) {
        if (tool !== "*" && !Object.hasOwn(entry.tools, tool))
          throw new Error(
            `${path}: ${by} rates "${tool}", which has no manifest`,
          );
        // The highest rating counts. Nobody can vote a risk down.
        for (const [it, manifest] of Object.entries(entry.tools))
          if ((tool === "*" || tool === it) && risk > manifest.risk)
            manifest.risk = risk;
      }
    const people = new Set(reviews.map(({ by }) => by.toLowerCase()));
    people.delete(submitted_by.toLowerCase());
    if (people.size >= REVIEWS) listed.push(entry);
    else waiting.push({ id: entry.id, reviews: people.size });
  }
  const index = RegistryIndexSchema.parse({
    registry_version: "0.1",
    name,
    issued_at: new Date(now).toISOString(),
    expires_at: new Date(now + days * 86_400_000).toISOString(),
    servers: listed,
    revoked: parse(revoked, join(folder, "revoked.json")),
  });
  return { index, waiting };
}

/** The 32 bytes of a public key, as base64. */
const raw = (key: KeyObject) =>
  Buffer.from(key.export({ format: "jwk" }).x!, "base64url").toString("base64");

const HELP = `node examples/registry/registry.ts <command>

  keys --key <new file>
      Makes the key that signs. Prints the public key for the users of the registry.
  build <folder> --name <name> --key <file> --out <file> [--days 30]
      Signs the reviewed servers and the revocations. The users' gateways take the file for
      this many days, so run it again before.
  check <file> --public-key <key>
      Shows what a signed file says.`;

export function main(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      key: { type: "string" },
      name: { type: "string" },
      out: { type: "string" },
      days: { type: "string", default: "30" },
      "public-key": { type: "string" },
    },
  });
  const say = (line: string) => console.log(forTerminal(line, 1000));
  const [command, path] = positionals;
  if (command === "keys" && values.key) {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ type: "pkcs8", format: "pem" });
    writeFileSync(values.key, pem, { mode: 0o600, flag: "wx" });
    say(`public_key: ${raw(publicKey)}`);
  } else if (
    command === "build" &&
    path &&
    values.key &&
    values.out &&
    values.name
  ) {
    const days = z.coerce.number().int().min(1).max(365).parse(values.days);
    const { index, waiting } = collect(path, { name: values.name, days });
    const key = createPrivateKey(
      readSecretFile("the registry's key", values.key),
    );
    const text = signRegistry(index, key);
    // As its users will read it.
    openRegistry(text, raw(createPublicKey(key)));
    writeFileSync(values.out, text);
    say(
      `${index.servers.length} servers and ${index.revoked.length} revocations, until ${index.expires_at}.`,
    );
    for (const { id, reviews } of waiting)
      say(`Waits for a review: ${id} (${reviews} of ${REVIEWS})`);
  } else if (command === "check" && path && values["public-key"]) {
    const index = openRegistry(
      readBounded(path, 10_000_000),
      values["public-key"],
    );
    say(`${index.name}, from ${index.issued_at} until ${index.expires_at}`);
    for (const { id, versions, tools } of index.servers) {
      say(`${id} ${versions?.join(", ") ?? ""}`);
      for (const [tool, { risk }] of Object.entries(tools))
        say(`  ${tool}: risk ${risk}`);
    }
    for (const { id, versions, reason } of index.revoked)
      say(`REVOKED ${id} ${versions?.join(", ") ?? ""}: ${reason}`);
  } else throw new Error(HELP);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
