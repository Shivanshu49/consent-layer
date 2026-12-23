import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approverPublicKey } from "@consent-layer/core";
import { describe, expect, it } from "vitest";
import { BROWSER_APPROVALS_REMOVED, loadEnv, loadMigrationEnv } from "./env.js";

const key = () => randomBytes(32).toString("base64");
/** A P-256 private key, as consent:setup writes vapid.key. */
const vapidKey = () =>
  Buffer.from(
    generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({
      format: "jwk",
    }).d!,
    "base64url",
  ).toString("base64");
/** approver.pub's text for an approver.key's. */
const publicKey = (secret = key()) =>
  approverPublicKey(Buffer.from(secret, "base64")).toString("base64");
const dir = mkdtempSync(join(tmpdir(), "consent-env-"));
function keyFile(value = key(), mode = 0o600) {
  const file = join(dir, `${randomBytes(4).toString("hex")}.key`);
  writeFileSync(file, `${value}\n`);
  chmodSync(file, mode);
  return file;
}
const missing = join(dir, "missing");
const base = (): NodeJS.ProcessEnv => ({
  REDIS_URL: "redis://127.0.0.1:6379",
  CONSENT_DATABASE_URL_FILE: keyFile(
    "postgres://consent:pw@127.0.0.1:5432/consent",
  ),
  CONSENT_MIGRATION_DATABASE_URL_FILE: keyFile(
    "postgres://owner:pw@127.0.0.1:5432/consent",
  ),
  CONSENT_REDIS_PASSWORD_FILE: keyFile("redis pw/1"),
  CONSENT_DATA_KEY_FILE: keyFile(),
  CONSENT_SERVICE_SECRET_FILE: keyFile(),
  CONSENT_APPROVER_PUBLIC_KEY_FILE: keyFile(publicKey()),
  CONSENT_AUDIT_KEY_FILE: keyFile(),
  CONSENT_SESSION_SECRET_FILE: keyFile(),
  CONSENT_FORWARDER_SECRET_FILE: keyFile(),
  CONSENT_VAPID_KEY_FILE: keyFile(vapidKey()),
});

