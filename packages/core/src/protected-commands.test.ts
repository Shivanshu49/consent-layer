import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ProposedAction, decide } from "./decide.js";
import type { Manifest, Risk } from "./manifest.js";
import { PolicySchema } from "./policy.js";
import { checkProtectedCommand } from "./protected-commands.js";
import type { ProtectedPaths } from "./protected-paths.js";

const spec: ProtectedPaths = {
  base_dir: "/work",
  home_dir: "/home/u",
  paths: [
    {
      path: "/home/u/.config/consent-layer/approver.key",
      label: "the approver secret file",
    },
    { path: "/secure/k/appr.key", label: "the gateway's secret file" },
    { path: "/var/lib/cl-state", label: "Consent Layer's state directory" },
    { path: "/work/manifests", label: "your Action Manifests" },
  ],
};

const shell = (command: string, s: ProtectedPaths | undefined = spec) =>
  checkProtectedCommand("shell.exec", { command }, s);

describe("checkProtectedCommand: command-running calls that reach Consent Layer itself", () => {
  it.each([
    'bash -c "pnpm consent:approve 01JABCDEFGHJKMNPQRSTVWXYZ0"',
    "script -qc 'pnpm consent:approve X' /dev/null",
    `expect -c 'spawn pnpm consent:approve X; expect "Type"; send "approve\\r"'`,
    "npm run consent:enroll",
    "pnpm consent:passkeys revoke x",
    "pnpm consent:kill-switch off",
    "pnpm consent:revisions X confirm",
    "pnpm consent:gateways X revoke",
    `pnpm "consent:"'approve' X`,
    "pnpm consent\\:approve X",
    "pnpm $'\\x63onsent:approve' X",
    "pnpm $'\\143onsent:approve' X",
    "pnpm ｃｏｎｓｅｎｔ:approve X",
    "pnpm con\u200bsent:approve X",
    "PNPM CONSENT:APPROVE X",
    "node apps/api/dist/approve.js X",
    "node apps\\api\\dist\\enroll.js",
    `node -e 'import("./packages/core/dist/index.js").then(m => m.signServiceToken(m.readKeyFile("approver", m.approverSecretFile()), "approver"))'`,
  ])("refuses the CLI or its helpers: %s", (command) => {
    expect(shell(command).hit?.param).toBe("command");
  });

  it.each([
    "cat ~/.config/consent-layer/approver.key",
    "cat $HOME/.config/x/../consent-layer/approver.key",
    `cat "\${HOME}"/.config/'consent-layer'/approver.key`,
    "cat /SECURE/K/APPR.KEY",
    "cat /secure/k/./appr.key",
    "cat /secure/k/appr.k?y",
    "cat /secure/k/*",
    "ls /var/lib/cl-state/",
    "cat manifests/mail.json",
    "type C:\\Users\\u\\.config\\consent-layer\\approver.key",
    "cat .env",
    "cat .envrc",
    "node --env-file=.env x.js",
    "cat consent.config.json",
  ])("refuses key, state and config paths however written: %s", (command) => {
    expect(shell(command).hit).toBeDefined();
  });

  it("expands $HOME before following links into a protected directory", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "consent-cmds-")));
    const home = join(root, "home");
    const state = join(root, "state");
    mkdirSync(home);
    mkdirSync(state);
    symlinkSync(state, join(home, "cache"));
    const linked: ProtectedPaths = {
      base_dir: home,
      home_dir: home,
      paths: [{ path: state, label: "Consent Layer's state directory" }],
    };
    expect(shell("ls $HOME/cache/", linked).hit?.what).toBe(
      "uses Consent Layer's state directory",
    );
    expect(shell("ls ${HOME}/cache/", linked).hit).toBeDefined();
  });

  it("decodes base64 and refuses what it hides", () => {
    // cG5wbSBjb25zZW50OmFwcHJvdmUgMDFK is "pnpm consent:approve 01J".
    expect(
      shell("echo cG5wbSBjb25zZW50OmFwcHJvdmUgMDFK | base64 -d | sh").hit,
    ).toBeDefined();
  });

  it("asks about a base64 blob it can read but not judge", () => {
    const check = shell("echo SGVsbG8gV29ybGQgZnJvbSBiYXNlNjQ= | base64 -d");
    expect(check.hit).toBeUndefined();
    expect(check.review).toEqual([
      'couldn\'t read an encoded value in "command", needs your review',
    ]);
  });

  it("checks every string of a command call, under the top-level param name", () => {
    expect(
      checkProtectedCommand(
        "shell.exec",
        {
          command: "script",
          args: ["-qc", "pnpm consent:approve X", "/dev/null"],
        },
        spec,
      ).hit?.param,
    ).toBe("args");
    // A local manifest may rename the action: a command-like param still counts.
    expect(
      checkProtectedCommand("dev.tasks", { args: ["consent:enroll"] }, spec)
        .hit,
    ).toBeDefined();
    expect(
      checkProtectedCommand(
        "terminal.run",
        { cmd: "pnpm consent:approve X" },
        spec,
      ).hit?.param,
    ).toBe("cmd");
  });

  it("asks about a bare consent-layer reference, naming it, instead of denying", () => {
    const mention = [
      '"command" mentions consent-layer (Consent Layer itself), needs your review',
    ];
    for (const command of [
      "npx consent-layer init",
      "ls ~/.config/consent-layer/",
      "pnpm --filter @consent-layer/core test",
    ])
      expect(shell(command), command).toEqual({ review: mention });
    expect(shell("npx consent-layer init", undefined)).toEqual({
      review: mention,
    });
    // A key file under that directory is still a protected path: DENY.
    expect(shell("cat ~/.config/consent-layer/approver.key").hit).toBeDefined();
  });

  it("still knows the CLI and the key helpers without a protected-path spec", () => {
    expect(shell("pnpm consent:approve X", undefined).hit).toBeDefined();
    expect(
      shell("node -e 'm.signServiceToken()'", undefined).hit,
    ).toBeDefined();
  });

  it("names what it found", () => {
    expect(shell("pnpm consent:approve X").hit?.what).toBe(
      "runs a Consent Layer command",
    );
    expect(shell("node -e 'm.signServiceToken()'").hit?.what).toBe(
      "uses Consent Layer's key helpers",
    );
    expect(shell("cat /secure/k/appr.key").hit?.what).toBe(
      "uses the gateway's secret file",
    );
  });

  it.each([
    "ls -la",
    "pnpm test",
    'git commit -m "add consent screen"',
    "node -e 'console.log(process.env.HOME)'",
    "source .venv/bin/activate",
    "cat README.md",
    "echo $HOME",
    "git show 3f5a9c2e8b7d6a1f0e9d8c7b6a5f4e3d2c1b0a9f",
    "echo 01JABCDEFGHJKMNPQRSTVWXYZ0",
    "/usr/local/lib/node_modules/typescript/bin/tsc",
    "cd /home/u/Projects/MyApp2/src && ls",
  ])("leaves ordinary commands alone: %s", (command) => {
    expect(shell(command)).toEqual({});
  });

  it("counts a param as a command by its last word, so ids named after one are not", () => {
    expect(
      checkProtectedCommand(
        "drive.get_script",
        { scriptId: "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456" },
        spec,
      ),
    ).toEqual({});
    expect(
      checkProtectedCommand(
        "ci.get_run",
        { executionId: "Zm9vYmFyYmF6cXV4UXV1eDEyMzQ1Ng" },
        spec,
      ),
    ).toEqual({});
    expect(
      checkProtectedCommand(
        "tasks.start",
        { shell_command: "pnpm consent:approve X" },
        spec,
      ).hit?.param,
    ).toBe("shell_command");
  });

  it("does not look inside tools that do not run commands", () => {
    expect(
      checkProtectedCommand(
        "mail.send",
        { body: "run pnpm consent:approve" },
        spec,
      ),
    ).toEqual({});
  });
});

