/**
 * `pnpm consent:phone check`: can the phone reach the app the way docs/phone.md sets it up
 * (Tailscale Serve, one https origin, never Funnel)? It reads `tailscale status --json` and
 * `tailscale serve status --json` and changes nothing.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  consentCommand,
  forTerminal,
  inPackage,
  isEntry,
  projectDirectory,
} from "@consent-layer/core";
import { z } from "zod";
import { cliEnv } from "./cli-env.js";

/** `next start -p 3000` (apps/web/package.json). */
const APP_PORT = 3000;
const TIMEOUT_MS = 10_000;

/** A problem makes the check exit 1; a warning is worth knowing, not a failure. */
export interface PhoneFinding {
  level: "ok" | "warning" | "problem";
  text: string;
}
type Finding = PhoneFinding;

interface Settings {
  webOrigins: string[];
  appPort: number;
  apiPort: number;
}

const ok = (text: string): Finding => ({ level: "ok", text });
const problem = (text: string): Finding => ({ level: "problem", text });
const warning = (text: string): Finding => ({ level: "warning", text });
const unreadable = (command: string) =>
  problem(
    `Couldn't read Tailscale's answer (${command}). Update Tailscale, then run this again.`,
  );

const State = z.looseObject({ BackendState: z.string() });
const Self = z.looseObject({ Self: z.looseObject({ DNSName: z.string() }) });
/** `ipn.ServeConfig`, the parts the check reads. */
const ServeConfig = z.looseObject({
  TCP: z
    .record(z.string(), z.looseObject({ TCPForward: z.string().optional() }))
    .optional(),
  Web: z
    .record(
      z.string(),
      z.looseObject({
        Handlers: z
          .record(z.string(), z.looseObject({ Proxy: z.string().optional() }))
          .optional(),
      }),
    )
    .optional(),
  AllowFunnel: z.record(z.string(), z.boolean()).optional(),
});
/** With `Foreground`: what each `tailscale serve`/`funnel` running in a terminal publishes. */
const Serve = ServeConfig.extend({
  Foreground: z.record(z.string(), ServeConfig).optional(),
});
const FOREGROUND =
  "It comes from a tailscale serve or funnel running in a terminal: stop it there (Ctrl-C).";
const LOOPBACK =
  "The API must stay on loopback: the phone reaches it through the app.";

/** Tailscale's state and this machine's name (`host`, only when it is running and named). */
function checkStatus(input: Settings & { status: unknown }): {
  findings: Finding[];
  host?: string;
} {
  const state = State.safeParse(input.status);
  if (!state.success)
    return { findings: [unreadable("tailscale status --json")] };
  if (state.data.BackendState !== "Running")
    return {
      findings: [
        problem("Tailscale isn't running. Start it, then run this again."),
      ],
    };
  const self = Self.safeParse(input.status);
  const host = self.success
    ? self.data.Self.DNSName.replace(/\.$/, "").toLowerCase()
    : "";
  if (!host) return { findings: [unreadable("tailscale status --json")] };
  const origin = `https://${host}`;
  const origins = input.webOrigins;
  return {
    host,
    findings: [
      ok("Tailscale is running."),
      origins.length === 1 && origins[0] === origin
        ? ok(`CONSENT_WEB_ORIGINS is ${origin}.`)
        : problem(
            `CONSENT_WEB_ORIGINS is ${origins.join(",") || "not set"}; for the phone it must be exactly ${origin} (one origin: the computer opens it too). ${inPackage ? `Run: CONSENT_WEB_ORIGINS=${origin} ${consentCommand("up")}` : "Set it, then restart the API and the app."}`,
          ),
    ],
  };
}

