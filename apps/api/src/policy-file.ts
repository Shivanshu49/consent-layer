import {
  HookConfigSchema,
  POLICY_SAVE_FILE,
  type Policy,
  PolicySetSchema,
  secretsInConfig,
  consentCommand,
} from "@consent-layer/core";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { z } from "zod";

function snapshot(path: string) {
  const info = lstatSync(path);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw new Error(
      "Use a regular configuration file that you own. Do not use a link.",
    );
  return { ino: info.ino, dev: info.dev, text: readFileSync(path, "utf8") };
}

/** Check the destination before requesting a draft. Keep the JSON without adding schema defaults. */
export function readPolicyFile(file: string) {
  if (basename(file) !== "consent.config.json")
    throw new Error(
      "Specify the path to your existing consent.config.json file.",
    );
  const path = join(realpathSync(dirname(file)), basename(file));
  const original = snapshot(path);
  let input: unknown;
  try {
    input = JSON.parse(original.text);
  } catch {
    throw new Error("Invalid JSON. Fix consent.config.json and try again.");
  }
  const config = HookConfigSchema.safeParse(input);
  if (!config.success || secretsInConfig(config.data).length)
    throw new Error(
      `Invalid configuration or exposed credentials. Run ${consentCommand("doctor")}.`,
    );
  return { path, original, raw: input as z.input<typeof HookConfigSchema> };
}

export function preparePolicySave(
  { path, original, raw }: ReturnType<typeof readPolicyFile>,
  policy: Policy,
) {
  const { policies = [], limits = [] } = raw;
  if (policies.some((p) => p.id === policy.id))
    throw new Error(
      "This policy ID is already in use. Review the existing rule.",
    );
  const next = { ...raw, policies: [...policies, policy] };
  if (!PolicySetSchema.safeParse({ policies: next.policies, limits }).success)
    throw new Error(
      "The rules exceed the revision limits. Reduce the number of rules.",
    );

  return {
    path,
    save() {
      // The exclusive temporary file also serialises concurrent saves from this CLI.
      const tmp = join(dirname(path), POLICY_SAVE_FILE);
      let fd: number;
      try {
        fd = openSync(tmp, "wx", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST")
          throw new Error(
            `Wait for other saves to finish. If ${POLICY_SAVE_FILE} remains, move it to a private directory and retry.`,
            { cause: error },
          );
        throw error;
      }
      try {
        try {
          writeFileSync(fd, JSON.stringify(next, null, 2) + "\n");
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        const current = snapshot(path);
        if (
          current.ino !== original.ino ||
          current.dev !== original.dev ||
          current.text !== original.text
        )
          throw new Error("The configuration changed. Start again.");
        renameSync(tmp, path);
      } catch (error) {
        unlinkSync(tmp);
        throw error;
      }
    },
  };
}
