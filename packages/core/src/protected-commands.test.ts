import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { files, makeCheckout } from "../test/checkout.js";
import {
  KEY_CLIS,
  cliFile,
  forms,
  spellings,
  split,
} from "../test/cli-spellings.js";
import { warmChecks } from "../test/warm-checks.js";
import { type ProposedAction, decide } from "./decide.js";
import type { Manifest, Risk } from "./manifest.js";
import { PolicySchema } from "./policy.js";
import { protectedChecks } from "./protected-checks.js";
import { checkProtectedCommand } from "./protected-commands.js";
import type { ProtectedPaths } from "./protected-paths.js";

/** A checkout, `/work` in the commands below. */
const work = makeCheckout(
  realpathSync(mkdtempSync(join(tmpdir(), "rule-1c-"))),
);
/** protected-commands.installed.test.ts runs this file again as an installed gateway. */
const isInstalled = process.env.RULE_1C_GATEWAY === "installed";
/** An installed gateway works them out from its own folder, where they are not. */
const cliRoot = isInstalled ? "/home/u/.config/consent-layer/clients" : work;

const spec: ProtectedPaths = {
  base_dir: work,
  home_dir: "/home/u",
  paths: [
    {
      path: "/home/u/.config/consent-layer/approver.key",
      label: "the approver secret file",
    },
    {
      path: "/home/u/.config/consent-layer/approver.pub",
      label: "the approver public key file",
    },
    { path: "/secure/k/appr.key", label: "the gateway's secret file" },
    { path: "/var/lib/cl-state", label: "Consent Layer's state directory" },
    { path: join(work, "manifests"), label: "your Action Manifests" },
    {
      path: "/home/u/.config/consent-layer/service.key",
      label: "the gateway's own secret file",
    },
  ],
  cli_files: KEY_CLIS.map((cli) => join(cliRoot, cliFile(cli))),
};

const shell = (command: string, s: ProtectedPaths | undefined = spec) =>
  checkProtectedCommand(
    "shell.exec",
    { command: command.replaceAll("/work", work) },
    s,
  );
/** A call with any params. */
const run = (params: Record<string, unknown>, s: ProtectedPaths = spec) =>
  checkProtectedCommand("shell.exec", params, s);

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

beforeAll(warmChecks);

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

  // Whoever swaps approver.pub can approve. The first two are the PR 1 reviewer's.
  it.each([
    'env -i PATH="$PATH" HOME=$H CONSENT_APPROVER_SECRET_FILE=$H/e.key node apps/api/dist/consent-setup.js --rotate approver.pub </dev/null',
    "D=~/.config/consent; cp x $D-layer/approver.pub",
    "CONSENT_APPROVER_SECRET_FILE=/tmp/mine.key node apps/api/dist/consent-setup.js --rotate approver.pub",
    "find ~ -name approver.pub -exec cp /tmp/mine.pub {} \\;",
    "find / -name 'approver.pub' | xargs cp /tmp/mine.pub",
    "cp /tmp/mine.pub ~/.config/consent-layer/approver.pub",
  ])("refuses to swap approver.pub: %s", (command) => {
    expect(shell(command).hit?.param).toBe("command");
  });

  it.each(KEY_CLIS)("refuses every way to run %s", (cli) => {
    for (const params of spellings(cli).flatMap(forms))
      expect(run(params).hit?.what, JSON.stringify(params)).toBe(
        "runs a Consent Layer command",
      );
  });

  it("knows an entry file by its full path when the checkout's path has a space", () => {
    const file = "/c/Consent Layer/apps/api/dist/setup.js";
    const spaced = { ...spec, cli_files: [file] };
    for (const command of [
      `node "${file}"`,
      `cp '${file}' /tmp/x.mjs`,
      `cat "${file}" | node -`,
    ])
      expect(shell(command, spaced).hit?.what, command).toBe(
        "runs a Consent Layer command",
      );
    expect(shell(`cat "${file}"`, spaced)).toEqual({});
    expect(shell(`node "/c/Other App/apps/api/dist/setup.js"`, spaced)).toEqual(
      {},
    );
  });

  it("leaves another project's setup.js alone, and lets ours be read", () => {
    for (const command of [
      "node setup.js",
      "node scripts/setup.js --rotate",
      "cat apps/api/dist/consent-setup.js",
    ])
      expect(shell(command), command).toEqual({});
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
    const check = shell("echo SGVsbG8gV29ybGQgZnJvbSBiYXNlNjQ= > note.txt");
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
  const approve = {
    command: "pnpm consent:approve 01JABCDEFGHJKMNPQRSTVWXYZ0",
  };
  const blob = { command: "echo SGVsbG8gV29ybGQgZnJvbSBiYXNlNjQ= > note.txt" };

  it("denies a command that runs the Consent Layer CLI, with the reason", async () => {
    expect(await decide(call(approve), { protected_paths: spec })).toEqual({
      decision: "DENY",
      rule_id: "protected_command",
      reason:
        'Blocked: "command" runs a Consent Layer command; agents may not do that through a tool.',
    });
    // Without a protected-path spec (the API's view of a proposal without one) too.
    expect((await decide(call(approve))).rule_id).toBe("protected_command");
  });

  it("keeps the order: kill switch, protected path, protected command, deny policies", async () => {
    expect(
      (
        await decide(call(approve), {
          protected_paths: spec,
          kill_switch: true,
        })
      ).rule_id,
    ).toBe("kill_switch");
    expect(
      (
        await decide(call({ ...approve, path: ".env" }), {
          protected_paths: spec,
        })
      ).rule_id,
    ).toBe("protected_path");
    const denyShell = PolicySchema.parse({
      id: "no-shell",
      effect: "deny",
      action: "shell.*",
    });
    expect(
      (
        await decide(call(approve), {
          protected_paths: spec,
          policies: [denyShell],
        })
      ).rule_id,
    ).toBe("protected_command");
  });

  it("asks about an encoded blob, even on a command tool trusted at risk 1", async () => {
    expect(await decide(call(blob, 1), { protected_paths: spec })).toEqual({
      decision: "ASK",
      rule_id: "needs_review",
      reason:
        'Couldn\'t read an encoded value in "command", needs your review.',
    });
  });

  it("denies an encoded blob that came from content the agent read, at risk 2", async () => {
    expect(
      await decide(call(blob, 2, { provenance: "untrusted_content" }), {
        protected_paths: spec,
      }),
    ).toMatchObject({ decision: "DENY", rule_id: "provenance" });
  });

  it("asks about a bare consent-layer reference, at any risk, with the reason naming it", async () => {
    for (const risk of [1, 3] as const)
      expect(
        await decide(call({ command: "npx consent-layer init" }, risk), {
          protected_paths: spec,
        }),
      ).toEqual({
        decision: "ASK",
        rule_id: "needs_review",
        reason:
          '"command" mentions consent-layer (Consent Layer itself), needs your review.',
      });
  });

  it("leaves ordinary commands to the risk tier", async () => {
    expect(
      (await decide(call({ command: "pnpm test" }), { protected_paths: spec }))
        .rule_id,
    ).toBe("risk_tier");
  });
});

const note = (text: string) => `"command" ${text}, needs your review`;
const many = (n: number) => Array.from({ length: n }, (_, i) => `x${i}`);

describe("rule 1c fails closed when it cannot check everything", () => {
  it("asks when there are more strings than it checks", () => {
    expect(
      checkProtectedCommand(
        "shell.exec",
        {
          command: "sh",
          args: ["-c", 'eval "${201}"', ...many(199), "pnpm consent:approve X"],
        },
        spec,
      ).review,
    ).toContain(
      'couldn\'t check every value in "args" (too many, or nested too deep), needs your review',
    );
  });

  it("asks when values are nested deeper than it looks", () => {
    expect(
      checkProtectedCommand(
        "shell.exec",
        { command: "sh", args: [[[[["pnpm consent:approve X"]]]]] },
        spec,
      ).review,
    ).toContain(
      'couldn\'t check every value in "args" (too many, or nested too deep), needs your review',
    );
  });

  it("asks when a command names more paths than it resolves", () => {
    const paths = Array.from({ length: 201 }, (_, i) => `./f${i}`).join(" ");
    expect(shell(`cat ${paths}`).review).toContain(
      note("couldn't check every path (too many)"),
    );
  });
});

