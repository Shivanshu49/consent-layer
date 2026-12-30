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
  MAX_REGISTRY_BYTES,
  type RegistryIndex,
  RegistryIndexSchema,
  fileId,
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
      /** Which of the submitted versions this person looked at. Absent for an address. */
      versions: z.array(z.string()).optional(),
      note: z.string().max(1000).optional(),
      /** The risk of a tool as this reviewer sees it. "*": of each tool. */
      risks: z.record(z.string(), z.literal([0, 1, 2, 3])).default({}),
    }),
  ),
});

const read = (file: string) => {
  try {
    return JSON.parse(readBounded(file, MAX_REGISTRY_BYTES)) as unknown;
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

export interface Waiting {
  id: string;
  version?: string;
  reviews: number;
}
/** The index of a folder, and what waits for a review. */
export function collect(
  folder: string,
  {
    name,
    days,
    now = Date.now(),
  }: { name: string; days: number; now?: number },
): { index: RegistryIndex; waiting: Waiting[] } {
  const listed: RegistryIndex["servers"] = [];
  const waiting: Waiting[] = [];
  const dir = join(folder, "servers");
  for (const file of readdirSync(dir)
    .filter((it) => it.endsWith(".json"))
    .sort()) {
    const path = join(dir, file);
    const { submitted_by, reviews, ...entry } = parse(SubmissionSchema, path);
    const isAddress = entry.id.startsWith("http");
    if ([entry, ...reviews].some((it) => !it.versions !== isAddress))
      throw new Error(
        `${path}: name the versions that were submitted, and in each review the ones that were reviewed. An address has none`,
      );
    for (const { by, risks, versions = [] } of reviews) {
      const other = versions.find((it) => !entry.versions?.includes(it));
      if (other !== undefined)
        throw new Error(
          `${path}: ${by} reviews "${other}", which is not there`,
        );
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
    }
    /** If enough people looked at it who did not submit it. */
    const reviewed = (version?: string) => {
      const people = new Set(
        reviews
          .filter((it) => !version || it.versions?.includes(version))
          .map(({ by }) => by.toLowerCase()),
      );
      people.delete(submitted_by.toLowerCase());
      if (people.size >= REVIEWS) return true;
      const which = version ? { version } : {};
      waiting.push({ id: entry.id, ...which, reviews: people.size });
      return false;
    };
    const { versions: submitted, ...rest } = entry;
    const versions = submitted?.filter(reviewed);
    if (versions ? versions.length > 0 : reviewed())
      listed.push({ ...rest, ...(versions ? { versions } : {}) });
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
    if (fileId(values.out) === fileId(values.key))
      throw new Error("--out is your signing key. Name another file");
    const text = signRegistry(index, key);
    // As its users will read it.
    openRegistry(text, raw(createPublicKey(key)));
    writeFileSync(values.out, text);
    say(
      `${index.servers.length} servers and ${index.revoked.length} revocations, until ${index.expires_at}.`,
    );
    for (const { id, version, reviews } of waiting)
      say(
        `Waits for a review: ${id}${version ? ` ${version}` : ""} (${reviews} of ${REVIEWS})`,
      );
  } else if (command === "check" && path && values["public-key"]) {
    const index = openRegistry(
      readBounded(path, MAX_REGISTRY_BYTES),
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
    for (const line of (err as Error).message.split("\n"))
      console.error(forTerminal(line, 1000));
    process.exitCode = 1;
  }
