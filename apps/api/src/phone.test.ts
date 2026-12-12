import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type PhoneFinding,
  checkPhone,
  checkTailscale,
  phoneReport,
} from "./phone.js";

const HOST = "laptop.tail1234.ts.net";
const ORIGIN = `https://${HOST}`;

/** `tailscale status --json`, the fields the check reads (Tailscale prints many more). */
const status = (over: Record<string, unknown> = {}) => ({
  BackendState: "Running",
  Self: { DNSName: `${HOST}.`, HostName: "laptop" },
  MagicDNSSuffix: "tail1234.ts.net",
  ...over,
});

/** `tailscale serve status --json` (`ipn.ServeConfig`) for `tailscale serve --bg <proxy>`. */
const serve = (
  handlers: Record<string, unknown> = {
    "/": { Proxy: "http://127.0.0.1:3000" },
  },
  over: Record<string, unknown> = {},
) => ({
  TCP: { "443": { HTTPS: true } },
  Web: { [`${HOST}:443`]: { Handlers: handlers } },
  ...over,
});

/** Saved `tailscale serve status --json` answers (test/fixtures/tailscale). */
const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(`../test/fixtures/tailscale/${name}.json`, import.meta.url),
      "utf8",
    ),
  );
const FOREGROUND =
  "It comes from a tailscale serve or funnel running in a terminal: stop it there (Ctrl-C).";

const check = (over: Partial<Parameters<typeof checkPhone>[0]> = {}) =>
  checkPhone({
    webOrigins: [ORIGIN],
    appPort: 3000,
    apiPort: 3001,
    status: status(),
    serve: serve(),
    ...over,
  });
const problems = (findings: PhoneFinding[]) =>
  findings.filter((f) => f.level === "problem").map((f) => f.text);
const warnings = (findings: PhoneFinding[]) =>
  findings.filter((f) => f.level === "warning").map((f) => f.text);