describe("loadEnv", () => {
  it("parses a valid environment with defaults", () => {
    const env = loadEnv(base());
    expect(env.port).toBe(3001);
    expect(env.host).toBe("127.0.0.1");
    expect(env.askExpiryMs).toBe(3_600_000);
    expect(env.leaseMs).toBe(600_000);
    expect(env.dataKey).toHaveLength(32);
    expect(env.approverPublicKey).toHaveLength(32);
  });

  it("refuses to start without a data key, or with a weak one", () => {
    expect(() =>
      loadEnv({ ...base(), CONSENT_DATA_KEY_FILE: missing }),
    ).toThrow("CONSENT_DATA_KEY_FILE: cannot read");
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_DATA_KEY_FILE: keyFile(Buffer.alloc(32).toString("base64")),
      }),
    ).toThrow("weak");
    expect(() =>
      loadEnv({ ...base(), CONSENT_DATA_KEY_FILE: keyFile("change-me") }),
    ).toThrow("32 bytes");
  });

  it("reads the service secret from its 0600 file; the environment needs the dev flag and warns", () => {
    expect(() =>
      loadEnv({ ...base(), CONSENT_SERVICE_SECRET_FILE: join(dir, "missing") }),
    ).toThrow("cannot read");
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_SERVICE_SECRET_FILE: keyFile(key(), 0o640),
      }),
    ).toThrow("chmod 600");
    expect(() => loadEnv({ ...base(), CONSENT_SERVICE_SECRET: key() })).toThrow(
      "CONSENT_DEV_SECRETS_IN_ENV=1",
    );
    const dev = loadEnv({
      ...base(),
      CONSENT_SERVICE_SECRET: key(),
      CONSENT_DEV_SECRETS_IN_ENV: "1",
    });
    expect(dev.warnings?.[0]).toContain("development only");
    expect(loadEnv(base()).warnings).toEqual([]);
  });

  it("never reads approver.key: starts without it and holds only the public key", () => {
    const secret = key();
    const env = loadEnv({
      ...base(),
      CONSENT_APPROVER_SECRET_FILE: missing,
      CONSENT_APPROVER_PUBLIC_KEY_FILE: keyFile(publicKey(secret)),
    });
    expect(env.approverPublicKey.toString("base64")).toBe(publicKey(secret));
    expect(env).not.toHaveProperty("approverSecret");
    expect(() =>
      loadEnv({ ...base(), CONSENT_APPROVER_SECRET: secret }),
    ).toThrow("must not be set in the environment");
  });

  it("takes the approver's public key only from a file nobody else can change, and says how to make it", () => {
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_APPROVER_PUBLIC_KEY_FILE: keyFile(publicKey(), 0o666),
      }),
    ).toThrow("chmod 600");
    expect(() =>
      loadEnv({ ...base(), CONSENT_APPROVER_PUBLIC_KEY_FILE: missing }),
    ).toThrowError(/^approver\.pub is missing\. Run pnpm consent:setup\.$/);
    for (const malformed of [
      "",
      "not a key",
      publicKey().slice(4),
      `${publicKey()}${publicKey()}`,
      Buffer.alloc(32).toString("base64"),
    ])
      expect(
        () =>
          loadEnv({
            ...base(),
            CONSENT_APPROVER_PUBLIC_KEY_FILE: keyFile(malformed),
          }),
        malformed,
      ).toThrowError(
        /^approver\.pub\b.*pnpm consent:setup --rotate approver\.pub/,
      );
  });

  it("refuses approver.pub when it is approver.key itself, without opening either", () => {
    const secret = keyFile();
    const link = `${secret}.link`;
    const hard = `${secret}.hard`;
    symlinkSync(secret, link);
    linkSync(secret, hard);
    // Nobody can open it now: the check reads the files' identity only.
    chmodSync(secret, 0o000);
    for (const pub of [secret, link, hard])
      expect(
        () =>
          loadEnv({
            ...base(),
            CONSENT_APPROVER_SECRET_FILE: secret,
            CONSENT_APPROVER_PUBLIC_KEY_FILE: pub,
          }),
        pub,
      ).toThrow("is the same file as approver.key");
    // A file of its own is fine, with approver.key still closed.
    expect(
      loadEnv({ ...base(), CONSENT_APPROVER_SECRET_FILE: secret })
        .approverPublicKey,
    ).toHaveLength(32);
  });

  it.each([
    "CONSENT_DATA_KEY_FILE",
    "CONSENT_SERVICE_SECRET_FILE",
    "CONSENT_AUDIT_KEY_FILE",
    "CONSENT_SESSION_SECRET_FILE",
    "CONSENT_FORWARDER_SECRET_FILE",
  ])(
    "refuses a %s that is approver.key itself, or its public key",
    (variable) => {
      const secret = key();
      const approver = {
        CONSENT_APPROVER_PUBLIC_KEY_FILE: keyFile(publicKey(secret)),
      };
      for (const value of [secret, publicKey(secret)])
        expect(() =>
          loadEnv({ ...base(), ...approver, [variable]: keyFile(value) }),
        ).toThrow("seven different keys");
    },
  );

  it("refuses any two of the three keys being the same", () => {
    const same = key();
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_DATA_KEY_FILE: keyFile(same),
        CONSENT_SERVICE_SECRET_FILE: keyFile(same),
      }),
    ).toThrow("seven different keys");
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_SERVICE_SECRET_FILE: keyFile(same),
        CONSENT_AUDIT_KEY_FILE: keyFile(same),
      }),
    ).toThrow("seven different keys");
  });

  it("reads the audit key only from a 0600 file, distinct from the other keys", () => {
    expect(loadEnv(base()).auditKey).toHaveLength(32);
    expect(() => loadEnv({ ...base(), CONSENT_AUDIT_KEY: key() })).toThrow(
      "must not be set in the environment",
    );
    expect(() =>
      loadEnv({ ...base(), CONSENT_AUDIT_KEY_FILE: keyFile(key(), 0o604) }),
    ).toThrow("chmod 600");
    const same = key();
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_DATA_KEY_FILE: keyFile(same),
        CONSENT_AUDIT_KEY_FILE: keyFile(same),
      }),
    ).toThrow("seven different keys");
  });

  it("reads the browser session key only from a 0600 file, distinct from the other keys", () => {
    expect(loadEnv(base()).sessionSecret).toHaveLength(32);
    expect(() => loadEnv({ ...base(), CONSENT_SESSION_SECRET: key() })).toThrow(
      "must not be set in the environment",
    );
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_SESSION_SECRET_FILE: keyFile(key(), 0o640),
      }),
    ).toThrow("chmod 600");
    const same = key();
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_DATA_KEY_FILE: keyFile(same),
        CONSENT_SESSION_SECRET_FILE: keyFile(same),
      }),
    ).toThrow("seven different keys");
  });

  it("reads the forwarder key only from a 0600 file, distinct from the other keys", () => {
    expect(loadEnv(base()).forwarderSecret).toHaveLength(32);
    expect(() =>
      loadEnv({ ...base(), CONSENT_FORWARDER_SECRET: key() }),
    ).toThrow("must not be set in the environment");
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_FORWARDER_SECRET_FILE: keyFile(key(), 0o640),
      }),
    ).toThrow("chmod 600");
    const same = key();
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_SESSION_SECRET_FILE: keyFile(same),
        CONSENT_FORWARDER_SECRET_FILE: keyFile(same),
      }),
    ).toThrow("seven different keys");
  });

  it("reads the VAPID key only from a 0600 file, a P-256 key distinct from the other keys", () => {
    expect(loadEnv(base()).vapidKey).toHaveLength(32);
    expect(() => loadEnv({ ...base(), CONSENT_VAPID_KEY: vapidKey() })).toThrow(
      "CONSENT_VAPID_KEY must not be set in the environment",
    );
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_VAPID_KEY_FILE: keyFile(vapidKey(), 0o640),
      }),
    ).toThrow("chmod 600");
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_VAPID_KEY_FILE: keyFile(
          Buffer.alloc(32, 0xff).toString("base64"),
        ),
      }),
    ).toThrowError(
      /^vapid\.key is not a valid key\. Run pnpm consent:setup --rotate vapid\.key\.$/,
    );
    const same = vapidKey();
    expect(() =>
      loadEnv({
        ...base(),
        CONSENT_SESSION_SECRET_FILE: keyFile(same),
        CONSENT_VAPID_KEY_FILE: keyFile(same),
      }),
    ).toThrow("seven different keys");
    expect(() =>
      loadEnv({ ...base(), CONSENT_VAPID_KEY_FILE: missing }),
    ).toThrowError(/^vapid\.key is missing\. Run pnpm consent:setup\.$/);
  });

  it("says how to create a missing forwarder key", () => {
    expect(() =>
      loadEnv({ ...base(), CONSENT_FORWARDER_SECRET_FILE: missing }),
    ).toThrowError(/^forwarder\.key is missing\. Run pnpm consent:setup\.$/);
  });

  it("CONSENT_BROWSER_APPROVALS was removed: any value still loads, with one warning, and turns nothing on", () => {
    expect(loadEnv(base()).warnings).not.toContain(BROWSER_APPROVALS_REMOVED);
    for (const value of ["on", "off", "junk", ""]) {
      const env = loadEnv({ ...base(), CONSENT_BROWSER_APPROVALS: value });
      expect(env.warnings, value).toContain(BROWSER_APPROVALS_REMOVED);
      expect(env, value).not.toHaveProperty("browserApprovals");
    }
    expect(BROWSER_APPROVALS_REMOVED).toBe(
      "CONSENT_BROWSER_APPROVALS was removed: approve in your terminal or on a paired phone (docs/phone.md).",
    );
  });

  it("serves the approvals app on localhost by default; the passkey RP ID is its hostname", () => {
    const env = loadEnv(base());
    expect(env.webOrigins).toEqual(["http://localhost:3000"]);
    expect(env.rpId).toBe("localhost");
    const two = loadEnv({
      ...base(),
      CONSENT_WEB_ORIGINS:
        "https://box.tail1.ts.net, https://box.tail1.ts.net:8443/",
    });
    expect(two.webOrigins).toEqual([
      "https://box.tail1.ts.net",
      "https://box.tail1.ts.net:8443",
    ]);
    expect(two.rpId).toBe("box.tail1.ts.net");
  });

  it("refuses web origins a passkey cannot work with", () => {
    const bad = (CONSENT_WEB_ORIGINS: string, message: string) =>
      expect(() => loadEnv({ ...base(), CONSENT_WEB_ORIGINS })).toThrow(
        message,
      );
    bad("http://127.0.0.1:3000", "not an IP address");
    bad("http://[::1]:3000", "not an IP address");
    bad("http://box.local:3000", "https");
    bad("http://localhost:3000,https://other.example", "one hostname");
    bad("http://localhost:3000/app", "an origin");
    bad("ftp://localhost", "https");
    bad("", "CONSENT_WEB_ORIGINS");
  });

  it("refuses Better Auth telemetry", () => {
    expect(() => loadEnv({ ...base(), BETTER_AUTH_TELEMETRY: "1" })).toThrow(
      "telemetry",
    );
    expect(() => loadEnv({ ...base(), BETTER_AUTH_TELEMETRY: "true" })).toThrow(
      "telemetry",
    );
    expect(loadEnv({ ...base(), BETTER_AUTH_TELEMETRY: "0" }).rpId).toBe(
      "localhost",
    );
  });

  it("warns when one role does both migrations and runtime", () => {
    expect(loadEnv(base()).warnings).toEqual([]);
    expect(
      loadEnv({ ...base(), CONSENT_MIGRATION_DATABASE_URL_FILE: missing })
        .warnings?.[0],
    ).toContain("MIGRATION_DATABASE_URL is not set");
  });

  it("refuses bad URLs without echoing them", () => {
    const secret = "postgres-password-123";
    let message = "";
    try {
      loadEnv({
        ...base(),
        CONSENT_DATABASE_URL_FILE: keyFile(`mysql://u:${secret}@h/db`),
      });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("DATABASE_URL");
    expect(message).not.toContain(secret);
  });

  it("reads the database URLs, the Redis password and the data key from 0600 files", () => {
    const env = loadEnv(base());
    expect(env.databaseUrl).toBe(
      "postgres://consent:pw@127.0.0.1:5432/consent",
    );
    expect(env.migrationDatabaseUrl).toBe(
      "postgres://owner:pw@127.0.0.1:5432/consent",
    );
    // The password goes into the URL in memory, encoded; ioredis decodes it.
    expect(env.redisUrl).toBe("redis://:redis%20pw%2F1@127.0.0.1:6379");
    expect(decodeURIComponent(new URL(env.redisUrl).password)).toBe(
      "redis pw/1",
    );
    expect(() =>
      loadEnv({ ...base(), CONSENT_DATABASE_URL_FILE: keyFile("x", 0o644) }),
    ).toThrow("chmod 600");
    expect(() =>
      loadEnv({ ...base(), CONSENT_DATABASE_URL_FILE: keyFile("  ") }),
    ).toThrow("is empty");
  });

  it("takes Postgres over a unix socket with peer auth (no password at all)", () => {
    const socket = "postgresql://consent_app@%2Frun%2Fpostgresql/consent";
    expect(
      loadEnv({ ...base(), CONSENT_DATABASE_URL_FILE: keyFile(socket) })
        .databaseUrl,
    ).toBe(socket);
  });

  it("refuses Redis without a password", () => {
    expect(() =>
      loadEnv({ ...base(), CONSENT_REDIS_PASSWORD_FILE: missing }),
    ).toThrow("Redis requires a password");
  });

  it.each([
    ["DATABASE_URL", "postgres://consent:pw@127.0.0.1:5432/consent"],
    ["MIGRATION_DATABASE_URL", "postgres://owner:pw@127.0.0.1:5432/consent"],
    ["CONSENT_DATA_KEY", key()],
    ["REDIS_URL", "redis://:pw@127.0.0.1:6379"],
  ])(
    "refuses %s with a credential in the environment, unless the dev flag is set (warned)",
    (name, value) => {
      expect(() => loadEnv({ ...base(), [name]: value })).toThrow(
        "where an agent may read",
      );
      const env = loadEnv({
        ...base(),
        [name]: value,
        CONSENT_DEV_SECRETS_IN_ENV: "1",
      });
      expect(env.warnings?.join("\n")).toContain("for development only");
    },
  );
});