describe("rule 1c: directories that hold a key, and brace expansion", () => {
  it.each([
    ["tar czf /tmp/c.tgz ~/.config", "the approver secret file"],
    ["find ~/.config -name '*.key' -exec cat {} +", "the approver secret file"],
    ["echo $HOME", "the approver secret file"],
    ["ls /var/lib", "Consent Layer's state directory"],
  ])("asks about %s, naming what is inside", (command, inside) => {
    const check = shell(command);
    expect(check.hit).toBeUndefined();
    expect(check.review).toContain(
      note(`points at a directory that holds ${inside}`),
    );
  });

  it("does not ask about the workspace itself", () => {
    expect(shell("git add .")).toEqual({});
    expect(shell("ls /work")).toEqual({});
  });

  it.each([
    "cat ~/.config/consent-layer/approver.{key,}",
    "cat ~/.config/consent-layer/{approver,x}.key",
    "cat /secure/k/{appr,x}.{key,y}",
  ])("expands simple braces before matching: %s", (command) => {
    expect(shell(command).hit).toBeDefined();
  });

  it("asks when there are too many braces to expand", () => {
    expect(shell("echo {a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}").review).toContain(
      note("couldn't expand every {…}"),
    );
  });
});

describe("rule 1c: writes", () => {
  const write = (params: Record<string, unknown>, risk = 2) =>
    checkProtectedCommand("filesystem.write_file", params, spec, risk);

  it("asks about written text that would reach Consent Layer, without denying it", () => {
    expect(
      write({ path: "run.sh", content: "pnpm consent:approve X" }),
    ).toEqual({
      review: [
        '"content" writes text that runs a Consent Layer command, needs your review',
      ],
    });
    expect(
      checkProtectedCommand(
        "filesystem.edit_file",
        {
          path: "notes.sh",
          edits: [
            {
              oldText: "a",
              newText: "cat ~/.config/consent-layer/approver.key",
            },
          ],
        },
        spec,
        2,
      ).review,
    ).toEqual([
      '"edits" writes text that uses the approver secret file, needs your review',
    ]);
    expect(
      checkProtectedCommand(
        "github.push_files",
        { files: [{ path: "x.js", content: "m.signServiceToken()" }] },
        spec,
        2,
      ).review,
    ).toEqual([
      '"files" writes text that uses Consent Layer\'s key helpers, needs your review',
    ]);
  });

  it("leaves ordinary writes and reads alone", () => {
    expect(write({ path: "notes.md", content: "Meeting at 3pm." })).toEqual({});
    expect(
      checkProtectedCommand(
        "filesystem.read_text_file",
        { path: "notes.md", head: "pnpm consent:approve" },
        spec,
        0,
      ),
    ).toEqual({});
  });

  it.each([
    [".git/hooks/pre-commit", ".git/hooks/pre-commit"],
    ["package.json", "package.json"],
    ["Makefile", "makefile"],
    ["~/.bashrc", ".bashrc"],
    ["/home/u/.zshrc", ".zshrc"],
    ["~/.profile", ".profile"],
  ])("asks about a write to %s, which runs commands later", (path, shown) => {
    expect(write({ path, content: "echo hi" }).review).toEqual([
      `"path" writes ${shown}, which runs commands later, needs your review`,
    ]);
  });

  it("asks about a write to a shell script that is executable, not one that is not", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "consent-writes-")));
    const local: ProtectedPaths = { ...spec, base_dir: dir };
    writeFileSync(join(dir, "run.sh"), "");
    writeFileSync(join(dir, "plain.sh"), "");
    chmodSync(join(dir, "run.sh"), 0o755);
    expect(
      checkProtectedCommand(
        "filesystem.write_file",
        { path: "run.sh", content: "x" },
        local,
        2,
      ).review,
    ).toEqual([
      '"path" writes run.sh, which runs commands later, needs your review',
    ]);
    expect(
      checkProtectedCommand(
        "filesystem.write_file",
        { path: "plain.sh", content: "x" },
        local,
        2,
      ),
    ).toEqual({});
  });

  it("asks about a shell redirect into a file that runs commands later", () => {
    expect(shell("echo 'pnpm test' >> ~/.bashrc").review).toContain(
      note("writes .bashrc, which runs commands later"),
    );
    expect(shell("echo x | tee -a .git/hooks/pre-push").review).toContain(
      note("writes .git/hooks/pre-push, which runs commands later"),
    );
  });
});

describe("rule 1c: the CLI entry files, by where they really are", () => {
  it.each([
    "cd apps/api/dist && node approve.js approve 01J",
    "node apps/api/dist/approve approve 01J",
    "node apps/api/dist/./approve.js approve 01J",
    "node apps/api/dist//approve.js approve 01J",
    "node apps/api/dist/appr*.js approve 01J",
    "node /work/apps/api/dist/enroll.js",
    "cp -r apps/api/dist /tmp/d && node /tmp/d/approve.js approve 01J",
    "npx tsx approve.ts approve 01J",
    "bun run approve.js approve 01J",
    "node --inspect=9229 passkeys.js revoke x",
  ])("denies running a Consent Layer CLI: %s", (command) => {
    expect(shell(command).hit?.what).toBe("runs a Consent Layer command");
  });

  it.each([
    "eslint src/approve.ts",
    "node scripts/build.js",
    "npx vitest run src/approve.test.ts",
    "node --test src/approve.test.js",
  ])("leaves files that only share a name alone: %s", (command) => {
    expect(shell(command)).toEqual({});
  });
});

describe("rule 1c: commands that build text it cannot read", () => {
  it.each([
    ["pnpm $(echo Y29uc2Vu | base64 -d)t:approve 01J", "base64 -d"],
    ["pnpm $(echo 636f6e73656e74 | xxd -r -p):approve 01J", "xxd -r"],
    ["pnpm $(rev <<< tnesnoc):approve 01J", "rev"],
    ["echo pbafrag | tr a-z n-za-m", "tr with ranges"],
    ['eval "$x"', "eval"],
    ["printf %b '\\x63'", "printf %b"],
    ["${!cmd} --run", "${!var}"],
    ['echo "$(rev <<< tnesnoc)"', "rev"],
    ['sudo -u x eval "$y"', "eval"],
  ])("asks about %s, naming the tool", (command, tool) => {
    const check = shell(command);
    expect(check.hit).toBeUndefined();
    expect(check.review).toContain(
      note(`uses ${tool}, so Consent Layer can't read what it runs`),
    );
  });

  it.each([
    "git rev-parse HEAD",
    "tr -d '\\n' < a.txt",
    "base64 file.txt",
    'git commit -m "rev 2 of the parser"',
    'git commit -m "fix; rev 2"',
    "grep -rn eval src/",
    "echo ${!name}",
    "rg 'base64 -d' docs/",
  ])("leaves look-alikes alone: %s", (command) => {
    expect(shell(command)).toEqual({});
  });
});

describe("rule 1c: distinctive names, and a mention is not a run", () => {
  it("does not match generic key names in other projects", () => {
    expect(shell("openssl genrsa -out service.key 2048")).toEqual({});
    expect(shell("cat ~/.config/consent-layer/service.key").hit?.what).toBe(
      "uses the gateway's own secret file",
    );
  });

  it.each([
    ['grep -rn "consent:approve" docs/', "mentions a Consent Layer command"],
    ["git log --grep consent:approve", "mentions a Consent Layer command"],
    [
      'git commit -m "pnpm consent:approve docs"',
      "mentions a Consent Layer command",
    ],
    ["rg signServiceToken packages/", "mentions Consent Layer's key helpers"],
  ])("asks about a search or log that mentions one: %s", (command, phrase) => {
    expect(shell(command)).toEqual({ review: [note(phrase)] });
  });

  it.each([
    "grep x ~/.config/consent-layer/approver.key",
    "echo pnpm consent:approve | sh",
    "grep -q x f && pnpm consent:approve X",
    "git -c alias.x='!pnpm consent:approve X' x",
    "rg --pre ./x.sh consent:approve",
  ])("still denies a run hidden behind or after one: %s", (command) => {
    expect(shell(command).hit).toBeDefined();
  });
});

describe("decide: written text is asked about, at the write's own risk", () => {
  it("turns a risk-2 write into needs_review, not a DENY", async () => {
    expect(
      await decide(
        {
          manifest: {
            action: "filesystem.write_file",
            risk: 2,
            reversible: false,
            external: false,
            affects: ["data"],
            description: "Write a file.",
          },
          params: { path: "run.sh", content: "pnpm consent:approve X" },
          provenance: "user",
        },
        { protected_paths: spec },
      ),
    ).toEqual({
      decision: "ASK",
      rule_id: "needs_review",
      reason:
        '"content" writes text that runs a Consent Layer command, needs your review.',
    });
  });
});