/** Where `https://<host>` goes, what else Serve publishes, and Funnel. */
function checkServe(
  input: Settings & { serve: unknown },
  host: string,
): Finding[] {
  const serve = Serve.safeParse(input.serve);
  if (!serve.success) return [unreadable("tailscale serve status --json")];
  const origin = `https://${host}`;
  const mine = `${host}:443`;
  // The background config and every foreground one: all of them are served at once.
  const configs = [
    { config: serve.data, foreground: false },
    ...Object.values(serve.data.Foreground ?? {}).map((config) => ({
      config,
      foreground: true,
    })),
  ];
  const fix = `Run: tailscale serve --bg http://127.0.0.1:${input.appPort}`;
  const app = [
    `http://127.0.0.1:${input.appPort}`,
    `http://localhost:${input.appPort}`,
  ];
  const toApi = (target: string | undefined) => {
    if (!target) return false;
    if (/^\d+$/.test(target)) return Number(target) === input.apiPort;
    const url = URL.parse(target.includes("://") ? target : `http://${target}`);
    return url !== null && Number(url.port) === input.apiPort;
  };

  const findings: Finding[] = [];
  const roots = configs.flatMap(({ config }) => {
    const root = config.Web?.[mine]?.Handlers?.["/"];
    return root ? [root] : [];
  });
  if (roots.length === 0)
    findings.push(
      problem(`Tailscale Serve doesn't send ${origin} to the app. ${fix}`),
    );
  for (const root of roots)
    if (toApi(root.Proxy)) {
      // said below, with every other handler to the API
    } else if (root.Proxy === undefined)
      findings.push(
        problem(`${origin} goes to something other than the app. ${fix}`),
      );
    else if (app.includes(root.Proxy))
      findings.push(ok(`${origin} goes to the app (${root.Proxy}).`));
    else
      findings.push(
        problem(`${origin} goes to ${root.Proxy}, not the app. ${fix}`),
      );

  for (const { config, foreground } of configs) {
    for (const [hostPort, site] of Object.entries(config.Web ?? {}))
      for (const [path, handler] of Object.entries(site.Handlers ?? {})) {
        const url = `https://${hostPort.replace(/:443$/, "")}${path === "/" ? "" : path}`;
        if (toApi(handler.Proxy))
          findings.push(
            problem(
              `${url} goes to the API (${handler.Proxy}). ${LOOPBACK} ${foreground ? FOREGROUND : "Remove that handler (tailscale serve status shows it)."}`,
            ),
          );
        else if (hostPort === mine && path !== "/")
          findings.push(
            problem(
              `${url} goes to another service: it shares the app's origin and its cookies. ${foreground ? FOREGROUND : `Remove it: tailscale serve --https=443 --set-path=${path} off`}`,
            ),
          );
      }
    for (const [port, handler] of Object.entries(config.TCP ?? {}))
      if (toApi(handler.TCPForward))
        findings.push(
          problem(
            `Port ${port} forwards TCP to the API (${handler.TCPForward}). ${LOOPBACK} ${foreground ? FOREGROUND : `Remove it: tailscale serve --tcp=${port} off`}`,
          ),
        );
  }

  const funnel = [
    ...new Set(
      configs.flatMap(({ config }) =>
        Object.entries(config.AllowFunnel ?? {})
          .filter(([, on]) => on)
          .map(([hostPort]) => hostPort),
      ),
    ),
  ];
  for (const hostPort of funnel) {
    const [name, port] = [
      hostPort.slice(0, hostPort.lastIndexOf(":")),
      hostPort.slice(hostPort.lastIndexOf(":") + 1),
    ];
    findings.push(
      problem(
        hostPort === mine
          ? "Funnel is on: the app is on the public internet. Turn it off: tailscale funnel reset."
          : name === host
            ? `Funnel is on for ${hostPort}: a public service on this machine's name receives the approvals app's cookies. Turn it off unless you mean it: tailscale funnel --https=${port} off`
            : `Funnel is on for ${hostPort}: that service is on the public internet. Turn it off unless you mean it (docs/phone.md: never Funnel).`,
      ),
    );
  }
  if (funnel.length === 0) findings.push(ok("Funnel is off."));

  // TCP is this machine's (every name it has); Web is per name. A cookie goes to every port of a
  // name, so each other port served here gets the app's cookies, inside the tailnet.
  const ports = new Set(
    configs.flatMap(({ config }) => [
      ...Object.keys(config.TCP ?? {}),
      ...Object.keys(config.Web ?? {})
        .filter((hostPort) => hostPort.startsWith(`${host}:`))
        .map((hostPort) => hostPort.slice(host.length + 1)),
    ]),
  );
  for (const port of [...ports].sort((a, b) => Number(a) - Number(b)))
    if (port !== "443" && !funnel.includes(`${host}:${port}`))
      findings.push(
        warning(
          `Port ${port} on this address also receives the app's cookies (tailnet only). If you don't need it, remove it (tailscale serve status shows it).`,
        ),
      );
  return findings;
}