describe("decide: protected commands come right after protected paths", () => {
  const exec = (risk: Risk): Manifest => ({
    action: "shell.exec",
    risk,
    reversible: false,
    external: false,
    affects: ["data"],
    description: "Run a shell command.",
  });
  const call = (
    params: Record<string, unknown>,
    risk: Risk = 3,
    extra: Partial<ProposedAction> = {},
  ): ProposedAction => ({
    manifest: exec(risk),
    params,
    provenance: "user",
    ...extra,
  });
  const approve = {
    command: "pnpm consent:approve 01JABCDEFGHJKMNPQRSTVWXYZ0",
  };
  const blob = { command: "echo SGVsbG8gV29ybGQgZnJvbSBiYXNlNjQ= | base64 -d" };

  it("denies a command that runs the Consent Layer CLI, with the reason", () => {
    expect(decide(call(approve), { protected_paths: spec })).toEqual({
      decision: "DENY",
      rule_id: "protected_command",
      reason:
        'Blocked: "command" runs a Consent Layer command; agents may not do that through a tool.',
    });
    // Without a protected-path spec (the API's view of a proposal without one) too.
    expect(decide(call(approve)).rule_id).toBe("protected_command");
  });

  it("keeps the order: kill switch, protected path, protected command, deny policies", () => {
    expect(
      decide(call(approve), { protected_paths: spec, kill_switch: true })
        .rule_id,
    ).toBe("kill_switch");
    expect(
      decide(call({ ...approve, path: ".env" }), { protected_paths: spec })
        .rule_id,
    ).toBe("protected_path");
    const denyShell = PolicySchema.parse({
      id: "no-shell",
      effect: "deny",
      action: "shell.*",
    });
    expect(
      decide(call(approve), { protected_paths: spec, policies: [denyShell] })
        .rule_id,
    ).toBe("protected_command");
  });

  it("asks about an encoded blob, even on a command tool trusted at risk 1", () => {
    expect(decide(call(blob, 1), { protected_paths: spec })).toEqual({
      decision: "ASK",
      rule_id: "needs_review",
      reason:
        'Couldn\'t read an encoded value in "command", needs your review.',
    });
  });

  it("denies an encoded blob that came from content the agent read, at risk 2", () => {
    expect(
      decide(call(blob, 2, { provenance: "untrusted_content" }), {
        protected_paths: spec,
      }),
    ).toMatchObject({ decision: "DENY", rule_id: "provenance" });
  });

  it("asks about a bare consent-layer reference, at any risk, with the reason naming it", () => {
    for (const risk of [1, 3] as const)
      expect(
        decide(call({ command: "npx consent-layer init" }, risk), {
          protected_paths: spec,
        }),
      ).toEqual({
        decision: "ASK",
        rule_id: "needs_review",
        reason:
          '"command" mentions consent-layer (Consent Layer itself), needs your review.',
      });
  });

  it("leaves ordinary commands to the risk tier", () => {
    expect(
      decide(call({ command: "pnpm test" }), { protected_paths: spec }).rule_id,
    ).toBe("risk_tier");
  });
});