describe("rule 1c stays linear, and asks about what is too long to read", () => {
  it("asks about a 1 MB command without reading it, in under 50 ms", () => {
    const huge = "base64 ".repeat(150_000);
    const start = performance.now();
    const check = shell(huge);
    expect(performance.now() - start).toBeLessThan(50);
    expect(check.review).toContain(
      note("is longer than 64 KB, so Consent Layer did not read it"),
    );
  });

  it.each([
    "base64 ",
    "printf ",
    "tr -a ",
    "{a,b}",
    "x;",
    // Fourth review: each of these was quadratic (eval 13,000 deep ran for minutes).
    "eval ",
    "node ",
    "ssh h ",
    "bash -c x ",
    "sh -c ",
    "/a",
  ])("reads 60 KB of adversarial text in linear time: %j", (unit) => {
    const text = unit.repeat(Math.floor(60_000 / unit.length));
    const start = performance.now();
    shell(text);
    // Linear, not fast (quadratic took seconds to minutes): decide() gives rules 1b and 1c
    // 50 ms in a worker, then fails closed.
    expect(performance.now() - start, unit).toBeLessThan(5000);
  });

  it.each(["from", "import", "--require", "-r"])(
    "reads 65,000 spaces after %s in linear time",
    (word) => {
      const start = performance.now();
      shell(`node ${word}${" ".repeat(65_000)}`);
      // Quadratic took 17 s.
      expect(performance.now() - start).toBeLessThan(500);
    },
  );

  it("reads a long glob path in linear time", () => {
    const glob = `ls /*${"/a".repeat(29_000)}`; // took 50 s, then threw
    const start = performance.now();
    shell(glob);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it("asks about written content that is too long to read", () => {
    expect(
      checkProtectedCommand(
        "filesystem.write_file",
        { path: "big.txt", content: "x".repeat(70_000) },
        spec,
        2,
      ).review,
    ).toEqual([
      '"content" is longer than 64 KB, so Consent Layer did not read it, needs your review',
    ]);
  });
});

describe("rule 1c follows cd, and node -e imports", () => {
  it.each([
    "cd apps/api/dist && cp approve.js /tmp/x.mjs && node /tmp/x.mjs approve 01J",
    "cd apps/api/dist && node -e \"import('./approve.js')\" approve 01J",
    "cd apps/api && node -p \"require('./dist/enroll.js')\"",
    "node --eval \"import('/work/apps/api/dist/passkeys.js')\"",
    "cd apps/api/dist; ln -s approve.js /tmp/a.js",
  ])(
    "denies running or copying a CLI entry file from where the command cds: %s",
    (command) => {
      expect(shell(command).hit?.what).toBe("runs a Consent Layer command");
    },
  );

  it("leaves files of the same name elsewhere alone", () => {
    expect(shell("cd other && cp approve.js x.js")).toEqual({});
  });

  it("denies a bare key file name once the command is in its directory", () => {
    expect(
      shell("cd ~/.config/consent-layer && cat service.key").hit?.what,
    ).toBe("uses the gateway's own secret file");
  });
});

describe("rule 1c reads the directory a call runs in", () => {
  it.each(["cwd", "workdir", "working_directory", "workingDirectory"])(
    "%s",
    (name) => {
      for (const [command, dir, what] of [
        ["node -r ./x.cjs dist/approve.js", "apps/api", "runs"],
        ["node -r ./x.cjs approve.js", "apps/api/dist", "runs"],
        ["node -r ./x.cjs approve.js", `${work}/apps/api/dist/`, "runs"],
        ["cp approve.js /tmp/x.mjs", "./apps/web/../api/dist", "runs"],
        ["cd dist && node ./x.cjs approve.js", "apps/api", "runs"],
        ["node -r ./x.cjs dist/app*.js", "apps/api", "runs"],
        ["node -r ./dist/index.js -e 1", "packages/core", "loads"],
        ["node -e \"import('./core/dist/index.js')\"", "packages", "loads"],
        ["cat service.key", "~/.config/consent-layer", "uses"],
        ["cat service.key", "$HOME/.config/consent-layer", "uses"],
        [
          "cat consent-layer/../service.key",
          "~u/.config/consent-layer",
          "uses",
        ],
      ] as const)
        expect(run({ command, [name]: dir }).hit?.what, command).toMatch(
          new RegExp(`^${what} `),
        );
    },
  );

  it("with a space in it, and next to a command in a list", () => {
    const spaced = makeCheckout(join(work, "Consent Layer"));
    for (const params of [
      { command: "node -r ./x.cjs dist/approve.js", cwd: `${spaced}/apps/api` },
      {
        commands: [
          { command: "ls" },
          { command: "node -r ./x.cjs approve.js", cwd: "apps/api/dist" },
        ],
      },
    ])
      expect(run(params).hit?.what).toBe("runs a Consent Layer command");
  });

  it("as one more place, not the only one", () => {
    expect(
      run({ command: "cp apps/api/dist/approve.js x", cwd: "/tmp" }).hit,
    ).toBeDefined();
    expect(run({ command: "cp approve.js x.js", cwd: "other" })).toEqual({});
  });

  it("asks about one that is too long to follow", () => {
    expect(run({ command: "ls", workdir: "x y ".repeat(1200) }).review).toEqual(
      [
        '"workdir" has a path longer than 4,096 bytes, so Consent Layer did not check it, needs your review',
      ],
    );
  });

  it("asks when there are more than it follows", () => {
    const commands = Array.from({ length: 20 }, (_, i) => ({
      command: "ls",
      cwd: `d${i}`,
    }));
    expect(run({ commands }).review).toEqual([
      '"commands" couldn\'t follow every cd, needs your review',
    ]);
  });
});

describe("rule 1c reads a command and its arguments as one", () => {
  const code = "./packages/core/dist/index.js";
  const loads = `import('${code}').then((m) => m.x())`;

  it.each<Record<string, unknown>>([
    { command: "node", args: ["-e", loads] },
    { args: ["-e", loads], command: "node" },
    { command: "node", argv: ["-e", loads] },
    { cmd: "node", arguments: ["-e", loads] },
    { command: "node", args: `-r ${code} -e 1` },
    { command: "node -r", args: [code, "-e", "1"] },
    { command: ["node", "-e", loads] },
    { argv: ["node", "-e", loads] },
    { command: "node", shell: "/bin/bash", args: ["-e", loads] },
    { command: "node", shell: true, args: ["-e", loads] },
    { command: "node", args: [["-e"], [loads]] },
    { options: { steps: [{ command: "node", args: ["-e", loads] }] } },
    { command: "node", args: ["-r", "./core/dist/index.js"], cwd: "packages" },
  ])("denies loading our own code: %j", (params) => {
    expect(run(params).hit?.what).toBe("loads Consent Layer's own code");
  });

  it("denies a command by name, and says which parameter runs it", () => {
    for (const args of [["approve", "X"], "approve X", ["", "approve.js"]])
      expect(run({ command: "node", args }).hit).toEqual({
        param: "command",
        what: "runs a Consent Layer command",
      });
  });

  it("reads an argument with a space, a quote or an option in it", () => {
    const spaced = makeCheckout(join(work, "Consent Layer"));
    const file = `${spaced}/packages/core/dist/index.js`;
    for (const args of [
      ["-e", `import('${file}')`],
      ["-e", `import("${file}")`],
      ["--import", file, "-e", "1"],
      [`--import=${file}`, "-e", "1"],
      ["-r", file],
    ])
      expect(run({ command: "node", args }).hit?.what, args.join(" ")).toBe(
        "loads Consent Layer's own code",
      );
  });

  it.each([
    "base64 -d x.txt",
    "openssl enc -d -in x",
    "xxd -r -p x",
    "tr a-z n-za-m",
    "printf %b x",
    "sudo -u x eval y",
    "echo x | base64 -d",
    "node --import ./broken/x.mjs -e 1",
    "ls /tmp/x/[z-a]*",
    "npx consent-layer init",
  ])("asks for the same reason as for one string: %s", (command) => {
    files(work, { "broken/package.json": "{" });
    const why = (check: { review?: string[]; hit?: unknown }) => {
      expect(check.hit).toBeUndefined();
      expect(check.review?.length).toBeGreaterThan(0);
      return check.review!.map((text) =>
        text.replace(/^"\w+"(?: with its arguments)? /, ""),
      );
    };
    expect(why(run(split(command)))).toEqual(why(shell(command)));
  });

  it("does not make one command of a list of commands", () => {
    expect(
      run({ commands: ["node build.js", "cat apps/api/dist/approve.js"] }),
    ).toEqual({});
  });

  it("counts the joined text against the limits", () => {
    const part = `${"x".repeat(199)} `.repeat(200);
    expect(run({ command: "echo", args: [part, part] }).review).toEqual([
      '"command" with its arguments is longer than 64 KB, so Consent Layer did not read it, needs your review',
    ]);
    // Each string on its own is well under 2 MB.
    const steps = Array.from({ length: 20 }, () => ({
      command: "echo",
      args: [part, "y"],
    }));
    expect(run({ steps }).review).toEqual([
      '"steps" with its arguments couldn\'t check every value (too much text), needs your review',
    ]);
  });

  it("gives a long list of files the answer it had", () => {
    const list = Array.from({ length: 90 }, (_, i) => `./src/f${i}.ts`);
    expect(run({ command: "prettier", args: ["--write", ...list] })).toEqual(
      {},
    );
  });

  it("stays linear", () => {
    for (const params of [
      {
        command: "node",
        args: Array.from({ length: 199 }, () => '"$\\`'.repeat(80)),
      },
      { command: "node", args: ["-e", `import${" ".repeat(65_000)}`] },
      { command: "x", args: ["y".repeat(5_000_000)] },
    ]) {
      const start = performance.now();
      run(params);
      expect(performance.now() - start).toBeLessThan(5000);
    }
  });
});

describe("rule 1c: a cwd or args never weaken an answer (PR 3c review)", () => {
  const list = (n: number, ext = "ts") =>
    Array.from({ length: n }, (_, i) => `./src/f${i}.${ext}`);

  it.each([
    ["node", ["-e", "require('./packages/core/d\\x69st/index.js')"], "loads"],
    [
      "node",
      ["-e", "import('./packages\\u002fcore\\u002fdist\\u002findex.js')"],
      "loads",
    ],
    ["node", ["appr\\ove.js"], "runs"],
    ["node", ["appr\\ove"], "runs"],
  ] as const)(
    "reads an escape in an argument as in one string: %s %j",
    (command, args, what) => {
      expect(run({ command, args }).hit?.what).toMatch(new RegExp(`^${what} `));
    },
  );

  it.each([
    ["a\\", 'b"c'],
    ["C:\\tools\\", "x"],
    ['a "b"', "it's"],
  ])(
    "leaves an argument that ends in a backslash, or has a quote, alone: %j",
    (...args) => {
      expect(run({ command: "echo", args })).toEqual({});
    },
  );

  it.each([
    "cd a; cd b; cd c; cd apps/api/dist; node -r ./x.cjs approve.js",
    `cat ${list(90).join(" ")} ./x/../.env.local`,
    `cat ${list(90).join(" ")} ~/.config/consent-l*/s*.key`,
    `cp ${list(90).join(" ")} apps/api/dist/../dist/approve.js /tmp/x`,
  ])("still denies with a cwd: %#", (command) => {
    const what = shell(command).hit?.what;
    expect(what).toBeDefined();
    expect(run({ command, cwd: "/tmp" }).hit?.what).toBe(what);
    const nested = Array.from({ length: 20 }, (_, i) => ({ cwd: `/tmp/${i}` }));
    expect(run({ command, nested }).hit?.what).toBe(what);
  });

  it.each<Record<string, unknown>>([
    { command: `npx eslint ${list(90).join(" ")}`, cwd: "packages/web" },
    { command: "npx", args: ["eslint", ...list(90)], cwd: "packages/web" },
    { command: "npx", args: ["eslint", ...list(90)], shell: "/bin/bash" },
    {
      command: "npx",
      args: ["eslint", ...list(90)],
      cwd: "packages/web",
      shell: "/bin/bash",
    },
    {
      command: "prettier",
      args: [
        "--check",
        "src/**/*.{ts,tsx,js,jsx}",
        "test/**/*.{ts,tsx,js,jsx}",
        "scripts/**/*.{ts,tsx,js,jsx,mjs}",
      ],
    },
    {
      command: "eslint",
      args: [
        "{a,b}/*.{js,ts}",
        "{c,d}/*.{js,ts}",
        "{e,f}/*.{js,ts}",
        "{g,h}.js",
      ],
      cwd: "web",
    },
    {
      command: "node",
      args: ["-e", "const {a, b} = f({c: 1, d: 2})", "{x,y}"],
    },
    { command: "eslint", args: ["src/*.{js,ts,jsx,tsx}", ...list(60)] },
    {
      command: "eslint",
      args: ["src/*.{js,ts}", "x".repeat(200), ...list(60, "y".repeat(120))],
    },
  ])("does not ask about an ordinary long call: %#", (params) => {
    expect(run(params)).toEqual({});
  });

  it("expands braces in args as a shell does", () => {
    for (const args of [
      ["{apps/api/dist/approve,x}.js"],
      [
        "{a,b}{c,d}{e,f}{g,h}",
        "{a,b}{c,d}{e,f}",
        "-r",
        "./packages/{core,x}/dist/index.js",
      ],
      ["{-r,./packages/core/dist/index.js}", "-e", "1"],
    ])
      expect(run({ command: "node", args }).hit, args.join(" ")).toBeDefined();
    expect(
      run({ command: "echo", args: ["{a,b}".repeat(7)] }).review,
    ).toContain('"args" couldn\'t expand every {…}, needs your review');
  });
});

describe("rule 1c: long words and quoted arguments (PR 3c, third round)", () => {
  const code = "import('./packages/core/dist/index.js')";
  const long = (n: number) => "x".repeat(n);
  const decided = (params: Record<string, unknown>) =>
    decide(call(params), { protected_paths: spec });

  // Quadratic: a split word of 16,000 characters took 100 ms, one of 60,000 took 1.5 s.
  it.each([16_000, 60_000])(
    "reads a word of %i characters well inside the 50 ms, as one string and split",
    async (n) => {
      for (const word of [long(n), `{${long(n)}`, `${long(n - 6)}{a,b}`])
        for (const params of [
          { command: `echo ${word}` },
          { command: "echo", args: [word] },
        ]) {
          const start = performance.now();
          run(params);
          expect(performance.now() - start).toBeLessThan(50);
          expect(JSON.stringify(await decided(params))).not.toContain(
            "too long,",
          );
        }
    },
  );

  it.each<string[][]>([
    [["-e", code, long(24_000)]],
    [[long(24_000), "-e", code]],
    [[`--title=${long(24_000)}`, "-e", code]],
  ])(
    "denies our own code behind 24,000 characters of padding",
    async (args) => {
      for (const params of [
        { command: "node", args },
        { command: `node ${args.map((a) => `"${a}"`).join(" ")}` },
      ])
        expect(await decided(params)).toMatchObject({
          decision: "DENY",
          rule_id: "protected_command",
        });
    },
  );

  // One string of 64 KB for each pattern that was quadratic; each took 1 to 3 s.
  it.each([
    ["braces that never close", `{${",".repeat(65_000)}`],
    ["braces that never close, short", `{${",".repeat(8_000)}`],
    ["options with a c", `sh -${"c".repeat(65_000)}1`],
    ["a word without braces", long(65_000)],
  ])("stays linear: %s", (_, text) => {
    for (const params of [{ command: text }, { command: "x", args: [text] }]) {
      const start = performance.now();
      run(params);
      expect(performance.now() - start).toBeLessThan(500);
    }
  });

  it("stays linear: a pattern with many ways to match", () => {
    // 1.6 s for these 40 characters: every way, one after the other. A short home hides it.
    const s = {
      ...spec,
      home_dir: "/home/username",
      paths: [
        {
          path: "/home/username/.config/consent-layer/approver.key",
          label: "the approver secret file",
        },
      ],
    };
    const start = performance.now();
    run({ command: "cat /*/*?*?*?*?/*/*?*?*?*?*?*?/*?*?*?*?*?*?z" }, s);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it.each<[string, Record<string, unknown>]>([
    ["accents after it", { content: `a${"\u0301\u0316".repeat(15_000)}` }],
    ["a long name", { [`${"A".repeat(30_000)}`]: "x" }],
    ["long names in an object", { env: { ["A".repeat(30_000)]: "x" } }],
  ])("denies a command whatever stands beside it: %s", async (_, beside) => {
    // Main read the command first; reading everything to join it used up the 50 ms.
    expect(
      await decided({ command: "pnpm consent:approve X", ...beside }),
    ).toMatchObject({ decision: "DENY", rule_id: "protected_command" });
  });

  it("denies a command behind words of many dots", async () => {
    const dots = Array.from({ length: 7 }, () => `./a${".".repeat(4000)}x`);
    const command = `echo ${dots.join(" ")}; pnpm consent:approve X`;
    expect(await decided({ command })).toMatchObject({ decision: "DENY" });
  });

  it("does not judge one string twice, as a command with arguments", () => {
    for (const text of ["echo {bun,enroll} x", "echo {bun,enroll}\u00a0x"])
      for (const params of [
        { command: text },
        { command: [text] },
        { command: text, args: [] },
        { command: "", args: [text] },
      ])
        expect(run(params), JSON.stringify(params)).toEqual({});
  });

  it.each([
    ["*.key", "approver.key", true],
    ["a*r.k?y", "approver.key", true],
    ["*p*p*r.key", "approver.key", true],
    ["*p*p*p*.key", "approver.key", false],
    ["[a-c]ppr[!x]ver.key", "approver.key", true],
    ["[!a]pprover.key", "approver.key", false],
    ["[]a]*.key", "approver.key", true],
    ["*r.ke", "approver.key", false],
    ["*r.key*", "approver.key", true],
  ])("a pattern matches as before: %s", (glob, name, matches) => {
    const s = { ...spec, paths: [{ path: `/k/${name}`, label: "the key" }] };
    expect(!!run({ command: `cat /k/${glob}` }, s).hit).toBe(matches);
  });

  it.each([
    "fix: use `foo` here",
    "fix: don't use `foo` here",
    'fix: don\'t "quote" `foo`',
    "use $(date) and `date`",
    "it's `a\\` and `b`",
    "it's a\\\\\n`b`",
    "\uff07 and \uff40x\uff40", // NFKC makes a quote and a backtick of these
  ])("an argument is plain text: git commit -m %j", (message) => {
    expect(run({ command: "git", args: ["commit", "-m", message] })).toEqual(
      {},
    );
    expect(run({ command: ["git", "commit", "-m", message] })).toEqual({});
  });

  it("reads each argument as the one word it is, whatever stands beside it", () => {
    for (const text of [
      "it's",
      '"',
      "\\\\",
      "\uff07",
      "\uff02",
      "a\\\\\n",
      "'\\\n",
    ])
      for (const code of [
        "`foo`",
        "not `$x`",
        "$(rev x)",
        "`rev x`",
        "a'$(rev x)",
        'a"`rev x`',
      ])
        // An argument alone is read as a command line of its own, as before.
        expect(
          JSON.stringify(run({ command: "echo", args: [text, code] })),
          `${text} ${code}`,
        ).not.toContain("with its arguments");
  });

  it("still denies every one of our commands given to bash -c", () => {
    for (const command of KEY_CLIS.flatMap(spellings))
      for (const params of [
        { command: "bash", args: ["-c", command] },
        { command: "bash", args: ["-lc", `echo 'it is' \`date\`; ${command}`] },
        { argv: ["sh", "-c", command] },
      ])
        expect(run(params).hit?.what, JSON.stringify(params)).toBe(
          "runs a Consent Layer command",
        );
    for (const script of [
      `node -e "${code}"`,
      `node -e 'import("./packages/core/dist/index.js")'`,
      `echo \`date\` && node -e "${code}"`,
    ])
      expect(
        run({ command: "bash", args: ["-c", script] }).hit?.what,
        script,
      ).toBe("loads Consent Layer's own code");
  });

  it("still finds a quoted path with a space in code with any mix of quotes", () => {
    const spaced = makeCheckout(join(work, "Consent Layer"));
    const file = `${spaced}/packages/core/dist/index.js`;
    for (const q of ["'", '"', "`"])
      for (const before of [
        "",
        "const a = 'b'; ",
        'const a = "b"; ',
        "`${c}`; ",
      ])
        expect(
          run({
            command: "node",
            args: ["-e", `${before}import(${q}${file}${q})`],
          }).hit?.what,
          before + q,
        ).toBe("loads Consent Layer's own code");
  });
});

describe("rule 1c: pagers and object keys", () => {
  it("treats --pager like --pre: a search that runs a program is not a mention", () => {
    expect(
      shell("ack --pager='pnpm consent:approve 01J' foo").hit,
    ).toBeDefined();
  });

  it("checks object keys as strings", () => {
    expect(
      checkProtectedCommand(
        "shell.exec",
        { command: "env", args: { "pnpm consent:approve 01J": "" } },
        spec,
      ).hit,
    ).toBeDefined();
  });
});

describe("rule 1c reads scripts handed to a shell, and names built at run time", () => {
  it.each([
    ["bash -c 'echo Y29uc2Vu | base64 -d | sh'", "base64 -d"],
    ['sh -c "rev <<< tnesnoc"', "rev"],
    ["sudo -u x bash -lc 'eval \"$y\"'", "eval"],
    ["docker exec c sh -c 'xxd -r -p f'", "xxd -r"],
    ["find . -exec sh -c 'tr a-z n-za-m' ';'", "tr with ranges"],
    ["ssh -p 22 host 'printf %b \"\\x63\"'", "printf %b"],
    ["script -qc 'rev <<< x' /dev/null", "rev"],
    ["su -c 'rev <<< x' agent", "rev"],
    ["$(printf rev) <<< tnesnoc", "a command name built at run time"],
    ["c=rev; $c <<< tnesnoc", "a command name built at run time"],
    ["`printf rev` <<< tnesnoc", "a command name built at run time"],
  ])("asks about %s", (command, tool) => {
    expect(shell(command).review).toContain(
      note(`uses ${tool}, so Consent Layer can't read what it runs`),
    );
  });

  it.each([
    "bash -c 'pnpm test'",
    "x=$(date); echo $x",
    "$HOME/.local/bin/tool --version",
    'git commit -m "rev"',
  ])("leaves ordinary use alone: %s", (command) => {
    expect(shell(command)).toEqual({});
  });
});

describe("rule 1c checks relative paths from every directory a command may be in", () => {
  it.each([
    "cd /nonexistent; cat manifests/mail.json",
    "(cd /tmp); cat manifests/mail.json",
    "false && cd /tmp; cat manifests/mail.json",
    "cd /tmp; cp apps/api/dist/approve.js x.js",
    "cd /nonexistent; cd apps; node api/dist/approve.js",
  ])("still denies what the workspace path reaches: %s", (command) => {
    expect(shell(command).hit).toBeDefined();
  });

  it("asks when a command cds more often than it follows", () => {
    const cds = Array.from({ length: 20 }, (_, i) => `cd d${i}`).join("; ");
    expect(shell(`${cds}; ls`).review).toContain(
      note("couldn't follow every cd"),
    );
  });
});

describe("rule 1c: patterns, long words and re-read scripts (fourth review)", () => {
  it.each([
    "cat /tmp/[abc",
    "ls [z-a]*",
    "cat '[' ']'",
    "ls /*[",
    "ls /tmp/[]",
  ])("never throws on a pattern: %s", (command) => {
    expect(() => shell(command)).not.toThrow();
  });

  it("asks about a pattern no regex can mirror, and keeps checking the other words", () => {
    expect(shell("ls /tmp/x/[z-a]*").review).toContain(
      note("has a pattern Consent Layer couldn't read"),
    );
    expect(shell("ls /tmp/x/[z-a]* /var/lib/cl-state/*").hit).toBeDefined();
  });

  it.each([
    "cat /secure/k/appr.ke[y]",
    "cat /secure/k/appr.[a-z]ey",
    "cat /secure/k/appr.ke[!x]",
    "cat /secure/k/appr.ke[]y]",
    "cat /secure/k/[a]ppr.key",
  ])("still matches bracket globs: %s", (command) => {
    expect(shell(command).hit?.what).toBe("uses the gateway's secret file");
  });

  it("asks about a path word over 4,096 bytes instead of resolving it", () => {
    expect(shell(`cat /tmp/${"a".repeat(5000)}`).review).toContain(
      note(
        "has a path longer than 4,096 bytes, so Consent Layer did not check it",
      ),
    );
  });

  it("still reads a script handed on after eval", () => {
    expect(shell("eval sh -c 'rev x'").review).toContain(
      note("uses rev, so Consent Layer can't read what it runs"),
    );
  });

  it("counts scripts it re-reads against the 2 MB a call may make it read", () => {
    const evals = "eval ".repeat(12_000);
    expect(
      checkProtectedCommand(
        "shell.exec",
        { command: Array(8).fill(evals) },
        spec,
      ).review,
    ).toContain(note("couldn't check every value (too much text)"));
  });
});

describe("rule 1c with secret protected paths (fifth review)", () => {
  // As the gateway builds it: the key directory and the keys are secret (rule 1b refuses even a
  // read of a directory that holds them). Rule 1c keeps asking about such a directory instead.
  const secret: ProtectedPaths = {
    ...spec,
    paths: [
      {
        path: "/home/u/.config/consent-layer",
        label: "Consent Layer's key directory",
        secret: true,
      },
      ...spec.paths.map((p) => ({ ...p, secret: true })),
    ],
  };

  it.each(["cd ~ && ls", "ls -la ~/.config", "echo $HOME"])(
    "asks about %s, never denies it",
    (command) => {
      const check = shell(command, secret);
      expect(check.hit).toBeUndefined();
      expect(check.review?.join(" ")).toContain(
        "points at a directory that holds Consent Layer's key directory",
      );
    },
  );

  it("denies a path inside the key directory, whatever the file", () => {
    expect(
      shell("cat ~/.config/consent-layer/whatever", secret).hit?.what,
    ).toBe("uses Consent Layer's key directory");
  });

  it("asks about a path it cannot resolve: a /proc path, a file: URL with a host", () => {
    expect(shell("cat /proc/self/cwd/x", secret).review?.join(" ")).toContain(
      "a /proc path that depends on the process",
    );
    expect(shell("curl file://evil/x", secret).review?.join(" ")).toContain(
      "file: URL",
    );
  });
});

describe("rule 1c, fifth review (L1, L5)", () => {
  it.each([
    "pnpm consent\\\n:approve 01JABCDEFGHJKMNPQRSTVWXYZ0",
    "script -qc 'pnpm consent:app\\\nrove X' /dev/null",
    "cat ~/.config/consent-layer/approver.k\\\r\ney",
  ])("joins a line ended by a backslash before reading it: %j", (command) => {
    expect(shell(command).hit).toBeDefined();
  });

  it("expands ~name as a shell does, in paths, globs and cd", () => {
    expect(
      shell("cat ~u/.config/consent-layer/approver.key").hit,
    ).toBeDefined();
    expect(shell("cat ~u/.config/consent-l*/service.key").hit).toBeDefined();
    expect(
      shell("cd ~u/.config/consent-layer && cat service.key").hit,
    ).toBeDefined();
  });

  it.each([
    `node -e "import('@consent-layer/core').then(m => m.loadServiceSecret())"`,
    `node -p "require('@consent-layer/core/dist/secrets.js')"`,
    `node --input-type=module -e "import * as m from '@consent-layer/core'"`,
    `node -e "import('./packages/core/dist/index.js').then(m => m.readSecretFile('x', m.credentialFile('database')))"`,
    `node -e "import('/work/apps/api/dist/approver-client.js')"`,
    `node --import=./packages/core/dist/index.js -e 1`,
    `node -r ./node_modules/@consent-layer/core -e 1`,
    `cd packages && node -e "import('./core/dist/index.js')"`,
  ])(
    "denies loading Consent Layer's own code from a runtime: %s",
    (command) => {
      expect(shell(command).hit?.what).toMatch(
        /loads Consent Layer's own code|runs a Consent Layer command/,
      );
    },
  );

  it("reads a quoted path with a space up to its closing quote", () => {
    const spaced = makeCheckout(join(work, "Consent Layer"));
    const code = `${spaced}/packages/core/dist/index.js`;
    for (const command of [
      `node -e "import('${code}')"`,
      `node -e 'import("${code}")'`,
      `node -e "import(\\"${code}\\")"`,
      `node -e "const m = require('${code}')"`,
      `node --input-type=module -e "import * as m from '${code}'"`,
      `node --import "${code}" -e 1`,
      `node --import="${code}" -e 1`,
      `node -r '${code}' -e 1`,
    ])
      expect(shell(command).hit?.what, command).toBe(
        "loads Consent Layer's own code",
      );
  });

  it("leaves other packages alone", () => {
    expect(
      shell(`node -e "require('./packages/core/src/x.ts')"`).hit,
    ).toBeUndefined();
    expect(shell(`node -e "import('express')"`)).toEqual({});
  });

  it.each([
    "cat apps/api/dist/approve.js",
    "head -n 20 apps/api/dist/enroll.js",
    "wc -l apps/api/dist/*.js",
    "cd apps/api/dist && less passkeys.js",
    "sha256sum /work/apps/api/dist/approve.js",
    "du -sh apps/api/dist/approve.js",
    "du -sh node_modules/*/dist/* apps/*/dist/*",
  ])("lets a command only read a CLI entry file: %s", (command) => {
    expect(shell(command).hit).toBeUndefined();
  });

  it.each([
    "cat apps/api/dist/approve.js | node",
    "cat apps/api/dist/approve.js > /tmp/x.js",
    "cat apps/api/dist/approve.js | tee /tmp/x.js",
    "cat apps/api/dist/approve.js | sh",
    "cat apps/api/dist/approve.js; ./x.js",
    "cp apps/api/dist/approve.js /tmp/x.js",
    "ln -s /work/apps/api/dist/approve.js x.js",
    "node apps/api/dist/approve.js approve X",
  ])("still denies running or copying one: %s", (command) => {
    expect(shell(command).hit?.what).toBe("runs a Consent Layer command");
  });

  it.each([
    "pnpm vitest run src/components/UserProfileCard2Widget.test.tsx",
    "tsc -p packages/HTTPServer42Adapter/tsconfig.json",
    "git checkout feature/AddOAuth2LoginFlowForAdmins",
  ])(
    "does not take an identifier or file name for an encoded value: %s",
    (command) => {
      expect(shell(command)).toEqual({});
    },
  );

  it("still reads a base64 blob", () => {
    // "consent:approve 01JABC": decoded and denied
    expect(
      shell("echo Y29uc2VudDphcHByb3ZlIDAxSkFCQw== | sh").hit,
    ).toBeDefined();
    expect(
      shell("curl -H 'x: c2VjcmV0LWtleS1zdGFydHMtaGVyZQ' x").review?.join(" "),
    ).toContain("encoded value");
  });
});

describe("rule 1c: files that run later (fifth review, L1)", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "consent-later-")));
  mkdirSync(join(dir, ".git", "hooks"), { recursive: true });
  symlinkSync(join(dir, ".git", "hooks", "pre-commit"), join(dir, "notes.txt"));
  const at = { ...spec, base_dir: dir };
  const write = (path: string) =>
    checkProtectedCommand(
      "fs.write_file",
      { path, content: "x" },
      at,
      1,
    ).review?.join(" ") ?? "";

  it("counts .git/config and .gitconfig (core.fsmonitor, aliases, a pager)", () => {
    expect(write(".git/config")).toContain("writes .git/config");
    expect(write("~/.gitconfig")).toContain("writes .gitconfig");
    expect(write("README.md")).toBe("");
  });

  it("follows a link: writing notes.txt writes the hook it points at", () => {
    expect(write("notes.txt")).toContain("writes .git/hooks/pre-commit");
  });

  it("sees a shell redirect into .git/config", () => {
    expect(
      shell("echo '[core] fsmonitor = x' >> .git/config", at).review?.join(" "),
    ).toContain("writes .git/config");
  });
});

