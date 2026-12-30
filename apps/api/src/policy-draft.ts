import {
  type Condition,
  ManifestSchema,
  type Policy,
  PolicyFields,
  maskCredentialText,
} from "@consent-layer/core";
import { z } from "zod";

// A sentence may put a password URL or a 32-byte base64 key inside quotes or punctuation.
const embeddedCredential = /:\/\/[^/@\s:]*:[^/@\s]+@|[A-Za-z0-9+/]{43}=/;
const visible = (text: string) =>
  text.length <= 1000 &&
  text.trim().length > 0 &&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text) &&
  !embeddedCredential.test(text) &&
  maskCredentialText(text) === text;

export const CompileRequest = z.strictObject({
  sentence: z.string().max(1000).refine(visible).trim(),
});

function canMatchAction(action: string): boolean {
  const name = ManifestSchema.shape.action;
  if (!action.includes("*")) return name.safeParse(action).success;
  // Try the shortest ways one wildcard can complete a name or supply a dot. A second * stays invalid.
  return ["a", ".", "a.", ".a", "a.a"].some(
    (part) => name.safeParse(action.replace("*", part)).success,
  );
}

// A missing "when" must not silently turn a truncated condition into a global rule.
// The model cannot supply a misleading explanation for a different rule.
export const DraftPolicy = PolicyFields.omit({ reason: true, people: true })
  .extend({
    // ponytail: the model drafts no `ask` policies. Add them with a readBack() of their own.
    effect: z.enum(["deny", "delay"]),
    when: PolicyFields.shape.when.removeDefault(),
  })
  .refine(
    ({ id, action, when }) =>
      visible(id) &&
      visible(action) &&
      canMatchAction(action) &&
      when.every(
        ({ param, value }) =>
          visible(param) &&
          param === param.trim() &&
          (typeof value === "number"
            ? Math.abs(value) <= Number.MAX_SAFE_INTEGER
            : visible(value) && value === value.normalize("NFKC").trim()),
      ),
  );

const operators: Record<Condition["op"], string> = {
  equals: "equals",
  not_equals: "does not equal",
  contains: "contains",
  not_contains: "does not contain",
  starts_with: "starts with",
  not_starts_with: "does not start with",
  ends_with: "ends with",
  not_ends_with: "does not end with",
  gt: "is greater than",
  gte: "is at least",
  lt: "is less than",
  lte: "is at most",
};

/** Valid JSON, including for look-alike characters and literal escape sequences. */
export const reviewJson = (value: unknown, indent?: number) =>
  JSON.stringify(value, null, indent).replace(
    /[^\x20-\x7e\n]/g,
    (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
  );

export function readBack({ effect, action, when }: Policy): string {
  const deny = effect === "deny";
  const verb = deny ? "Block" : "Delay";
  const target = action.includes("*")
    ? `actions that match ${reviewJson(action)}`
    : reviewJson(action);
  const quantifier = deny ? "any" : "every";
  const conditions = when.map(
    ({ param, op, value }) =>
      `${quantifier} value of ${reviewJson(param)} ${operators[op]} ${reviewJson(value)}`,
  );
  const condition = conditions.length
    ? ` if ${conditions.join(" and ")}`
    : " without conditions";
  const comparison = when.some(({ value }) => typeof value === "string")
    ? " Text comparisons ignore case."
    : "";
  const rule = `${verb} ${target}${condition}.${comparison}`;
  return deny
    ? rule
    : `${rule} Eligible calls run after the undo window unless you cancel them.`;
}

export const CompileResponse = z
  .strictObject({
    policy: DraftPolicy,
    read_back: z.string(),
  })
  .refine(({ policy, read_back }) => read_back === readBack(policy));