describe("CONSENT_CONTAINER", () => {
  /** As `up` starts the API: the runtime role's URL, and no owner's. */
  const inContainer = (
    url = "postgres://consent:pw@127.0.0.1:5432/consent",
  ) => ({
    ...base(),
    CONSENT_CONTAINER: "1",
    CONSENT_DATABASE_URL_FILE: keyFile(url),
    CONSENT_MIGRATION_DATABASE_URL_FILE: missing,
  });
  const elsewhere = [
    "postgresql://consent_app@%2Frun%2Fpostgresql/consent",
    "postgres://consent:s3cret-pw@db.example.com:5432/consent",
    "postgres://consent:s3cret-pw@127.0.0.2/consent",
    "postgres://consent:s3cret-pw@127.0.0.1.example.com/consent",
    "postgres:///consent",
    // pg takes its address from these options before the one in the URL.
    "postgres://consent:s3cret-pw@127.0.0.1:5432/consent?host=db.example.com",
    "postgres://consent:s3cret-pw@127.0.0.1:5432/consent?sslmode=disable&port=6000",
  ];

  it("changes nothing when it is not set: both URLs are used as written, wherever they lead", () => {
    for (const url of [
      "postgres://my%20user:p%40ss@127.0.0.1:5433/my-db?sslmode=disable",
      ...elsewhere,
    ]) {
      const env = {
        ...base(),
        CONSENT_DATABASE_URL_FILE: keyFile(url),
        CONSENT_MIGRATION_DATABASE_URL_FILE: keyFile(url),
      };
      expect(loadEnv(env)).toMatchObject({
        databaseUrl: url,
        migrationDatabaseUrl: url,
        host: "127.0.0.1",
      });
      expect(loadEnv(env)).not.toHaveProperty("container");
    }
  });

  it("listens on every address of the container, and only on this machine without the setting", () => {
    expect(loadEnv(inContainer()).host).toBe("0.0.0.0");
    expect(loadEnv(base()).host).toBe("127.0.0.1");
    for (const env of [inContainer(), base()])
      expect(loadEnv({ ...env, API_HOST: "127.0.0.3" }).host).toBe("127.0.0.3");
  });

  it("is 1 or not set: anything else is refused", () => {
    for (const value of ["", "0", "true", "yes", " 1", "11"]) {
      expect(() => loadEnv({ ...base(), CONSENT_CONTAINER: value })).toThrow(
        "CONSENT_CONTAINER",
      );
      expect(() =>
        loadMigrationEnv({ ...base(), CONSENT_CONTAINER: value }),
      ).toThrow("CONSENT_CONTAINER");
    }
  });

  it("reaches Postgres by its container name, and changes nothing else in the URL or its file", () => {
    for (const [written, used] of [
      [
        "postgres://consent:pw@127.0.0.1:5432/consent",
        "postgres://consent:pw@consent-layer-postgres:5432/consent",
      ],
      // Custom names and port from v0.1.0; the port was only the host's.
      [
        "postgresql://my%20app:p%40ss%2Fw%3Ard@localhost:15432/my%20db?sslmode=disable&application_name=x%26y",
        "postgresql://my%20app:p%40ss%2Fw%3Ard@consent-layer-postgres:5432/my%20db?sslmode=disable&application_name=x%26y",
      ],
      [
        "postgres://u:p@LOCALHOST/db",
        "postgres://u:p@consent-layer-postgres:5432/db",
      ],
      // Not encoded, as someone may have typed it: every byte stays.
      [
        "postgres://u:a@b$&c'd%zz e@[::1]:5432/db",
        "postgres://u:a@b$&c'd%zz e@consent-layer-postgres:5432/db",
      ],
      [
        "postgres://u@127.0.0.1/db@127.0.0.1",
        "postgres://u@consent-layer-postgres:5432/db@127.0.0.1",
      ],
    ] as const) {
      const env = inContainer(written);
      const api = loadEnv(env);
      expect(api.databaseUrl).toBe(used);
      expect(api.container).toBe(true);
      expect(new URL(api.databaseUrl).host).toBe("consent-layer-postgres:5432");
      const owner = keyFile(written);
      expect(
        loadMigrationEnv({
          ...env,
          CONSENT_MIGRATION_DATABASE_URL_FILE: owner,
        }),
      ).toMatchObject({ databaseUrl: used, migrationDatabaseUrl: used });
      for (const file of [env.CONSENT_DATABASE_URL_FILE, owner])
        expect(readFileSync(file, "utf8")).toBe(`${written}\n`);
    }
  });

  it("refuses a socket or another server, without echoing the URL", () => {
    for (const url of elsewhere)
      for (const load of [
        () => loadEnv(inContainer(url)),
        () => loadMigrationEnv({ ...base(), ...inContainer(url) }),
        () =>
          loadMigrationEnv({
            ...inContainer(),
            CONSENT_MIGRATION_DATABASE_URL_FILE: keyFile(url),
          }),
      ]) {
        let message = "";
        try {
          load();
        } catch (err) {
          message = (err as Error).message;
        }
        expect(message, url).toMatch(/DATABASE_URL must name this machine/);
        expect(message).not.toMatch(/s3cret|example\.com/);
      }
  });

  it("refuses the API the owner's URL, from a file or the environment", () => {
    expect(loadEnv(inContainer())).not.toHaveProperty("migrationDatabaseUrl");
    // Nor the warning that one role does both: here it cannot.
    expect(loadEnv(inContainer()).warnings).toEqual([]);
    const secret = "postgres://owner:s3cret-pw@127.0.0.1:5432/consent";
    for (const given of [
      { CONSENT_MIGRATION_DATABASE_URL_FILE: keyFile(secret) },
      // Not readable, or a directory a container engine made: still not for the API.
      { CONSENT_MIGRATION_DATABASE_URL_FILE: keyFile(secret, 0o000) },
      { CONSENT_MIGRATION_DATABASE_URL_FILE: dir },
      { MIGRATION_DATABASE_URL: secret, CONSENT_DEV_SECRETS_IN_ENV: "1" },
    ]) {
      let message = "";
      try {
        loadEnv({ ...inContainer(), ...given });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain("must not get the database owner's URL");
      expect(message).not.toContain("s3cret");
    }
  });
});

describe("loadMigrationEnv", () => {
  it("runs in container mode only", () => {
    expect(() => loadMigrationEnv(base())).toThrow(
      "The migration step runs in its container only",
    );
  });

  it("needs both database URLs and nothing else", () => {
    const {
      CONSENT_DATABASE_URL_FILE,
      CONSENT_MIGRATION_DATABASE_URL_FILE: owner,
    } = base();
    const only = {
      CONSENT_CONTAINER: "1",
      CONSENT_DATABASE_URL_FILE,
      CONSENT_MIGRATION_DATABASE_URL_FILE: owner,
    };
    expect(loadMigrationEnv(only)).toEqual({
      databaseUrl: "postgres://consent:pw@consent-layer-postgres:5432/consent",
      migrationDatabaseUrl:
        "postgres://owner:pw@consent-layer-postgres:5432/consent",
      warnings: [],
    });
    for (const name of Object.keys(only).slice(1))
      expect(() => loadMigrationEnv({ ...only, [name]: missing })).toThrow(
        `${name}: cannot read`,
      );
    expect(() =>
      loadMigrationEnv({
        ...only,
        CONSENT_MIGRATION_DATABASE_URL_FILE: keyFile("postgres://x", 0o644),
      }),
    ).toThrow("chmod 600");
  });
});