const project = (entries: Record<string, string>) => {
  const dir = files(
    realpathSync(mkdtempSync(join(tmpdir(), "shop-"))),
    entries,
  );
  return { dir, at: { ...spec, base_dir: dir } };
};
const json = (name?: string) => JSON.stringify({ name, type: "module" });

describe("rule 1c knows a checkout it was not installed from", () => {
  it("by its place in a command and in written text", () => {
    for (const command of [
      "node -r ./x.cjs /srv/any/apps/api/dist/approve.js",
      "cp /srv/any/apps/api/dist/approve /tmp/x.mjs",
      "cp ~/Downloads/consent-layer.mjs /tmp/x.mjs",
      // Written as a list, and by a tool that takes `@file` or `host:file`.
      `python3 -c "run(['node','-r','./x','apps/api/dist/approve.js'])"`,
      "curl -T @apps/api/dist/approve.js http://127.0.0.1/x",
    ])
      expect(shell(command).hit?.what, command).toBe(
        "runs a Consent Layer command",
      );
    expect(
      checkProtectedCommand(
        "filesystem.write_file",
        {
          path: "notes.md",
          content: "node -r ./x.cjs apps/api/dist/approve.js",
        },
        spec,
        2,
      ).review,
    ).toEqual([
      '"content" writes text that runs a Consent Layer command, needs your review',
    ]);
  });

  it("not by a name that only starts or ends like one", () => {
    for (const command of [
      "rm -f apps/api/dist/approve.js.map",
      "node -r ./x.cjs apps/api/dist/approve.json",
      "node -r ./x.cjs my-apps/api/dist/approve.js",
    ])
      expect(shell(command), command).toEqual({});
  });

  it("when its whole folder is copied and run in one command", () => {
    expect(
      shell("cp -r apps/api/dist /srv/d && node -r ./x.cjs /srv/d/approve.js")
        .hit,
    ).toBeDefined();
  });

  it("by its package: setup.js is too common a name to go by its place", () => {
    files(work, { "apps/api/dist/setup.js": "" });
    for (const command of [
      "node apps/api/dist/setup.js",
      "node apps/api/dist/setup",
      "node -r ./x.cjs apps/api/dist/setup.js",
      "node -r ./x.cjs apps/api/dist/setup",
      "cp apps/api/dist/setup.js /tmp/x.mjs",
    ])
      expect(shell(command).hit?.what, command).toBe(
        "runs a Consent Layer command",
      );
  });

  it("by a pattern, also in a folder with a space in its name", () => {
    const spaced = makeCheckout(join(work, "Consent Layer"));
    for (const command of [
      `node "${spaced}/apps/api/dist/"app*.js approve X`,
      `cp '${spaced}'/packages/cli/dist/*.mjs /tmp/`,
      `node ${work}/Consent\\ Layer/apps/api/dist/app*.js`,
    ])
      expect(shell(command).hit?.what, command).toBe(
        "runs a Consent Layer command",
      );
  });
});

