import { useState } from "react";
import { PasskeyGone } from "@consent-layer/web/lib/mobile/authenticator";
import {
  errorDetail,
  passkeyError,
  signInWithPasskey,
} from "@consent-layer/web/lib/passkey";
import { confirmPendingKey } from "@consent-layer/web/lib/phone-actions";
import { ApiError } from "@consent-layer/web/lib/api";
import { command } from "@consent-layer/web/lib/command";
import { authenticator, store } from "./phone";
import { Alert, Button, Text } from "./ui";

/** What a refused or failed passkey means here, and what to do next. */
export function reasonFor(err: unknown): string {
  if (err instanceof PasskeyGone) return err.message;
  if (err instanceof ApiError && err.code === "PASSKEY_NOT_FOUND")
    return `Your computer does not know this phone. If you just paired it, type the code in your terminal first. If not, unpair this phone, then run ${command("enroll --phone")}.`;
  // The other texts of the web app talk about the browser.
  if (err instanceof DOMException && err.name === "SecurityError")
    return "The passkey of this phone is for another address. Unpair this phone, then pair it again.";
  if (err instanceof ApiError || err instanceof DOMException)
    return passkeyError(err);
  return "The passkey did not work. Try again. If it fails again, unpair this phone, then pair it again.";
}

export function SignIn({
  onSignedIn,
  onUnpair,
}: {
  onSignedIn: () => void;
  onUnpair: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState("");

  async function signIn() {
    setPending(true);
    setError("");
    setDetail("");
    authenticator.prompt = "Open Consent Layer";
    try {
      await signInWithPasskey();
      await confirmPendingKey(store);
      onSignedIn();
    } catch (err) {
      setError(reasonFor(err));
      setDetail(errorDetail(err));
      setPending(false);
    }
  }

  return (
    <>
      <Text size="title">Sign in</Text>
      <Text>You sign in with your fingerprint or face, once a week.</Text>
      <Alert>{error}</Alert>
      {detail !== "" && (
        <Text size="small" tone="muted">
          {detail}
        </Text>
      )}
      <Button pending={pending} onPress={() => void signIn()}>
        Sign in
      </Button>
      <Button kind="quiet" disabled={pending} onPress={onUnpair}>
        Unpair this phone
      </Button>
    </>
  );
}
