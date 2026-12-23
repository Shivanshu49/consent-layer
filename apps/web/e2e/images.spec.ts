import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { get } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { raw, test } from "./helpers";
import {
  API_FILES,
  ARCH,
  ENGINE,
  INSIDE,
  containerArgs,
  engine,
  imageName,
  runToEnd,
} from "./images";

// What is in our images, and how they start. The rest of the suite runs against them too
// (`pnpm test:images`); in a checkout (`pnpm test:e2e`) only the last test here runs.
const IMAGES = process.env.E2E_IMAGES === "1";
const NAMES = ["api", "web"] as const;
const ARCHES = ["amd64", "arm64"] as const;
const NODE = "nodejs/bin/node";
const MIGRATIONS = join(import.meta.dirname, "..", "..", "api", "drizzle");

/** The API's /health, over a connection of its own: a kept one can have ended while an engine command ran. */
const health = (host?: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) =>
    get(
      `${process.env.E2E_API_URL}/health`,
      { agent: false, headers: host ? { host } : {} },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += String(chunk)));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    ).on("error", reject),
  );

test.describe("our images", () => {
  test.skip(!IMAGES, "needs pnpm test:images");
  let work: string;
  test.beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "consent-image-files-"));
  });
  test.afterAll(() => rmSync(work, { recursive: true, force: true }));

  /** Every layer of an image as a tar file, and its configuration. */
  function unpack(image: string): { layers: string[]; config: string } {
    const dir = mkdtempSync(join(work, "image-"));
    engine("save", "-o", `${dir}.tar`, image);
    execFileSync("tar", ["-xf", `${dir}.tar`, "-C", dir]);
    rmSync(`${dir}.tar`);
    const [manifest] = JSON.parse(
      readFileSync(join(dir, "manifest.json"), "utf8"),
    ) as [{ Config: string; Layers: string[] }];
    return {
      layers: manifest.Layers.map((layer) => join(dir, layer)),
      config: readFileSync(join(dir, manifest.Config), "utf8"),
    };
  }
  const tar = (...args: string[]) =>
    execFileSync("tar", args, { maxBuffer: 1024 * 1024 * 1024 });

  interface Config {
    architecture: string;
    config: {
      User: string;
      Env: string[];
      Cmd: string[];
      Entrypoint: string[];
      Labels: Record<string, string>;
      Healthcheck: { Test: string[] };
    };
    history: { created_by?: string }[];
  }

  for (const arch of ARCHES)
    for (const name of NAMES)
      test(`${name} (${arch}): no secret in a layer, label, variable or build argument, and only what it needs`, () => {
        test.setTimeout(120_000);
        const { layers, config } = unpack(imageName(name, arch));
        const read = JSON.parse(config) as Config;
        expect(read.architecture).toBe(arch);

        // The configuration: labels, variables, commands and the history with its build arguments.
        const SECRET =
          /canary-[0-9a-f]{32}|-----BEGIN [A-Z ]*PRIVATE KEY-----\s+[A-Za-z0-9+/]{20}|\bgh[pousr]_\w{30}|\bgithub_pat_\w{30}|\bnpm_\w{36}|\bsk-ant-[\w-]{20}|\bAKIA[A-Z0-9]{16}\b/;
        expect(config).not.toMatch(SECRET);
        expect(config).not.toMatch(/\bARG\b|\|\d+ \w+=/);
        const env = Object.fromEntries(
          read.config.Env.map((line) => line.split(/=(.*)/s, 2)),
        ) as Record<string, string>;
        expect(env).toEqual({
          PATH: env.PATH,
          SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
          CONSENT_CONTAINER: "1",
          NODE_ENV: "production",
          DO_NOT_TRACK: "1",
          HOME: "/home/nonroot",
          XDG_CONFIG_HOME: "/etc",
          ...(name === "web"
            ? {
                NEXT_TELEMETRY_DISABLED: "1",
                HOSTNAME: "0.0.0.0",
                PORT: "3000",
              }
            : {}),
        });
        expect(read.config.User).toBe("65532:65532");
        // Podman adds its own version.
        delete read.config.Labels["io.buildah.version"];
        expect(Object.keys(read.config.Labels).sort()).toEqual(
          ["description", "licenses", "source", "title"].map(
            (label) => `org.opencontainers.image.${label}`,
          ),
        );

        const files: string[] = [];
        const ours: string[] = [];
        for (const layer of layers) {
          const text = tar("-xOf", layer).toString("latin1");
          expect(text.match(SECRET)?.[0]).toBeUndefined();
          for (const line of tar("-tvf", layer).toString().split("\n")) {
            const [, mode, owner, path] =
              /^(\S+)\s+(\S+)\s+\d+ \S+ \S+ (?:\.\/)?(.*?)(?: -> .*)?$/.exec(
                line,
              ) ?? [];
            if (!mode || !path) continue;
            if (!mode.startsWith("d")) files.push(path);
            if (!path.startsWith("app/")) continue;
            if (!mode.startsWith("d")) ours.push(path);
            // Nobody but root could change a file of ours, also without --read-only.
            expect(owner, line).toMatch(/^(?:root|0)\/(?:root|0)$/);
            if (!mode.startsWith("l"))
              expect(mode, line).toMatch(/^.r.x?.?.r-.r-.$/);
          }
        }
        // No shell to run anything with, no package manager.
        expect(
          files.filter((file) =>
            /(?:^|\/)(?:ba|da|a|z)?sh$|busybox|(?:^|\/)(?:npm|npx|pnpm|corepack|apt)$/.test(
              file,
            ),
          ),
        ).toEqual([]);
        // No source, source map, test, build tool or binary; nothing named like a key.
        expect(
          ours.filter((file) =>
            /\.(?:map|[cm]?tsx?|node|so[\d.]*|key|pub|pem|url|password|log)$|(?:^|\/)\.(?:env|git|npmrc)|\.(?:test|spec)\.|(?:^|\/)(?:e2e|__tests__|consent\.config\.json|consent-layer)(?:\/|$)/.test(
              file,
            ),
          ),
        ).toEqual([]);
        const packages = new Set(
          ours.flatMap(
            (file) =>
              /node_modules\/((?:@[^/]+\/)?[^./][^/]*)\/package\.json$/.exec(
                file,
              )?.[1] ?? [],
          ),
        );
        if (name === "api") {
          expect(packages.size).toBe(0);
          const { entries } = JSON.parse(
            readFileSync(join(MIGRATIONS, "meta", "_journal.json"), "utf8"),
          ) as { entries: { tag: string }[] };
          expect(ours.sort()).toEqual(
            [
              "app/LICENSE",
              "app/THIRD-PARTY-NOTICES.txt",
              "app/dist/consent-migrate.mjs",
              "app/dist/main.mjs",
              "app/dist/protected-checks.mjs",
              "app/drizzle/meta/_journal.json",
              ...entries.map(({ tag }) => `app/drizzle/${tag}.sql`),
            ].sort(),
          );
        } else {
          expect(
            ours.filter((file) => file.includes("/public/")).sort(),
          ).toEqual(
            ["icon-192.png", "icon-512.png", "sw.js"].map(
              (file) => `app/apps/web/public/${file}`,
            ),
          );
          expect([...packages].sort()).toEqual([
            "@next/env",
            "@opentelemetry/api",
            "@swc/helpers",
            "client-only",
            "next",
            "react",
            "react-dom",
            "styled-jsx",
          ]);
          // The migration step is in the API's image only: not its file, and not its code.
          const code = tar("-xOf", layers.at(-1)!).toString("latin1");
          expect(code).toContain("The approvals app is not configured");
          expect(code).not.toContain("consent-migrate");
          expect(code).not.toMatch(/create role /i);
          // Next's own keys, which it makes for every build (image.ts).
          expect(
            [
              ...code.matchAll(
                /(?:previewMode\w+|encryptionKey)\\?":\s*([^,}\s\\]+)/g,
              ),
            ].map(([, value]) => value),
          ).toEqual(Array(8).fill("false"));
        }
        const licences = tar(
          "-xOf",
          layers.at(-1)!,
          "app/LICENSE",
          "app/THIRD-PARTY-NOTICES.txt",
        ).toString();
        expect(licences).toContain("GNU AFFERO GENERAL PUBLIC LICENSE");
        expect(licences).toContain("\nzod\n");
      });

  test("arm64 has the same files of ours as amd64, and a Node for arm64", () => {
    for (const name of NAMES) {
      const [amd64, arm64] = ARCHES.map((arch) => {
        const { layers } = unpack(imageName(name, arch));
        const dir = mkdtempSync(join(work, "files-"));
        execFileSync("tar", ["-xf", layers.at(-1)!, "-C", dir]);
        const all = readdirSync(dir, { recursive: true, encoding: "utf8" });
        // Next names each build at random.
        const id = all.find((file) => file.endsWith("/BUILD_ID"));
        const build = id ? readFileSync(join(dir, id), "utf8") : "no build id";
        const ours = all
          .filter((file) => statSync(join(dir, file)).isFile())
          .map((file) => {
            const text = readFileSync(join(dir, file), "latin1");
            const hash = createHash("sha256")
              .update(text.replaceAll(build, "BUILD"))
              .digest("hex");
            return `${file.replace(build, "BUILD")} ${hash}`;
          });
        const node = layers.find((layer) =>
          tar("-tf", layer).toString().split("\n").includes(NODE),
        )!;
        return {
          ours: ours.sort(),
          machine: tar("-xOf", node, NODE).readUInt16LE(18),
        };
      });
      expect(arm64!.ours).toEqual(amd64!.ours);
      // ELF e_machine: x86-64 and AArch64.
      expect([amd64!.machine, arm64!.machine]).toEqual([62, 183]);
    }
  });

  test("the health checks need no secret, show nothing and pass", async () => {
    const network = process.env.E2E_NETWORK!;
    for (const name of NAMES) {
      const { config } = JSON.parse(unpack(imageName(name)).config) as Config;
      const [kind, ...command] = config.Healthcheck.Test;
      expect(kind).toBe("CMD");
      expect(command.join(" ")).not.toMatch(/env|key|token|authorization/i);
      expect(engine("exec", `${network}-${name}`, ...command)).toBe("");
    }
    expect(JSON.parse((await health()).body)).toEqual({ status: "ok" });
  });

  test("both run without root, capabilities or anywhere to write", () => {
    for (const name of NAMES) {
      const status = engine(
        "exec",
        `${process.env.E2E_NETWORK}-${name}`,
        "/nodejs/bin/node",
        "-e",
        `const fs = require("fs");
         console.log(fs.readFileSync("/proc/1/status", "utf8"));
         for (const dir of ["/", "/app", "/tmp", "/etc/consent-layer", "/home/nonroot"])
           try { fs.writeFileSync(dir + "/x", ""); console.log("WROTE " + dir); } catch {}`,
      );
      expect(status).toMatch(/^Uid:\t(?!0\t)(\d+)\t\1\t\1\t\1$/m);
      expect(status).toMatch(/^CapEff:\t0+$/m);
      expect(status).toMatch(/^CapBnd:\t0+$/m);
      expect(status).toMatch(/^NoNewPrivs:\t1$/m);
      expect(status).not.toContain("WROTE");
    }
  });

  test("the API takes the app's container name as a host, and no other", async () => {
    expect((await health("consent-layer-api:3001")).status).toBe(200);
    for (const host of [
      "consent-layer-api",
      "consent-layer-api:3000",
      "consent-layer-api.evil.com:3001",
      "consent-layer-web:3000",
      "evil.com",
    ])
      expect((await health(host)).status, host).toBe(421);
  });

  test("no request gets past the proxy with a key that Next puts in every build", async () => {
    // Next compares these with the key in its files. One that matches skips proxy.ts, so there
    // is no Host check and no CSP, and with the second header the server runs out of memory.
    const inImage = engine(
      "exec",
      `${process.env.E2E_NETWORK}-web`,
      "/nodejs/bin/node",
      "-p",
      'require("/app/apps/web/.next/prerender-manifest.json").preview.previewModeId',
    );
    const keys = [inImage, "", "0", "0".repeat(32), "null", "undefined"];
    for (const key of keys)
      for (const headers of [
        { "x-prerender-revalidate": key },
        {
          "x-prerender-revalidate": key,
          "x-prerender-revalidate-if-generated": "1",
        },
        { cookie: `__prerender_bypass=${key}; __next_preview_data=${key}` },
        { "x-next-revalidated-tags": "x", "x-next-revalidate-tag-token": key },
      ] as Record<string, string>[]) {
        const what = JSON.stringify(headers);
        const reply = await raw("/sign-in", headers);
        expect(reply.status, what).toBe(200);
        expect(reply.headers["cache-control"], what).toBe("no-store");
        expect(reply.headers["content-security-policy"], what).toContain(
          "'nonce-",
        );
        const foreign = await raw("/sign-in", { ...headers, host: "evil.com" });
        expect(foreign.status, what).toBe(421);
      }
  });

  test("/_next/image, which skips the proxy, answers 404", async () => {
    // It must not log an error with a path in the image either: global-setup.ts reads the logs.
    for (const path of [
      "/_next/image",
      "/_next/image?url=%2Ficon-192.png&w=64&q=75",
    ])
      // prettier-ignore
      expect((await raw(path)).status, path).toBe(404);
  });

  test("the app without its key: 503, unhealthy, and what to run on your machine", async () => {
    const name = `${process.env.E2E_NETWORK}-web-no-key`;
    const none = mkdtempSync(join(work, "keys-"));
    engine("run", "-d", `--name=${name}`, ...containerArgs(none, []), imageName("web")); // prettier-ignore
    try {
      const inside = (code: string) =>
        engine("exec", name, "/nodejs/bin/node", "-e", code);
      await expect(() =>
        inside('fetch("http://127.0.0.1:3000/sw.js").then(() => {})'),
      ).toPass({ timeout: 20_000 });
      for (const path of ["/", "/api/actions"]) {
        const reply = inside(
          `fetch("http://127.0.0.1:3000${path}").then(async (r) => console.log(r.status, await r.text()))`,
        );
        expect(reply).toContain("503 ");
        expect(reply).toContain(
          "Run ~/.config/consent-layer/bin/consent-layer doctor.",
        );
        expect(reply).not.toMatch(INSIDE);
      }
      const { config } = JSON.parse(unpack(imageName("web")).config) as Config;
      const [, ...command] = config.Healthcheck.Test;
      expect(() => engine("exec", name, ...command)).toThrow();
      const { stdout, stderr } = spawnSync(ENGINE, ["logs", name], {
        encoding: "utf8",
      });
      expect(stdout + stderr).toContain(
        "forwarder.key is missing. Run ~/.config/consent-layer/bin/consent-layer setup.",
      );
      expect(stdout + stderr).not.toMatch(INSIDE);
    } finally {
      engine("rm", "-f", name);
    }
  });

  test("when they cannot start, they say why in words for your machine", () => {
    test.setTimeout(120_000);
    const network = process.env.E2E_NETWORK!;
    const good = process.env.E2E_CONFIG_DIR!;
    const pasted = randomBytes(32).toString("base64");
    const REDIS = { REDIS_URL: "redis://consent-layer-redis:6379" };
    /** A copy of the keys with one change; the API's image started with it. */
    const start = (
      image: "api" | "web",
      change: (keys: string) => void,
      env: Record<string, string> = {},
      files = image === "api" ? API_FILES : ["forwarder.key"],
      command: string[] = [],
    ) => {
      const keys = mkdtempSync(join(work, "keys-"));
      cpSync(good, keys, { recursive: true });
      change(keys);
      const present = files.filter((file) => readdirSync(keys).includes(file));
      return runToEnd([
        `--network=${network}`,
        ...containerArgs(keys, present, {
          ...(image === "api" ? REDIS : {}),
          ...env,
        }),
        imageName(image),
        ...command,
      ]);
    };
    const nothing = () => undefined;
    const without = (file: string) => (keys: string) =>
      rmSync(join(keys, file));
    const write = (file: string, text: string) => (keys: string) =>
      writeFileSync(join(keys, file), text);
    const url = readFileSync(join(good, "database.url"), "utf8");
    const owner = readFileSync(join(good, "migration-database.url"), "utf8");
    const other = new URL(url);
    other.pathname = "/postgres";
    const wrong = new URL(url);
    wrong.password = "wrong";
    const migrate = ["dist/consent-migrate.mjs"];
    const both = ["migration-database.url", "database.url"];
    const cases: [string, ReturnType<typeof start>, string][] = [
      ...API_FILES.map(
        (file) =>
          [`no ${file}`, start("api", without(file)), file] as [
            string,
            ReturnType<typeof start>,
            string,
          ],
      ),
      ["a readable key", start("api", (keys) => chmodSync(join(keys, "audit.key"), 0o644)), "readable by other users; run chmod 600 audit.key"], // prettier-ignore
      ["a weak key", start("api", write("data.key", "AAAA")), "must be 32 bytes"], // prettier-ignore
      ["a push key that is no P-256 key", start("api", write("vapid.key", Buffer.alloc(32, 255).toString("base64"))), "consent-layer setup --rotate vapid.key"], // prettier-ignore
      ["a pasted key", start("api", nothing, { CONSENT_AUDIT_KEY_FILE: pasted }), "CONSENT_AUDIT_KEY_FILE must be the full path"], // prettier-ignore
      ["the approver's key", start("api", nothing, { CONSENT_APPROVER_SECRET: pasted }), "CONSENT_APPROVER_SECRET"], // prettier-ignore
      ["the owner's URL", start("api", nothing, {}, [...API_FILES, "migration-database.url"]), "migration"], // prettier-ignore
      ["the owner's role", start("api", write("database.url", owner)), "plain runtime role"], // prettier-ignore
      ["a database that was never migrated", start("api", write("database.url", other.href)), "In a container the API never migrates"], // prettier-ignore
      ["a wrong password", start("api", write("database.url", wrong.href)), "password authentication failed"], // prettier-ignore
      ["another value of the setting", start("api", nothing, { CONSENT_CONTAINER: "0" }), "CONSENT_CONTAINER"], // prettier-ignore
      ["an IP address as origin", start("api", nothing, { CONSENT_WEB_ORIGINS: "http://127.0.0.1:3000" }), "not an IP address"], // prettier-ignore
      ["a migration without its URL", start("api", nothing, {}, ["database.url"], migrate), "migration-database.url"], // prettier-ignore
      ["a migration with one role", start("api", write("database.url", owner), {}, both, migrate), "the same role"], // prettier-ignore
    ];
    for (const [what, { status, output }, says] of cases) {
      expect(status, `${what}: ${output}`).toBe(1);
      expect(output, what).toContain(says);
      expect(output, what).not.toMatch(INSIDE);
      // One line, not a stack.
      expect(output, what).not.toMatch(/^\s+at /m);
      expect(output, what).not.toContain(pasted);
      expect(output, what).not.toContain("wrong@");
    }
  });
});