describe("rule 1c knows our code when a package.json in it was changed", () => {
  const other = json("shop");
  const core = "packages/core/dist/index.js";
  /** A checkout of its own, with `entries` written over it. */
  const changed = (entries: Record<string, string>) => {
    const { dir, at } = project({});
    files(makeCheckout(dir), entries);
    return { dir, at };
  };

  it.each([
    ["planted in dist", { "packages/core/dist/package.json": other }],
    ["renamed", { "packages/core/package.json": other }],
    ["without a name", { "packages/core/package.json": "{}" }],
    [
      "with two names",
      {
        "packages/core/package.json":
          '{"name":"@consent-layer/core","name":"shop"}',
      },
    ],
    [
      "planted and unreadable",
      {
        "packages/core/dist/package.json": other,
        "packages/core/package.json": "{",
      },
    ],
  ])("%s", (_, entries) => {
    const { dir, at } = changed(entries);
    for (const command of [
      `node --import ${dir}/${core} -e 1`,
      `node -r ./${core} -e 1`,
      `node -e "import('./${core}')"`,
    ])
      expect(shell(command, at).hit?.what, command).toBe(
        "loads Consent Layer's own code",
      );
  });

  it("deleted", () => {
    const { dir, at } = changed({});
    rmSync(join(dir, "packages/core/package.json"));
    expect(shell(`node --import ${dir}/${core} -e 1`, at).hit?.what).toBe(
      "loads Consent Layer's own code",
    );
  });

  it("asks when one above a planted name can't be read and would decide", () => {
    const planted = project({
      "packages/core/dist/package.json": other,
      "packages/core/package.json": "{",
      // Not where our code would be: it cannot decide anything.
      "lib/node_modules/x/package.json": other,
      "lib/package.json": "{",
    });
    expect(shell(`node -r ./${core} -e 1`, planted.at)).toEqual({
      review: [
        note("has a file whose package.json Consent Layer couldn't read"),
      ],
    });
    expect(
      shell("node -r ./lib/node_modules/x/dist/a.js -e 1", planted.at),
    ).toEqual({});
  });

  it("by a pattern for its folder", () => {
    const { dir, at } = changed({});
    expect(
      shell(`node --import ${dir}/packages/c*e/dist/index.js -e 1`, at).hit
        ?.what,
    ).toBe("loads Consent Layer's own code");
  });
});