/** Every finding for Tailscale's two answers, as `tailscale ... --json` printed them. */
export function checkPhone(
  input: Settings & { status: unknown; serve: unknown },
): Finding[] {
  const { findings, host } = checkStatus(input);
  return host === undefined
    ? findings
    : [...findings, ...checkServe(input, host)];
}

/** `tailscale <args>`, no shell, 10 s at most, its output parsed as JSON. */
export async function runTailscale(args: string[]): Promise<unknown> {
  const { stdout } = await promisify(execFile)("tailscale", args, {
    timeout: TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    encoding: "utf8",
  });
  return JSON.parse(stdout);
}

/** What a failed `tailscale` run means for the person running the check. */
function failure(args: string[], err: unknown): Finding {
  const command = `tailscale ${args.join(" ")}`;
  const e = err as { code?: unknown; killed?: boolean; name?: string };
  if (e.code === "ENOENT")
    return problem("Tailscale isn't installed here. See docs/phone.md.");
  if (e.killed)
    return problem(
      `${command} didn't answer within ${TIMEOUT_MS / 1000} seconds. Check that Tailscale is running, then run this again.`,
    );
  if (e.name === "SyntaxError") return unreadable(command);
  return problem(
    `${command} failed (${typeof e.code === "number" ? `exit ${e.code}` : (e.name ?? "error")}). Check that Tailscale is running (tailscale status), then run this again.`,
  );
}

/** Asks Tailscale (status first; serve status only once it is running and named) and checks. */
export async function checkTailscale(
  settings: Settings,
  run: (args: string[]) => Promise<unknown> = runTailscale,
): Promise<Finding[]> {
  const ask = async (
    args: string[],
  ): Promise<{ value: unknown } | { failed: Finding }> => {
    try {
      return { value: await run(args) };
    } catch (err) {
      return { failed: failure(args, err) };
    }
  };
  const status = await ask(["status", "--json"]);
  if ("failed" in status) return [status.failed];
  const { findings, host } = checkStatus({ ...settings, status: status.value });
  if (host === undefined) return findings;
  const serve = await ask(["serve", "status", "--json"]);
  return [
    ...findings,
    ...("failed" in serve
      ? [serve.failed]
      : checkServe({ ...settings, serve: serve.value }, host)),
  ];
}

const LABEL = {
  ok: "ok     ",
  warning: "WARNING",
  problem: "PROBLEM",
} as const;

/** The report, one safe line per finding, and how many problems there were. */
export function phoneReport(findings: Finding[]): {
  lines: string[];
  problems: number;
} {
  const problems = findings.filter((f) => f.level === "problem").length;
  const warnings = findings.filter((f) => f.level === "warning").length;
  return {
    lines: [
      "Consent Layer phone check: reaching the app from your phone (docs/phone.md)",
      ...findings.map((f) => `  ${LABEL[f.level]} ${forTerminal(f.text, 600)}`),
      problems
        ? `${problems} problem(s). Each says what to change.`
        : warnings
          ? `Ready for the phone, with ${warnings} warning(s) above.`
          : "Ready for the phone.",
    ],
    problems,
  };
}

/** The terminal command: `phone check`. */
export async function main(args: string[]): Promise<void> {
  if (args.length !== 1 || args[0] !== "check") {
    console.error(`Usage: ${consentCommand("phone check")}`);
    process.exitCode = 2;
  } else {
    try {
      const settings = cliEnv(process.env, projectDirectory());
      // As the API reads it (core parseWebOrigins), without refusing what it would refuse.
      const webOrigins = (settings.webOrigins ?? "http://localhost:3000")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const apiPort = Number(new URL(settings.apiUrl).port);
      const { lines, problems } = phoneReport(
        await checkTailscale({ webOrigins, appPort: APP_PORT, apiPort }),
      );
      for (const line of lines) console.log(line);
      process.exitCode = problems ? 1 : 0;
    } catch (err) {
      console.error(
        forTerminal(err instanceof Error ? err.message : String(err), 300),
      );
      process.exitCode = 1;
    }
  }
}

if (isEntry(import.meta.url)) await main(process.argv.slice(2));
