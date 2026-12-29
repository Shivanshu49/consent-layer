import { getRandomValues } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { createAuthenticator } from "@consent-layer/web/lib/mobile/authenticator";
import {
  createKeyStore,
  installBrowser,
} from "@consent-layer/web/lib/mobile/browser";

/** What this phone keeps: only this app can read it, only on this phone, only unlocked. */
const OPEN: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};
/** The passkey: the phone asks for a fingerprint or a face each time. A PIN is not enough. */
const passkey = (
  authenticationPrompt: string,
): SecureStore.SecureStoreOptions => ({
  keychainService: "consent-layer-passkey",
  keychainAccessible: SecureStore.WHEN_PASSCODE_SET_THIS_DEVICE_ONLY,
  requireAuthentication: true,
  authenticationPrompt,
});
const PASSKEY = "passkey";
const ORIGIN = "origin";
const KEPT = [ORIGIN, "device-key", "device-pending", "last-at", "audit-head"];

let origin = "";

export const store = createKeyStore({
  get: (key) => SecureStore.getItemAsync(key, OPEN),
  set: (key, value) => SecureStore.setItemAsync(key, value, OPEN),
  remove: (key) => SecureStore.deleteItemAsync(key, OPEN),
});

export const authenticator = createAuthenticator(
  {
    read: (prompt) => SecureStore.getItemAsync(PASSKEY, passkey(prompt)),
    write: async (value, prompt) => {
      await SecureStore.setItemAsync(PASSKEY, value, passkey(prompt));
      // An iPhone does not ask when it stores something new: read it once, so that it asks.
      if (Platform.OS === "ios")
        await SecureStore.getItemAsync(PASSKEY, passkey(prompt));
    },
  },
  () => origin,
);

if (typeof globalThis.crypto === "undefined")
  Object.defineProperty(globalThis, "crypto", {
    value: {},
    configurable: true,
  });
if (typeof globalThis.crypto.getRandomValues !== "function")
  Object.defineProperty(globalThis.crypto, "getRandomValues", {
    value: getRandomValues,
  });
installBrowser({ origin: () => origin, authenticator });
// The texts name the installed command: ~/.config/consent-layer/bin/consent-layer.
process.env.CONSENT_CONTAINER = "1";

/** `auditHeadKept` keeps what it saw last here. */
export const kept = {
  getItem: () => SecureStore.getItem("audit-head", OPEN),
  setItem: (_: string, value: string) =>
    SecureStore.setItem("audit-head", value, OPEN),
  removeItem: () => SecureStore.setItem("audit-head", "", OPEN),
};

/** The address that this phone is paired with, or null. */
export async function pairedWith(): Promise<string | null> {
  origin = (await SecureStore.getItemAsync(ORIGIN, OPEN)) ?? "";
  return origin || null;
}
/** The address of the pairing that has just begun: nothing is kept yet. */
export const openOrigin = (next: string) => {
  origin = next;
};
export const keepOrigin = () => SecureStore.setItemAsync(ORIGIN, origin, OPEN);

/** Deletes everything that this phone keeps. */
export async function forget(): Promise<void> {
  await SecureStore.deleteItemAsync(PASSKEY, passkey("Consent Layer"));
  for (const key of KEPT) await SecureStore.deleteItemAsync(key, OPEN);
  origin = "";
}

export const hasBiometrics = () => SecureStore.canUseBiometricAuthentication();

/** `localhost` is only for the test on an emulator. */
export const TEST_BUILD = __DEV__ || process.env.EXPO_PUBLIC_TEST_BUILD === "1";
