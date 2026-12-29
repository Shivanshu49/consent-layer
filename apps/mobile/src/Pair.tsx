import { CameraView, useCameraPermissions } from "expo-camera";
import { useRef, useState } from "react";
import { TextInput, View } from "react-native";
import { command } from "@consent-layer/web/lib/command";
import { ApiError } from "@consent-layer/web/lib/api";
import { pairWith, readLink } from "@consent-layer/web/lib/mobile/pairing";
import { spelled } from "@consent-layer/web/lib/pairing";
import { errorDetail } from "@consent-layer/web/lib/passkey";
import {
  TEST_BUILD,
  authenticator,
  forget,
  hasBiometrics,
  keepOrigin,
  openOrigin,
  store,
} from "./phone";
import { reasonFor } from "./SignIn";
import { Alert, Button, MONO, Text, useColors } from "./ui";

const INSTALLED = "~/.config/consent-layer/bin/consent-layer enroll --phone";
const NOT_A_LINK =
  "This is not a pairing link. Scan the QR code in your terminal again.";
const USED =
  "This link was used or has expired. Do not type a code in your terminal. Press Ctrl-C there, then run the command again.";

/** Pairs this phone: the QR code of the terminal, a fingerprint, the code to type back. */
export function Pair({ onPaired }: { onPaired: () => void }) {
  const colors = useColors();
  const [permission, ask] = useCameraPermissions();
  const [scanning, setScanning] = useState(false);
  const [typed, setTyped] = useState("");
  const [host, setHost] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [detail, setDetail] = useState("");
  const [pending, setPending] = useState(false);
  const pairing = useRef<(() => Promise<string>) | null>(null);

  function open(text: string) {
    setScanning(false);
    setDetail("");
    const link = readLink(text, TEST_BUILD);
    if (!link) return setError(NOT_A_LINK);
    openOrigin(link.origin);
    pairing.current = pairWith(link.code, store);
    setError("");
    setHost(link.origin.replace(/^https?:\/\//, ""));
  }

  async function pair() {
    if (!pairing.current) return;
    setPending(true);
    setError("");
    setDetail("");
    authenticator.prompt = `Pair with ${host}`;
    try {
      const shown = await pairing.current();
      await keepOrigin();
      setCode(shown);
    } catch (err) {
      const used =
        err instanceof ApiError &&
        err.status === 401 &&
        err.code !== "FORWARDER_MISMATCH";
      if (used) {
        // Nothing of this link counts any more, also if the storage does not open now.
        await forget().catch(() => undefined);
        setHost("");
        setTyped("");
      }
      setError(used ? USED : reasonFor(err));
      setDetail(used ? "" : errorDetail(err));
    } finally {
      setPending(false);
    }
  }

  const failed = (
    <>
      <Alert>{error}</Alert>
      {detail !== "" && (
        <Text size="small" tone="muted">
          {detail}
        </Text>
      )}
    </>
  );

  if (code)
    return (
      <>
        <Text size="title">Type this code in your terminal</Text>
        <Text
          accessibilityLabel={spelled(code)}
          style={{
            fontSize: 40,
            lineHeight: 52,
            fontWeight: "700",
            letterSpacing: 2,
          }}
        >
          {code}
        </Text>
        <Text>
          You have 5 minutes. Type a code only if this phone shows it.
        </Text>
        <Button onPress={onPaired}>I typed the code</Button>
      </>
    );

  if (!hasBiometrics())
    return (
      <>
        <Text size="title">Add a fingerprint or a face first</Text>
        <Text>
          This app asks for it before each approval, and has no other way. Add
          one in the settings of your phone, then open this app again.
        </Text>
      </>
    );

  if (host)
    return (
      <>
        <Text size="title">Pair this phone?</Text>
        <Text>
          The code is from <Text style={{ fontWeight: "700" }}>{host}</Text>. Go
          on only if that is your computer.
        </Text>
        {failed}
        <Button pending={pending} onPress={() => void pair()}>
          Pair this phone
        </Button>
        <Button
          kind="quiet"
          disabled={pending}
          onPress={() => {
            pairing.current = null;
            setHost("");
            setError("");
            setDetail("");
          }}
        >
          Use another code
        </Button>
      </>
    );

  return (
    <>
      <Text size="title">Pair this phone</Text>
      <Text>
        On your computer, run{" "}
        <Text style={{ fontFamily: MONO }}>{INSTALLED}</Text> (in a checkout:{" "}
        <Text style={{ fontFamily: MONO }}>{command("enroll --phone")}</Text>).
        Then scan the QR code that it shows.
      </Text>
      {failed}
      {scanning && permission?.granted ? (
        <CameraView
          accessibilityLabel="Camera. Point it at the QR code in your terminal."
          barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={({ data }) => open(data)}
          style={{ height: 320, borderRadius: 10, overflow: "hidden" }}
        />
      ) : (
        <Button
          onPress={() => {
            setError("");
            void (permission?.granted ? Promise.resolve(permission) : ask())
              .then(({ granted }) =>
                granted
                  ? setScanning(true)
                  : setError(
                      "The camera is off for this app. Turn it on in the settings of your phone, or type the link.",
                    ),
              )
              .catch(() =>
                setError("The camera does not work. Type the link."),
              );
          }}
        >
          Scan the QR code
        </Button>
      )}
      <View style={{ gap: 4 }}>
        <Text size="small" tone="muted">
          No camera? Type the link that the command shows with --show-link.
        </Text>
        <TextInput
          accessibilityLabel="Pairing link"
          // Not `value`: on a slow phone, React puts an older text back over fast typing.
          onChangeText={setTyped}
          onSubmitEditing={() => open(typed)}
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect={false}
          inputMode="url"
          returnKeyType="go"
          style={{
            minHeight: 48,
            borderWidth: 1,
            borderColor: colors.lineStrong,
            borderRadius: 10,
            paddingHorizontal: 12,
            fontSize: 16,
            color: colors.ink,
          }}
        />
      </View>
      {typed !== "" && (
        <Button kind="secondary" onPress={() => open(typed)}>
          Open the link
        </Button>
      )}
    </>
  );
}