test("without the setting, the API and the app listen on this machine only", async () => {
  test.skip(IMAGES, "in our images they listen for their published port");
  const outside = Object.values(networkInterfaces())
    .flat()
    .find((address) => address?.family === "IPv4" && !address.internal);
  test.skip(!outside, "no network here");
  for (const port of [
    process.env.E2E_WEB_PORT,
    new URL(process.env.E2E_API_URL!).port,
  ])
    await expect(
      fetch(`http://${outside!.address}:${port}/`, {
        signal: AbortSignal.timeout(5000),
      }),
    ).rejects.toThrow("fetch failed");
  const { scripts } = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  for (const script of ["dev", "start"])
    expect(scripts[script]).toContain("-H 127.0.0.1");
});

test("only our two Dockerfiles turn container mode on", () => {
  const root = join(import.meta.dirname, "..", "..", "..");
  const files = execFileSync(
    "git",
    [
      "grep",
      "-lE",
      "CONSENT_CONTAINER[\"']?\\]?\\s*(=|:)\\s*[\"']?1",
      "--",
      ":!*.test.ts",
      ":!docs",
      ":!*.md",
      ":!apps/web/e2e",
    ],
    { cwd: root, encoding: "utf8" },
  );
  expect(files.trim().split("\n").sort()).toEqual([
    "apps/api/Dockerfile",
    "apps/web/Dockerfile",
  ]);
  expect(ARCH).toMatch(/^(?:amd64|arm64)$/);
});
