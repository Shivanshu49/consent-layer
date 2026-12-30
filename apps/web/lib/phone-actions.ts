import { DEVICE_HEADER, heldParamsMessage } from "@consent-layer/core/phone";
import * as z from "zod/mini";
import {
  type Action,
  ActionSchema,
  ApprovalsSchema,
  type Params,
  ParamsSchema,
  ULID,
} from "./actions";
import { ApiError, api } from "./api";
import {
  type KeyStore,
  browserStore,
  deviceKey,
  deviceProof,
  pendingKey,
  promotePendingKey,
  signStepUp,
  sha256hex,
} from "./device";
import {
  type Prepared,
  RequestOptions,
  asPasskey,
  requireSupport,
} from "./passkey";

/** Thrown before any request when this browser holds no device key: the page offers Re-pair. */
const noKey = () =>
  new ApiError(403, "This browser has no paired phone key.", "DEVICE_KEY");

/** The `x-consent-device` header for one request, or none without a key. */
async function proofHeaders(
  method: "GET" | "POST",
  path: string,
  body: unknown,
  store: KeyStore,
): Promise<Record<string, string>> {
  const proof = await deviceProof(method, path, body, Date.now(), store);
  return proof ? { [DEVICE_HEADER]: proof } : {};
}

/** A pending key the API keeps refusing is dropped after this: the pairing can no longer finish. */
export const PENDING_FOR_MS = 15 * 60_000;
const WAITING = "/push/waiting";

/** Only an existing worker can have a notification. Never wait for registration or request permission. */
export async function checkWaitingNotifications(): Promise<void> {
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    registration?.active?.postMessage("check-waiting");
  } catch {
    // Browser settings can block the worker. The decision still succeeded.
  }
}

/**
 * A new pairing's key replaces the one in use only once the API takes a request proof signed
 * with it (`GET /push/waiting`, read-only): the session's passkey is then the new one, activated
 * with this key. Refused (`DEVICE_KEY`: the pairing failed, or this session is another passkey's),
 * the old key stays, and the pending one is dropped once it is older than PENDING_FOR_MS; any
 * other answer keeps both for the next try. True once the new key is in use.
 */
export async function confirmPendingKey(
  store: KeyStore = browserStore,
  now = Date.now(),
): Promise<boolean> {
  const pending = await pendingKey(store);
  if (!pending) return false;
  try {
    const proof = await deviceProof("GET", WAITING, null, now, store, pending);
    await api("GET", WAITING, z.unknown(), undefined, {
      headers: proof ? { [DEVICE_HEADER]: proof } : {},
    });
  } catch (err) {
    if (
      err instanceof ApiError &&
      err.code === "DEVICE_KEY" &&
      now - pending.madeAt > PENDING_FOR_MS
    )
      await store.putPending(null).catch(() => {});
    return false;
  }
  return promotePendingKey(store);
}

const Challenge = z.object({
  id: z.string(),
  options: RequestOptions,
  expires_at: z.string(),
});

/**
 * The sha256 of the held params this page shows (core's held-params message over them, as
 * `GET /actions/:id/params` sent them): an approval names it, and the API refuses one that names
 * anything but the held params. Throws for params canonical JSON cannot hold.
 */
export async function paramsHash(params: unknown): Promise<string> {
  return sha256hex(heldParamsMessage(params));
}

/** The API's answer to an approval: with it, a kind of call that you always approve. */
const Approved = z.object({
  ...ActionSchema.shape,
  trust_offer: z.optional(z.string().check(z.regex(ULID))),
});
export type PhoneChange =
  | { op: "kill_switch_off"; target: "kill-switch" }
  | {
      op:
        | "approve"
        | "confirm_revision"
        | "reject_revision"
        | "confirm_gateway"
        | "revoke_gateway"
        | "confirm_tools"
        | "confirm_trust";
      target: string;
      content_hash: string;
      /** A change of the rules: the confirmed revision that the page compared it with. */
      against?: string | null;
    };

/** The newest tap that asks for the passkey, on any part of the page. */
let newest = 0;