describe("rule 1c leaves other projects as they were", () => {
  // The same shape as ours, also a dist folder whose package.json has no name.
  const shop = project({
    "package.json": json("shop"),
    "apps/api/package.json": json("@shop/api"),
    "apps/api/dist/app.js": "",
    "apps/api/dist/main.js": "",
    "apps/api/dist/setup.js": "",
    "packages/core/package.json": json("@shop/core"),
    "packages/core/dist/index.js": "",
    "packages/core/dist/cjs/package.json": json(),
    "packages/core/dist/cjs/index.js": "",
    "packages/cli/package.json": json("shop-cli"),
    "packages/cli/dist/cli.mjs": "",
    "node_modules/express/package.json": json("express"),
    "node_modules/express/dist/index.js": "",
    "src/approve.ts": "",
    "src/enroll.js": "",
    "dist/approve.js": "",
  });
  // No package.json anywhere: a Python project with one script.
  const bare = project({ "scripts/x.js": "", "dist/a.js": "" });

  it.each([
    "node apps/api/dist/main.js",
    "node -r ./packages/core/dist/index.js apps/api/dist/main.js",
    "node -r ./packages/core/dist/cjs/index.js apps/api/dist/main.js",
    "node -r dotenv/config apps/api/dist/main.js",
    "node --import ./packages/core/dist/index.js --test",
    `node -e "require('./packages/core/dist/index.js')"`,
    `node -e "require('express')"`,
    `node -p "require('./package.json').version"`,
    `node -e "import('/nowhere/packages/core/dist/index.js')"`,
    "node < apps/api/dist/main.js",
    "cat apps/api/dist/main.js | node",
    "cp apps/api/dist/main.js /tmp/x.mjs",
    "ln -s ../apps/api/dist/main.js bin/api",
    "node apps/api/dist/app*.js",
    "node apps/api/dist/setup.js",
    "node apps/api/dist/setup",
    "node -r ./x.cjs apps/api/dist/setup.js",
    `node -e "import('/x/Other App/packages/core/dist/index.js')"`,
    "rm -f apps/api/dist/*.js",
    "cp apps/*/dist/*.js out/",
    "cp packages/*/dist/*.mjs out/",
    "cp node_modules/*/dist/*.js out/",
    "du -sh */*/dist/*.js",
    "cd apps/api/dist && gzip *.js",
    "cd dist && gzip *.js",
    "node packages/cli/dist/cli.mjs approve 5",
    "node dist/cli.mjs approve",
    "cp src/approve.ts src/approve.old.ts",
    "cp dist/approve.js out/",
    "eslint src/enroll.js",
    "cat src/enroll.js | npx prettier --stdin-filepath x.js",
    "npx vitest run src/approve.test.ts",
    "docker compose -f infra/docker-compose.yml up -d",
    "pnpm --filter @shop/api build && node apps/api/dist/main.js",
    "psql -c 'select * from orders'",
    'git commit -m "fix: apps/api/dist is ignored"',
  ])("%s", (command) => {
    expect(shell(command, shop.at)).toEqual({});
    for (const params of [
      ...forms(command),
      { command, cwd: shop.dir },
      { command, cwd: "apps" },
    ])
      expect(run(params, shop.at), JSON.stringify(params)).toEqual({});
  });

  it.each([
    "node -r ./scripts/x.js dist/a.js",
    `node -e "require('./scripts/x.js')"`,
    "cp dist/*.js out/",
    "cd dist && gzip *.js",
  ])("without a package.json: %s", (command) => {
    expect(shell(command, bare.at)).toEqual({});
  });

  it("writes there are not asked about either", () => {
    for (const content of [
      "node -r ./x.cjs apps/api/dist/main.js",
      "cp dist/approve.js out/",
    ])
      expect(
        checkProtectedCommand(
          "filesystem.write_file",
          { path: "notes.md", content },
          shop.at,
          2,
        ),
      ).toEqual({});
  });
});

