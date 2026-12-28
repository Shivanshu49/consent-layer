/** What the name of a tool says about its risk. No Node modules: the phone uses it too. */
import type { Risk } from "./manifest.js";

/**
 * Splits a name into lowercase words on snake_case, kebab-case, dots, slashes and camelCase
 * boundaries, keeping acronyms together (`HTMLParser` -> html, parser). Spec section 5.
 */
export function tokenize(name: string): string[] {
  return name
    .replace(/([A-Z])(?=[A-Z][a-z])/g, "$1 ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

// Spec section 5. A trailing * matches any token starting with the stem; others match whole tokens.
const RISK_3_WORDS = [
  "delete*", "remove*", "destroy*", "drop", "purge*", "wipe*", "erase*", "truncate*",
  "pay", "payment*", "payout*", "charge*", "refund*", "transfer*",
  "share*", "invite*", "grant*", "revoke*", "permission*", "merge*",
]; // prettier-ignore
const READ_VERBS = new Set([
  "get", "list", "read", "search", "find", "query", "describe", "view", "lookup", "count",
]); // prettier-ignore
// Whole tokens. Any of these after a read verb ("search_and_replace", "list_then_send") makes the
// name a write. Some are also nouns ("get_commit"); that costs a prompt, never a missed one.
const WRITE_VERBS = new Set([
  "send", "post", "reply", "forward", "publish", "submit", "upload", "push", "commit", "deploy",
  "create", "add", "insert", "append", "write", "save", "set", "put", "patch", "update", "upsert",
  "edit", "modify", "change", "replace", "rename", "move", "copy", "fork", "archive", "restore",
  "import", "sync", "apply", "run", "rerun", "execute", "exec", "trigger", "dispatch", "install",
  "start", "stop", "restart", "cancel", "reset", "enable", "disable", "approve", "reject",
  "accept", "decline", "assign", "close", "lock", "unlock", "mark", "schedule", "book", "order",
  "buy", "sign", "follow", "subscribe", "unsubscribe", "star", "unstar", "mute", "block", "ban",
]); // prettier-ignore

const matchesWord = (token: string, word: string) =>
  word.endsWith("*") ? token.startsWith(word.slice(0, -1)) : token === word;

// A tool that runs commands or code can do anything the user can, so it is risk 3 unless a
// user-local manifest says otherwise.
const EXEC_WORDS = [
  "exec*", "shell*", "bash", "zsh", "sh", "fish", "powershell", "pwsh", "cmd", "terminal*",
  "eval*", "subprocess*", "spawn*",
]; // prettier-ignore
const RUN_VERBS = new Set(["run", "invoke", "launch"]);
const RUN_OBJECTS = ["command*", "cmd*", "script*", "code", "program*"];

/** True if a name (tool, server or action) says it runs commands or code. */
export function runsCommands(name: string): boolean {
  const tokens = tokenize(name);
  if (tokens.some((t) => EXEC_WORDS.some((word) => matchesWord(t, word))))
    return true;
  return (
    tokens.some((t) => RUN_VERBS.has(t)) &&
    tokens.some((t) => RUN_OBJECTS.some((word) => matchesWord(t, word)))
  );
}

/**
 * Risk from a tool name alone (spec section 5): errs towards asking. Command or code execution
 * (`exec`, `run_command`, `shell`, `bash`, `terminal`, `eval`, ...) is 3. Read-only (0) only if
 * the first word is a read verb and no other word is a write or dangerous verb.
 */
export function inferRisk(toolName: string): Risk {
  if (runsCommands(toolName)) return 3;
  const tokens = tokenize(toolName);
  if (
    tokens.some((token) =>
      RISK_3_WORDS.some((word) => matchesWord(token, word)),
    )
  )
    return 3;
  const [first, ...rest] = tokens;
  const readOnly =
    first !== undefined &&
    READ_VERBS.has(first) &&
    !rest.some((token) => WRITE_VERBS.has(token));
  return readOnly ? 0 : 2;
}

/** Also counts the server: in one named "terminal" or "shell", each tool runs commands. */
export const riskByName = (server: string, tool: string): Risk =>
  runsCommands(server) ? 3 : inferRisk(tool);