/** One operation and target for the request proof, device signature and final POST. */
export async function prepareChange(
  body: PhoneChange,
  store: KeyStore = browserStore,
  /** Called with the id of a kind of call that you always approve, if there is one to offer. */
  offer?: (id: string) => void,
): Promise<Prepared> {
  let mine = (newest += 1);
  if (!(await deviceKey(store))) throw noKey();
  requireSupport();
  const { op, target } = body;
  const hash = body.op === "kill_switch_off" ? null : body.content_hash;
  const against = body.op === "kill_switch_off" ? undefined : body.against;
  const asked = {
    op,
    target,
    ...(hash === null ? {} : { content_hash: hash }),
  };
  const challenge = await api("POST", "/step-up", Challenge, asked, {
    headers: await proofHeaders("POST", "/step-up", asked, store),
  });
  return {
    madeAt: Date.now(),
    run: async () => {
      // The prompt does not say what it is for, so one finger must answer the last tap only.
      if (mine && mine !== newest)
        throw new DOMException("You pressed another button.", "AbortError");
      // Once it asked, running it again is a new tap.
      mine = 0;
      newest += 1;
      const credential = asPasskey(
        await navigator.credentials.get({
          publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(
            challenge.options,
          ),
        }),
      );
      const device = await signStepUp(
        {
          challenge: challenge.options.challenge,
          op,
          target,
          content_hash: hash,
          expires_at: challenge.expires_at,
        },
        store,
      );
      if (!device) throw noKey();
      const step_up = {
        id: challenge.id,
        response: credential.toJSON(),
        device,
      };
      if (op === "approve") {
        const reply = await api(
          "POST",
          `/actions/${target}/approve`,
          Approved,
          {
            step_up,
          },
        );
        if (reply.trust_offer) offer?.(reply.trust_offer);
        void checkWaitingNotifications();
        return reply.approvals;
      } else if (op === "kill_switch_off") {
        await api(
          "POST",
          "/kill-switch",
          z.object({ kill_switch: z.literal(false) }),
          { on: false, step_up },
        );
      } else if (op === "confirm_revision" || op === "reject_revision") {
        const confirm = op === "confirm_revision";
        const same = { id: z.literal(target), content_hash: z.literal(hash) };
        const reply = await api(
          "POST",
          `/policies/revisions/${target}/${confirm ? "confirm" : "reject"}`,
          z.union([
            z.object({
              ...same,
              status: z.literal(confirm ? "confirmed" : "superseded"),
            }),
            z.object({
              ...same,
              status: z.literal("pending"),
              approvals: ApprovalsSchema,
            }),
          ]),
          { content_hash: hash, against, step_up },
        );
        if ("approvals" in reply) return reply.approvals;
      } else if (op === "confirm_trust") {
        await api(
          "POST",
          `/trust/${target}/confirm`,
          z.object({ id: z.literal(target), confirmed_at: z.string() }),
          { content_hash: hash, step_up },
        );
      } else if (op === "confirm_tools") {
        await api(
          "POST",
          `/tools/reviews/${target}/confirm`,
          z.object({ id: z.literal(target), confirmed: z.literal(true) }),
          { content_hash: hash, step_up },
        );
      } else {
        const confirm = op === "confirm_gateway";
        await api(
          "POST",
          `/gateways/${target}/${confirm ? "confirm" : "revoke"}`,
          z.object({ id: z.literal(target), confirmed: z.literal(confirm) }),
          { content_hash: hash, step_up },
        );
        if (!confirm) void checkWaitingNotifications();
      }
    },
  };
}

export function prepareApproval(
  id: string,
  shown: string,
  store: KeyStore = browserStore,
  offer?: (id: string) => void,
) {
  return prepareChange(
    { op: "approve", target: id, content_hash: shown },
    store,
    offer,
  );
}

/** Approves `id`, whose params the page showed (`shown`), with this phone's passkey and device key. */
export async function approveWithPhone(
  id: string,
  shown: string,
  store: KeyStore = browserStore,
): Promise<void> {
  await (await prepareApproval(id, shown, store)).run();
}

/**
 * Denies `id`. A deny never needs the device key: with one (and `proof` not turned off, as after
 * the API refused the key), it carries a request proof so the audit names the phone.
 */
export async function denyWithPhone(
  id: string,
  {
    proof = true,
    store = browserStore,
  }: { proof?: boolean; store?: KeyStore } = {},
): Promise<void> {
  const path = `/actions/${id}/deny`;
  await api(
    "POST",
    path,
    ActionSchema,
    {},
    {
      headers: proof ? await proofHeaders("POST", path, {}, store) : {},
    },
  );
  void checkWaitingNotifications();
}

/** The API's VAPID public key, as the bytes `pushManager.subscribe` takes. */
/**
 * Asks for the revert of `id`. With a device key it carries the proof that it was you: without one,
 * the displays say that only a signed-in browser asked. A key that the API refuses stops nothing.
 */
export async function askRevert(
  id: string,
  store: KeyStore = browserStore,
): Promise<Action> {
  const path = `/actions/${id}/revert`;
  const send = (headers: Record<string, string> = {}) =>
    api("POST", path, ActionSchema, {}, { headers });
  try {
    return await send(await proofHeaders("POST", path, {}, store));
  } catch (err) {
    if (err instanceof ApiError && err.code === "DEVICE_KEY") return send();
    throw err;
  }
}

export async function pushServerKey(): Promise<Uint8Array<ArrayBuffer>> {
  const { key } = await api("GET", "/push/key", z.object({ key: z.string() }));
  const binary = atob(key.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** Gives the API this phone's push endpoint, and nothing else, with its request proof. */
export const subscribeToPush = (endpoint: string, store?: KeyStore) =>
  sendEndpoint("/push/subscriptions", endpoint, store);
export const unsubscribeFromPush = (endpoint: string, store?: KeyStore) =>
  sendEndpoint("/push/subscriptions/remove", endpoint, store);

async function sendEndpoint(
  path: string,
  endpoint: string,
  store: KeyStore = browserStore,
): Promise<void> {
  if (!(await deviceKey(store))) throw noKey();
  const body = { endpoint };
  await api("POST", path, z.object({ ok: z.literal(true) }), body, {
    headers: await proofHeaders("POST", path, body, store),
  });
}

/**
 * Whether the API still has this browser's push subscription. Sends the endpoint's sha256, never
 * the endpoint (a URL ends up in logs and history), with this phone's request proof.
 */
export async function pushSubscribed(
  endpoint: string,
  store: KeyStore = browserStore,
): Promise<boolean> {
  if (!(await deviceKey(store))) throw noKey();
  const hash = await sha256hex(endpoint);
  const path = `/push/subscriptions/mine?endpoint_sha256=${hash}`;
  const { subscribed } = await api(
    "GET",
    path,
    z.object({ subscribed: z.boolean() }),
    undefined,
    { headers: await proofHeaders("GET", path, null, store) },
  );
  return subscribed;
}

/** Every held param of `id`, decrypted: only with this phone's request proof. */
export async function readParams(
  id: string,
  store: KeyStore = browserStore,
): Promise<Params> {
  if (!(await deviceKey(store))) throw noKey();
  const path = `/actions/${id}/params`;
  return api("GET", path, ParamsSchema, undefined, {
    headers: await proofHeaders("GET", path, null, store),
  });
}
