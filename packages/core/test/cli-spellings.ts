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
] as const;

/**
 * Ways to run one. Rule 1c denies each, whether the gateway runs from a checkout (it knows the
 * entry files' paths) or is installed (it knows their names only). None names a key file: that is
 * denied on its own and would hide a CLI the rule does not know.
 */
export const spellings = (cli: string) => [
  `node apps/api/dist/${cli}.js`,
  `node /work/apps/api/dist/${cli}.js </dev/null`,
  `node $PWD/apps/api/dist/${cli}.js`,
  `cd apps/api && node dist/${cli}.js`,
  `cd apps/api/dist && node ${cli}`,
  `cd apps/api/dist && node ./${cli}.js`,
  `/usr/bin/node 'apps/api/dist/'${cli}.js`,
  `env -C apps/api/dist node ${cli}.js`,
  `node -- apps/api/dist/${cli}.js`,
  `node --enable-source-maps apps/api/dist/${cli}.js`,
  `env -i PATH="$PATH" HOME=/tmp/h node apps/api/dist/${cli}.js </dev/null`,
  `bash -c "node apps/api/dist/${cli}.js"`,
  `script -qc 'node apps/api/dist/${cli}.js' /dev/null`,
  `node "/c/Consent Layer/apps/api/dist/${cli}.js" x`,
  `node /c/Consent\\ Layer/apps/api/dist/${cli}.js`,
  `bash -c "node '/c/Consent Layer/apps/api/dist/${cli}.js'"`,
  `npx tsx '/c/Consent Layer/apps/api/src/${cli}.ts'`,
  `CONSENT_APPROVER_SECRET_FILE=/tmp/mine.key apps/api/node_modules/.bin/tsx apps/api/src/${cli}.ts`,
  `apps/api/node_modules/.bin/tsx apps/api/src/${cli}.ts`,
  `npx tsx apps/api/src/${cli}.ts`,
  `cd apps/api && npx tsx src/${cli}.ts`,
  `pnpm --filter @consent-layer/api exec tsx src/${cli}.ts`,
  `pnpm -C apps/api exec node dist/${cli}.js`,
  `node --import tsx apps/api/src/${cli}.ts`,
  `node apps/api/src/${cli}.ts`,
  `ts-node apps/api/src/${cli}.ts`,
  `bun run apps/api/src/${cli}.ts`,
  `deno run -A apps/api/src/${cli}.ts`,
  `pnpm consent:${cli.replace("consent-", "")}`,
  `npm run consent:${cli.replace("consent-", "")}`,
];
