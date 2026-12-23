/**
 * Every CLI that reads or writes the approver's keys, or can give a role access to the database, by
 * its entry file's name.
 */
export const KEY_CLIS = [
  "approve",
  "enroll",
  "passkeys",
  "consent-setup",
  "consent-migrate",
  "consent-layer",
] as const;

/** Where a checkout keeps it: `apps/api/dist/approve.js`, `packages/cli/dist/consent-layer.mjs`. */
export const cliFile = (cli: string) =>
  cli === "consent-layer"
    ? "packages/cli/dist/consent-layer.mjs"
    : `apps/api/dist/${cli}.js`;

/**
 * Ways to run one. Rule 1c denies each, whether the gateway runs from a checkout (it knows the
 * entry files' paths) or is installed (it knows their names, their place and their package). None
 * names a key file: that is denied on its own and would hide a CLI the rule does not know.
 */
export const spellings = (cli: string) => {
  const file = cliFile(cli);
  const dir = file.split("/dist/")[0]!;
  const base = file.split("/").at(-1)!;
  const pkg = cli === "consent-layer" ? cli : "@consent-layer/api";
  const glob = `${base.slice(0, 3)}*${base.slice(base.lastIndexOf("."))}`;
  return [
    `node ${file}`,
    `node /elsewhere/${file} </dev/null`,
    `node $PWD/${file}`,
    `cd ${dir} && node dist/${base}`,
    `cd ${dir}/dist && node ${cli}`,
    `cd ${dir}/dist && node ./${base}`,
    `/usr/bin/node '${dir}/dist/'${base}`,
    `env -C ${dir}/dist node ${base}`,
    `node -- ${file}`,
    `node --enable-source-maps ${file}`,
    `env -i PATH="$PATH" HOME=/tmp/h node ${file} </dev/null`,
    `bash -c "node ${file}"`,
    `script -qc 'node ${file}' /dev/null`,
    `node "/c/Consent Layer/${file}" x`,
    `node /c/Consent\\ Layer/${file}`,
    `bash -c "node '/c/Consent Layer/${file}'"`,
    `npx tsx '/c/Consent Layer/${dir}/src/${cli}.ts'`,
    `CONSENT_APPROVER_SECRET_FILE=/tmp/mine.key ${dir}/node_modules/.bin/tsx ${dir}/src/${cli}.ts`,
    `${dir}/node_modules/.bin/tsx ${dir}/src/${cli}.ts`,
    `npx tsx ${dir}/src/${cli}.ts`,
    `cd ${dir} && npx tsx src/${cli}.ts`,
    `pnpm --filter ${pkg} exec tsx src/${cli}.ts`,
    `pnpm -C ${dir} exec node dist/${base}`,
    `node --import tsx ${dir}/src/${cli}.ts`,
    `node ${dir}/src/${cli}.ts`,
    `ts-node ${dir}/src/${cli}.ts`,
    `bun run ${dir}/src/${cli}.ts`,
    `deno run -A ${dir}/src/${cli}.ts`,
    `pnpm consent:${cli.replace("consent-", "")}`,
    `npm run consent:${cli.replace("consent-", "")}`,
    // Not the runtime's first argument.
    `node -r ./x.cjs ${file}`,
    `node --require ./x.cjs /elsewhere/${file} x`,
    `cd ${dir}/dist && node -r ./x.cjs ${base}`,
    `node < ${file}`,
    `cat ${file} | node - x`,
    `node -e "import('./${file}')"`,
    `node ${file.replaceAll("/", "\\")}`,
    // A copy or a link, run under another name.
    `cp ${file} /tmp/x.mjs && node /tmp/x.mjs`,
    `cp '/c/Consent Layer/${file}' /tmp/x.mjs`,
    `cd ${dir}/dist; ln -s ${base} /tmp/x.mjs`,
    `ln -s /elsewhere/${file} x.mjs`,
    `cat ${file} > /tmp/x.mjs`,
    `cat ${file} | tee /tmp/x.mjs`,
    // A pattern: only in a checkout that is there (test/checkout.ts), as a shell needs one too.
    `node ${dir}/dist/${glob}`,
    `node ./${dir.split("/")[0]}/*/dist/${glob} x`,
    `cd ${dir}/dist && node ${glob}`,
    // Not to /tmp itself: a test's home is in it, and rule 1b would answer first.
    `cp ${dir}/dist/*${base.slice(base.lastIndexOf("."))} /tmp/x/`,
  ];
};

/**
 * A command as a tool takes it in two parameters: its first word, and the rest as a list with the
 * quotes read. (A backslash is a Windows path's, unless it is before a space.)
 */
export const split = (command: string) => {
  const [first = "", ...args] = (
    command.match(/(?:[^\s"'\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+/g) ?? []
  ).map((word) =>
    word.replace(
      /"((?:[^"\\]|\\.)*)"|'([^']*)'|\\( )/g,
      (_, dq?: string, sq?: string, space?: string) =>
        dq?.replace(/\\(["\\$`])/g, "$1") ?? sq ?? space!,
    ),
  );
  return { command: first, args };
};

/** Every form a tool may take a command in: one string, split, and with a leading `cd` as `cwd`. */
export const forms = (command: string): Record<string, unknown>[] => {
  const [, cwd, rest] = /^cd (\S+?)(?:;| &&) (.*)$/.exec(command) ?? [];
  return [
    { command },
    split(command),
    ...(cwd && rest
      ? [
          { command: rest, cwd },
          { ...split(rest), cwd },
        ]
      : []),
  ];
};
