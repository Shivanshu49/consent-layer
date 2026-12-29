import { Platform } from "react-native";
import type { Action } from "@consent-layer/web/lib/actions";

/** The phone's secure storage (expo-secure-store), its finger, and a computer that answers. */
export const phone = {
  finger: true,
  hasBiometrics: true,
  asked: [] as string[],
  /** The storage refuses to keep this item. */
  full: "",
  items: new Map<string, { value: string; locked: boolean }>(),
  /** When the phone opens an item: `keychainAccessible` of the last write. */
  opens: new Map<string, number | undefined>(),
};
interface Options {
  requireAuthentication?: boolean;
  keychainAccessible?: number;
  authenticationPrompt?: string;
}
const ask = ({ requireAuthentication, authenticationPrompt }: Options) => {
  if (!requireAuthentication) return;
  phone.asked.push(authenticationPrompt ?? "");
  if (!phone.finger) throw new Error("User canceled the authentication");
};
const read = (key: string, options: Options) => {
  const item = phone.items.get(key);
  if (!item) return null;
  // As on a phone: what was stored locked opens only with a finger, whatever the reader says.
  ask({ ...options, requireAuthentication: item.locked });
  return item.value;
};
const write = (key: string, value: string, options: Options) => {
  // An iPhone asks only before it changes something that is there.
  if (Platform.OS !== "ios" || phone.items.has(key)) ask(options);
  if (key === phone.full) throw new Error("The storage is full");
  phone.opens.set(key, options.keychainAccessible);
  phone.items.set(key, {
    value,
    locked: options.requireAuthentication === true,
  });
};
export const secureStore = {
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  WHEN_PASSCODE_SET_THIS_DEVICE_ONLY: 2,
  canUseBiometricAuthentication: () => phone.hasBiometrics,
  getItem: read,
  setItem: write,
  // eslint-disable-next-line @typescript-eslint/require-await
  getItemAsync: async (key: string, options: Options) => read(key, options),
  // eslint-disable-next-line @typescript-eslint/require-await
  setItemAsync: async (key: string, value: string, options: Options) =>
    write(key, value, options),
  // eslint-disable-next-line @typescript-eslint/require-await
  deleteItemAsync: async (key: string) => void phone.items.delete(key),
};

export const ORIGIN = "https://pc.tail1234.ts.net";
export const ID = "01KDJ0000000000000000000AB";
export const action = (over: Partial<Action> = {}): Action => ({
  id: ID,
  agent: "Claude Desktop",
  server: "mail",
  tool: "send_email",
  action: "mail.send",
  risk: 2,
  provenance: "agent",
  provenance_detail: null,
  decision: "ASK",
  rule_id: "risk_tier",
  reason: "Risk 2 needs your approval.",
  status: "pending_approval",
  status_reason: null,
  summary: null,
  params_preview: { to: "bob@example.com" },
  created_at: new Date().toISOString(),
  execute_at: null,
  expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  ...over,
});

/** What the computer answers: `[status, body]`, or a body with status 200. */
export const computer = {
  answers: new Map<string, unknown>(),
  /** Every request that changes something. */
  posts: [] as {
    path: string;
    body: Record<string, unknown>;
    /** Signed with the device key. */
    proof: boolean;
  }[],
  asked: [] as string[],
};
/** The answer of a computer whose answer gets lost. */
export const LOST = Symbol("lost");
export const fakeFetch = (url: string, init: RequestInit = {}) => {
  const path = url.replace(`${ORIGIN}/api`, "");
  const method = init.method ?? "GET";
  computer.asked.push(`${method} ${path}`);
  const body =
    typeof init.body === "string"
      ? (JSON.parse(init.body) as Record<string, unknown>)
      : {};
  const proof = "x-consent-device" in (init.headers ?? {});
  if (method === "POST") computer.posts.push({ path, body, proof });
  const key = `${method} ${path.replace(/\?.*/, "")}`;
  let answer = computer.answers.get(key);
  if (typeof answer === "function") answer = (answer as () => unknown)();
  // As a phone without a network: the request can have arrived.
  if (answer === LOST) return Promise.reject(new TypeError("Network failed"));
  const [status, reply] = (
    Array.isArray(answer) && typeof answer[0] === "number"
      ? answer
      : answer === undefined
        ? [404, { message: `No answer for ${key}` }]
        : [200, answer]
  ) as [number, unknown];
  return Promise.resolve({
    ok: status < 400,
    status,
    text: () => Promise.resolve(JSON.stringify(reply)),
  });
};

/** The answers of a computer where one action waits. */
export function reset(waiting: Action[] = [action()]): void {
  phone.finger = phone.hasBiometrics = true;
  phone.asked = [];
  phone.full = "";
  phone.items.clear();
  phone.opens.clear();
  computer.posts = [];
  computer.asked = [];
  const challenge = {
    challenge: "Y2hhbGxlbmdl",
    rpId: "pc.tail1234.ts.net",
  };
  computer.answers = new Map<string, unknown>([
    ["GET /auth/get-session", { user: { id: "owner" } }],
    ["GET /auth/passkey/generate-authenticate-options", challenge],
    ["POST /auth/passkey/verify-authentication", { session: {} }],
    ["GET /push/waiting", {}],
    ["GET /kill-switch", { kill_switch: false, phone_required: true }],
    ["POST /kill-switch", { kill_switch: true, cancelled: 1, failed: 0 }],
    ["GET /audit/head", { head: null, seen: null }],
    ["GET /actions", waiting],
    [`GET /actions/${ID}`, waiting[0]],
    [
      `GET /actions/${ID}/params`,
      { held: true, params: { to: "bob@example.com", subject: "Numbers" } },
    ],
    [
      "POST /step-up",
      {
        id: "s1",
        options: challenge,
        expires_at: new Date(Date.now() + 120_000).toISOString(),
      },
    ],
    [`POST /actions/${ID}/approve`, action({ status: "executing" })],
    [`POST /actions/${ID}/deny`, action({ status: "denied" })],
    [
      "GET /auth/passkey/generate-register-options",
      {
        challenge: "Y2hhbGxlbmdl",
        rp: { id: "pc.tail1234.ts.net", name: "Consent Layer" },
        user: { id: "b3duZXI" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      },
    ],
    ["POST /auth/passkey/verify-registration", { id: "p1" }],
    [
      "POST /enrollments/redeem",
      {
        handle: "h1",
        expires_at: new Date(Date.now() + 300_000).toISOString(),
        pairing_token: "t".repeat(43),
      },
    ],
  ]);
}