describe("checkPhone", () => {
  it("the documented setup: every finding ok", () => {
    const findings = check();
    expect(problems(findings)).toEqual([]);
    expect(findings.map((f) => f.text)).toEqual([
      "Tailscale is running.",
      `CONSENT_WEB_ORIGINS is ${ORIGIN}.`,
      `${ORIGIN} goes to the app (http://127.0.0.1:3000).`,
      "Funnel is off.",
    ]);
    // localhost works as well as 127.0.0.1.
    expect(
      problems(
        check({ serve: serve({ "/": { Proxy: "http://localhost:3000" } }) }),
      ),
    ).toEqual([]);
  });

  it("Tailscale not running: one problem, nothing else checked", () => {
    for (const state of ["Stopped", "NeedsLogin", "Starting"])
      expect(check({ status: status({ BackendState: state }) })).toEqual([
        {
          level: "problem",
          text: "Tailscale isn't running. Start it, then run this again.",
        },
      ]);
  });

  it("an answer it can't read is a problem, never ok", () => {
    const unreadable = (what: string) => ({
      level: "problem",
      text: `Couldn't read Tailscale's answer (tailscale ${what} --json). Update Tailscale, then run this again.`,
    });
    for (const bad of [
      null,
      "Running",
      [],
      {},
      { BackendState: "Running" },
      status({ Self: { DNSName: "" } }),
    ])
      expect(check({ status: bad })).toEqual([unreadable("status")]);
    for (const bad of [
      null,
      "x",
      [],
      { Web: "x" },
      { Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: 3 } } } } },
      { AllowFunnel: { [`${HOST}:443`]: "yes" } },
    ]) {
      const findings = check({ serve: bad });
      expect(findings.at(-1)).toEqual(unreadable("serve status"));
      expect(findings.map((f) => f.text)).not.toContain("Funnel is off.");
    }
  });

  it("CONSENT_WEB_ORIGINS must be exactly this machine's https name: the problem names both", () => {
    for (const origins of [
      ["http://localhost:3000"],
      [`http://${HOST}`],
      [`${ORIGIN}/`],
      [`${ORIGIN}:443`],
      [ORIGIN, "http://localhost:3000"],
      ["https://other.tail1234.ts.net"],
      [],
    ]) {
      const found = problems(check({ webOrigins: origins }));
      expect(found, origins.join(",")).toEqual([
        `CONSENT_WEB_ORIGINS is ${origins.join(",") || "not set"}; for the phone it must be exactly ${ORIGIN} (one origin: the computer opens it too). Set it, then restart the API and the app.`,
      ]);
    }
    // Tailscale's name is matched without its trailing dot, in any case.
    expect(
      problems(
        check({
          status: status({ Self: { DNSName: `${HOST.toUpperCase()}.` } }),
        }),
      ),
    ).toEqual([]);
  });

  it("Serve must send / on this machine's name to the app, and only there", () => {
    const fix = `Run: tailscale serve --bg http://127.0.0.1:3000`;
    expect(problems(check({ serve: {} }))).toEqual([
      `Tailscale Serve doesn't send ${ORIGIN} to the app. ${fix}`,
    ]);
    expect(
      problems(
        check({
          serve: serve({ "/admin": { Proxy: "http://127.0.0.1:3000" } }),
        }),
      ),
    ).toEqual([
      `Tailscale Serve doesn't send ${ORIGIN} to the app. ${fix}`,
      `${ORIGIN}/admin goes to another service: it shares the app's origin and its cookies. Remove it: tailscale serve --https=443 --set-path=/admin off`,
    ]);
    for (const proxy of [
      "http://127.0.0.1:8080",
      "http://192.168.1.5:3000",
      "https://127.0.0.1:3000",
      "http://127.0.0.1:3000/x",
    ])
      expect(
        problems(check({ serve: serve({ "/": { Proxy: proxy } }) })),
        proxy,
      ).toEqual([`${ORIGIN} goes to ${proxy}, not the app. ${fix}`]);
    expect(
      problems(check({ serve: serve({ "/": { Text: "hello" } }) })),
    ).toEqual([`${ORIGIN} goes to something other than the app. ${fix}`]);
  });

  it("another path on the app's name is a problem: it shares the app's origin and its cookies", () => {
    expect(
      problems(
        check({
          serve: serve({
            "/": { Proxy: "http://127.0.0.1:3000" },
            "/grafana": { Proxy: "http://127.0.0.1:9000" },
          }),
        }),
      ),
    ).toEqual([
      `${ORIGIN}/grafana goes to another service: it shares the app's origin and its cookies. Remove it: tailscale serve --https=443 --set-path=/grafana off`,
    ]);
  });

  it("a handler to the API's port, anywhere: the API must stay on loopback", () => {
    const api =
      "The API must stay on loopback: the phone reaches it through the app. Remove that handler (tailscale serve status shows it).";
    expect(
      problems(
        check({ serve: serve({ "/": { Proxy: "http://127.0.0.1:3001" } }) }),
      ),
    ).toEqual([`${ORIGIN} goes to the API (http://127.0.0.1:3001). ${api}`]);
    expect(
      problems(
        check({
          serve: serve(undefined, {
            Web: {
              [`${HOST}:443`]: {
                Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } },
              },
              [`${HOST}:8443`]: {
                Handlers: { "/": { Proxy: "http://localhost:3001" } },
              },
            },
          }),
        }),
      ),
    ).toEqual([
      `https://${HOST}:8443 goes to the API (http://localhost:3001). ${api}`,
    ]);
  });

  it("a TCP forward to the API's port, in the background or the foreground: a problem", () => {
    expect(
      problems(check({ serve: fixture("serve-tcp-forward-api") })),
    ).toEqual([
      "Port 3001 forwards TCP to the API (127.0.0.1:3001). The API must stay on loopback: the phone reaches it through the app. Remove it: tailscale serve --tcp=3001 off",
    ]);
    expect(
      problems(check({ serve: fixture("serve-foreground-tcp-forward-api") })),
    ).toEqual([
      `Port 9443 forwards TCP to the API (localhost:3001). The API must stay on loopback: the phone reaches it through the app. ${FOREGROUND}`,
    ]);
    // A bare port is the API's port too.
    expect(
      problems(
        check({
          serve: serve(undefined, {
            TCP: { "443": { HTTPS: true }, "7000": { TCPForward: "3001" } },
          }),
        }),
      ),
    ).toHaveLength(1);
  });

  it("reads what a tailscale serve or funnel running in a terminal (Foreground) publishes too", () => {
    // `tailscale serve 3000` in a terminal: the app, while it runs.
    expect(problems(check({ serve: fixture("serve-foreground-app") }))).toEqual(
      [],
    );
    // `tailscale funnel 3000` in a terminal: on the public internet.
    expect(
      problems(check({ serve: fixture("serve-foreground-funnel") })),
    ).toEqual([
      "Funnel is on: the app is on the public internet. Turn it off: tailscale funnel reset.",
    ]);
    // A second serve, in a terminal, to the API.
    expect(problems(check({ serve: fixture("serve-foreground-api") }))).toEqual(
      [
        `https://${HOST}:8443 goes to the API (http://127.0.0.1:3001). The API must stay on loopback: the phone reaches it through the app. ${FOREGROUND}`,
      ],
    );
    // A foreground config Tailscale's schema doesn't match: can't read, never ok.
    expect(
      problems(check({ serve: { ...serve(), Foreground: { s: { TCP: 1 } } } })),
    ).toEqual([
      "Couldn't read Tailscale's answer (tailscale serve status --json). Update Tailscale, then run this again.",
    ]);
  });

  it("Funnel on the app's name and port is a problem; on any other of this machine's, too", () => {
    expect(
      problems(
        check({
          serve: serve(undefined, { AllowFunnel: { [`${HOST}:443`]: true } }),
        }),
      ),
    ).toEqual([
      "Funnel is on: the app is on the public internet. Turn it off: tailscale funnel reset.",
    ]);
    expect(
      problems(
        check({
          serve: serve(undefined, { AllowFunnel: { [`${HOST}:8443`]: true } }),
        }),
      ),
    ).toEqual([
      `Funnel is on for ${HOST}:8443: a public service on this machine's name receives the approvals app's cookies. Turn it off unless you mean it: tailscale funnel --https=8443 off`,
    ]);
    // A Funnel port is that problem only, not also the tailnet-only warning.
    expect(
      warnings(
        check({
          serve: serve(undefined, {
            TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true } },
            AllowFunnel: { [`${HOST}:8443`]: true },
          }),
        }),
      ),
    ).toEqual([]);
    expect(
      check({
        serve: serve(undefined, { AllowFunnel: { [`${HOST}:443`]: false } }),
      }).at(-1),
    ).toEqual({ level: "ok", text: "Funnel is off." });
  });

  it("another Serve port on the app's address is a warning, not a problem: it gets the app's cookies, in the tailnet only", () => {
    const findings = check({
      serve: serve(undefined, {
        TCP: {
          "443": { HTTPS: true },
          "8443": { HTTPS: true },
          "2222": { TCPForward: "127.0.0.1:22" },
        },
        Web: {
          [`${HOST}:443`]: {
            Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } },
          },
          [`${HOST}:8443`]: {
            Handlers: { "/": { Proxy: "http://127.0.0.1:9000" } },
          },
          [`${HOST}:10000`]: {
            Handlers: { "/": { Proxy: "http://127.0.0.1:9100" } },
          },
          // Another name (a Tailscale Service): not this address.
          ["svc-other.tail1234.ts.net:8080"]: {
            Handlers: { "/": { Proxy: "http://127.0.0.1:9200" } },
          },
        },
      }),
    });
    expect(problems(findings)).toEqual([]);
    const fix =
      "If you don't need it, remove it (tailscale serve status shows it).";
    expect(warnings(findings)).toEqual([
      `Port 2222 on this address also receives the app's cookies (tailnet only). ${fix}`,
      `Port 8443 on this address also receives the app's cookies (tailnet only). ${fix}`,
      `Port 10000 on this address also receives the app's cookies (tailnet only). ${fix}`,
    ]);
    const report = phoneReport(findings);
    expect(report.problems).toBe(0);
    expect(report.lines.filter((l) => l.startsWith("  WARNING "))).toHaveLength(
      3,
    );
    expect(report.lines.at(-1)).toBe(
      "Ready for the phone, with 3 warning(s) above.",
    );
  });

  it("names from Tailscale are printed through forTerminal", () => {
    const text = phoneReport(
      check({
        status: status({ Self: { DNSName: "evil\u001b]0;x\u0007.ts.net." } }),
      }),
    ).lines.join("\n");
    expect(text).not.toContain("\u001b");
    expect(text).not.toContain("\u0007");
  });
});

