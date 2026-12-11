import { DEVICE_HEADER } from "@consent-layer/core/phone";
import * as z from "zod/mini";
import { ActionSchema, type Params, ParamsSchema } from "./actions";
import { ApiError, api } from "./api";
import {
  type KeyStore,
  browserStore,
  deviceKey,
  deviceProof,
  signStepUp,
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

const Challenge = z.object({
  id: z.string(),
  options: RequestOptions,
  expires_at: z.string(),
});

/**
 * The step-up challenge for approving `id` (asked for with the phone's request proof); run()
 * answers it with the phone's passkey and device key and approves.
 */
export async function prepareApproval(
  id: string,
  store: KeyStore = browserStore,
): Promise<Prepared> {
  if (!(await deviceKey(store))) throw noKey();
  requireSupport();
  const body = { op: "approve", target: id };
  const challenge = await api("POST", "/step-up", Challenge, body, {
    headers: await proofHeaders("POST", "/step-up", body, store),
  });
  return {
    madeAt: Date.now(),
    run: async () => {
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
          op: "approve",
          target: id,
          content_hash: null,
          expires_at: challenge.expires_at,
        },
        store,
      );
      if (!device) throw noKey();
      await api("POST", `/actions/${id}/approve`, ActionSchema, {
        step_up: { id: challenge.id, response: credential.toJSON(), device },
      });
    },
  };
}

/** Approves `id` with this phone's passkey and device key. */
export async function approveWithPhone(
  id: string,
  store: KeyStore = browserStore,
): Promise<void> {
  await (await prepareApproval(id, store)).run();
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