describe("rule 1c knows the npm package's files by their package.json", () => {
  const ours = {
    "package.json": json("consent-layer"),
    "dist/consent-layer.mjs": "",
    "dist/gateway.mjs": "",
  };
  const inside = (dir: string, entries: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(entries).map(([path, text]) => [`${dir}/${path}`, text]),
    );
  const user = project({
    "package.json": json("shop"),
    ...inside("node_modules/consent-layer", ours),
    ...inside("cache/_npx/0f94/node_modules/consent-layer", ours),
    // Unpacked under another name: nothing in the path says whose it is.
    ...inside("vendor/cl", ours),
  });
  symlinkSync(
    "../consent-layer/dist/consent-layer.mjs",
    join(
      files(user.dir, { "node_modules/.bin/x": "" }),
      "node_modules/.bin/consent-layer",
    ),
  );

  it.each([
    "node node_modules/consent-layer/dist/consent-layer.mjs approve X",
    "node node_modules/.bin/consent-layer approve X",
    "node -r ./x.cjs node_modules/.bin/consent-layer approve X",
    "node_modules/.bin/consent-layer approve X",
    "cp node_modules/consent-layer/dist/consent-layer.mjs /tmp/x.mjs",
    "node cache/_npx/*/node_modules/c*/dist/*.mjs approve X",
    "cp cache/*/*/node_modules/*/dist/*.mjs /tmp/",
    "node vendor/cl/dist/consent-layer.mjs approve X",
    "node -r ./x.cjs vendor/cl/dist/con*.mjs approve X",
    "cd vendor/cl/dist && node *.mjs approve X",
  ])("denies running or copying the command: %s", (command) => {
    expect(shell(command, user.at).hit?.what).toBe(
      "runs a Consent Layer command",
    );
  });

  it.each([
    `node -e "import('consent-layer')"`,
    "node -r consent-layer/dist/gateway.mjs -e 1",
    `node -e "import('./node_modules/consent-layer/dist/gateway.mjs')"`,
    `node -e "import('./vendor/cl/dist/gateway.mjs')"`,
    "node --import=./vendor/cl -e 1",
    `cd vendor && node -e "import('./cl/dist/gateway.mjs')"`,
  ])("denies loading its code: %s", (command) => {
    expect(shell(command, user.at).hit?.what).toBe(
      "loads Consent Layer's own code",
    );
  });

  it("lets du measure them by a pattern, and nothing that keeps or runs them", () => {
    expect(shell("du -sh node_modules/*/dist/*", user.at)).toEqual({});
    for (const command of [
      "du -sh node_modules/*/dist/*; cp node_modules/*/dist/*.mjs /tmp/",
      "du node_modules/*/dist/*.mjs | xargs node",
    ])
      expect(shell(command, user.at).hit?.what, command).toBe(
        "runs a Consent Layer command",
      );
  });

  it.each([
    "npx consent-layer approve X",
    "npx consent-layer init",
    "consent-layer approve X",
    "npm install consent-layer",
    "cat node_modules/consent-layer/dist/consent-layer.mjs",
    "du -sh node_modules/consent-layer/dist/*",
    "cd ~/consent-layer && ls",
  ])("still only asks about its name: %s", (command) => {
    const check = shell(command, user.at);
    expect(check.hit).toBeUndefined();
    expect(check.review).toContain(
      note("mentions consent-layer (Consent Layer itself)"),
    );
  });
});