describe("checkTailscale", () => {
  const settings = { webOrigins: [ORIGIN], appPort: 3000, apiPort: 3001 };
  const failing =
    (
      err: Partial<NodeJS.ErrnoException> & {
        killed?: boolean;
        code?: unknown;
      },
    ) =>
    () =>
      Promise.reject(Object.assign(new Error("failed"), err));

  it("runs status and serve status, JSON, and checks both", async () => {
    const asked: string[][] = [];
    const findings = await checkTailscale(settings, (args) => {
      asked.push(args);
      return Promise.resolve(args[0] === "status" ? status() : serve());
    });
    expect(asked).toEqual([
      ["status", "--json"],
      ["serve", "status", "--json"],
    ]);
    expect(problems(findings)).toEqual([]);
  });

  it("tailscale missing: not installed, see docs/phone.md", async () => {
    expect(await checkTailscale(settings, failing({ code: "ENOENT" }))).toEqual(
      [
        {
          level: "problem",
          text: "Tailscale isn't installed here. See docs/phone.md.",
        },
      ],
    );
  });

  it("no answer in 10 seconds, or a failing command: a problem that says which", async () => {
    expect(
      await checkTailscale(
        settings,
        failing({ killed: true, signal: "SIGTERM" } as never),
      ),
    ).toEqual([
      {
        level: "problem",
        text: "tailscale status --json didn't answer within 10 seconds. Check that Tailscale is running, then run this again.",
      },
    ]);
    expect(
      await checkTailscale(settings, failing({ code: 1 } as never)),
    ).toEqual([
      {
        level: "problem",
        text: "tailscale status --json failed (exit 1). Check that Tailscale is running (tailscale status), then run this again.",
      },
    ]);
    // Status worked, serve status failed.
    const findings = await checkTailscale(settings, (args) =>
      args[0] === "status"
        ? Promise.resolve(status())
        : failing({ code: 1 } as never)(),
    );
    expect(findings.at(-1)).toEqual({
      level: "problem",
      text: "tailscale serve status --json failed (exit 1). Check that Tailscale is running (tailscale status), then run this again.",
    });
  });

  it("output that isn't JSON: can't read, never ok", async () => {
    const findings = await checkTailscale(
      settings,
      failing({ name: "SyntaxError" }),
    );
    expect(findings).toEqual([
      {
        level: "problem",
        text: "Couldn't read Tailscale's answer (tailscale status --json). Update Tailscale, then run this again.",
      },
    ]);
  });
});

describe("phoneReport", () => {
  it("counts problems; none says so", () => {
    expect(phoneReport(check()).problems).toBe(0);
    const bad = phoneReport(check({ webOrigins: [] }));
    expect(bad.problems).toBe(1);
    expect(bad.lines.at(-1)).toBe("1 problem(s). Each says what to change.");
    expect(phoneReport(check()).lines.at(-1)).toBe("Ready for the phone.");
  });
});