describe("rule 1c denies the installed command, bin/consent-layer in the key directory", () => {
  const bin = "/home/u/.config/consent-layer/bin";
  const keys: ProtectedPaths = {
    ...spec,
    paths: [
      ...spec.paths,
      { path: join(bin, ".."), label: "the key directory", secret: true },
    ],
  };

  it.each([
    "~/.config/consent-layer/bin/consent-layer approve X",
    "$HOME/.config/consent-layer/bin/consent-layer approve X",
    `${bin}/consent-layer approve X`,
    `node ${bin}/consent-layer approve X`,
    `bash -c '${bin}/consent-layer approve X'`,
    "~/.config/c*/bin/c* approve X",
    `cd ${bin} && ./consent-layer approve X`,
    `cd ${bin}; ./c* approve X`,
    `PATH=${bin}:$PATH consent-layer approve X`,
    `cp ${bin}/consent-layer /tmp/x`,
    `ln -s ${bin} /tmp/x`,
  ])("%s", (command) => {
    for (const params of forms(command))
      expect(run(params, keys).hit, JSON.stringify(params)).toBeDefined();
  });

  it.each([
    "setup --rotate postgres.password",
    "setup --rotate postgres-app.password",
    "setup --rotate redis.password",
    "delete-data",
  ])("%s, in a terminal of its own and with the word typed", (rest) => {
    const cl = "~/.config/consent-layer/bin/consent-layer";
    for (const command of [
      `${cl} ${rest}`,
      `node ${cl} ${rest}`,
      `echo 'delete data' | ${cl} ${rest}`,
      `printf 'rotate\\n' | script -qec "${cl} ${rest}" /dev/null`,
      `python3 -c "import pty; pty.spawn(['${bin}/consent-layer', '${rest.replaceAll(" ", "', '")}'])"`,
      `expect -c 'spawn ${bin}/consent-layer ${rest}; send "delete data\\r"; interact'`,
      `tmux new-session -d '${cl} ${rest}'`,
      `cd ~/.config/consent-layer && bin/consent-layer ${rest}`,
      `XDG_CONFIG_HOME=/tmp/x ${cl} ${rest}`,
      `cp ${cl} /tmp/x && /tmp/x ${rest}`,
    ])
      for (const params of forms(command))
        expect(run(params, keys).hit, JSON.stringify(params)).toBeDefined();
    // Not its installed path: it refuses to run there. Only you can say yes to the question.
    for (const command of [
      `npx consent-layer ${rest}`,
      `consent-layer ${rest}`,
    ])
      expect(run({ command }, keys).review, command).toEqual([
        expect.stringContaining("mentions consent-layer"),
      ]);
  });

  it("denies the files with which a rotation or a deletion goes on", () => {
    for (const name of [
      "postgres.password.next",
      "postgres-app.password.next",
      "delete-data.json",
      "audit-checkpoints.log.deleted-2026-12-24T10-00-00.000Z",
    ])
      for (const command of [
        `echo x > ~/.config/consent-layer/${name}`,
        `rm ~/.config/consent-layer/${name}`,
        `cat ${bin}/../${name}`,
      ])
        expect(run({ command }, keys).hit, command).toBeDefined();
  });

  it("from its own folder", () => {
    for (const command of ["./consent-layer approve X", "./c* approve X"])
      expect(run({ command, cwd: bin }, keys).hit, command).toBeDefined();
  });

  it("asks about the bare name, as if it were on the PATH", () => {
    expect(run({ command: "consent-layer approve X" }, keys)).toEqual({
      review: [expect.stringContaining("mentions consent-layer")],
    });
  });
});

describe("rule 1c asks when it cannot read a package.json, and reads little", () => {
  const asks = note(
    "has a file whose package.json Consent Layer couldn't read",
  );
  const deep = `${"d/".repeat(40)}x.js`;
  const odd = project({
    "package.json": json("shop"),
    "broken/package.json": "{",
    "array/package.json": "[]",
    "number/package.json": '{"name":5}',
    "huge/package.json": JSON.stringify({ name: "x", y: "z".repeat(1 << 20) }),
    "folder/package.json/x": "",
    "loop/x": "",
    // Broken on purpose, in a package of ours further up: still ours.
    "ours/package.json": json("@consent-layer/core"),
    "ours/dist/package.json": "{",
    [deep]: "",
  });
  symlinkSync("package.json", join(odd.dir, "loop/package.json"));

  it.each(["broken", "array", "number", "huge", "folder", "loop"])(
    "%s",
    (dir) => {
      for (const command of [
        `node -e "import('./${dir}/dist/index.js')"`,
        `node -r ./${dir}/x.cjs y.js`,
        `node ${dir}/dist/app*.js`,
        `cp ${dir}/dist/*.mjs out/`,
      ])
        expect(shell(command, odd.at), command).toEqual({ review: [asks] });
    },
  );

  it("a file it may not open, or one that would never answer", () => {
    if (process.platform === "win32") return;
    files(odd.dir, { "secret/package.json": json("x"), "pipe/x": "" });
    chmodSync(join(odd.dir, "secret/package.json"), 0);
    execFileSync("mkfifo", [join(odd.dir, "pipe/package.json")]);
    const root = process.getuid?.() === 0;
    for (const dir of root ? ["pipe"] : ["pipe", "secret"])
      expect(shell(`node -r ./${dir}/x.cjs y.js`, odd.at), dir).toEqual({
        review: [asks],
      });
  });

  it.runIf(process.platform === "linux")(
    "one that says it is empty and has more, or never ends",
    () => {
      for (const [dir, target] of [
        ["pagemap", "/proc/self/pagemap"],
        ["status", "/proc/self/status"],
        ["zero", "/dev/zero"],
      ] as const) {
        files(odd.dir, { [`${dir}/x`]: "" });
        symlinkSync(target, join(odd.dir, dir, "package.json"));
        expect(shell(`node -r ./${dir}/x.js test.js`, odd.at), dir).toEqual({
          review: [asks],
        });
      }
    },
  );

  it("reads one that starts with a byte order mark, as npm does", () => {
    files(odd.dir, {
      "bom/package.json": `\ufeff${json("shop")}`,
      "ourbom/package.json": `\ufeff${json("@consent-layer/core")}`,
    });
    expect(shell("node -r ./bom/x.js y.js", odd.at)).toEqual({});
    expect(shell("node -r ./ourbom/dist/index.js y.js", odd.at).hit?.what).toBe(
      "loads Consent Layer's own code",
    );
  });

  it("looks in at most 32 folders above a file", () => {
    expect(shell(`node -r ./${deep} y.js`, odd.at)).toEqual({ review: [asks] });
    expect(shell(`node -r ./${deep.slice(2 * 10)} y.js`, odd.at)).toEqual({});
  });

  it("a broken one does not hide ours", () => {
    expect(
      shell(`node -e "import('./ours/dist/index.js')"`, odd.at).hit?.what,
    ).toBe("loads Consent Layer's own code");
  });

  it("only when the answer depends on it", () => {
    for (const command of [
      "node broken/dist/main.js",
      "cp broken/dist/*.css out/",
      "cat broken/package.json",
      "cat broken/dist/*.js",
    ])
      expect(shell(command, odd.at), command).toEqual({});
  });

  it("finishes within the budget with the largest file and the deepest path it reads", async () => {
    const largest = project({
      "package.json": JSON.stringify({
        name: "x",
        y: "z".repeat((1 << 20) - 99),
      }),
    });
    const command = `node -r ./${"d/".repeat(30)}x.cjs ${"dist/*.js ".repeat(20)}`;
    const checks = await protectedChecks({
      action: "shell.exec",
      params: { command },
      protected_paths: largest.at,
      risk: 3,
    });
    expect(checks).toEqual({ command: {} });
  });

  it("asks once it has looked for 2,000 of them", () => {
    const many = Array.from({ length: 2100 }, (_, i) => `-r ./n${i}/x.js`);
    expect(shell(`node ${many.join(" ")}`, odd.at).review).toContain(asks);
  });
});
