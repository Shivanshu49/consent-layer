import { useRef, useState } from "react";
import { View } from "react-native";
import {
  ApiError,
  KillSwitchResultSchema,
  KillSwitchStatusSchema,
  api,
  reasonOf,
} from "@consent-layer/web/lib/api";
import { prepareChange } from "@consent-layer/web/lib/phone-actions";
import { authenticator, store } from "./phone";
import { reasonFor } from "./SignIn";
import { Alert, Button, Text, announce, useColors, useEvery } from "./ui";

export const signedOut = (err: unknown) =>
  err instanceof ApiError &&
  err.status === 401 &&
  err.code !== "FORWARDER_MISMATCH";

/** On takes one tap. Off takes a fingerprint or a face. */
export function KillSwitch({
  onChange,
  onSignedOut,
}: {
  /** The switch changed, so the lists did too. */
  onChange: () => void;
  onSignedOut: () => void;
}) {
  const colors = useColors();
  const [on, setOn] = useState<boolean | null>(null);
  const [unknown, setUnknown] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  // A check that was sent before the last tap ended can have the state from before it.
  const taps = useRef(0);
  const busy = useRef(false);

  useEvery(5_000, async () => {
    const sent = taps.current;
    try {
      const now = await api("GET", "/kill-switch", KillSwitchStatusSchema);
      if (busy.current || taps.current !== sent) return;
      setUnknown("");
      if (on !== null && on !== now.kill_switch) {
        announce(`The kill switch is now ${now.kill_switch ? "on" : "off"}.`);
        onChange();
      }
      setOn(now.kill_switch);
    } catch (err) {
      if (signedOut(err)) onSignedOut();
      else if (!busy.current && taps.current === sent) {
        setOn(null);
        setUnknown(reasonOf(err));
      }
    }
  });

  async function turn(next: boolean) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError("");
    try {
      if (next) {
        const now = await api("POST", "/kill-switch", KillSwitchResultSchema, {
          on: true,
        });
        setOn(now.kill_switch);
        const stopped = now.cancelled + now.failed;
        announce(
          `The kill switch is on. ${stopped} ${stopped === 1 ? "action" : "actions"} stopped.`,
        );
      } else {
        const change = await prepareChange(
          { op: "kill_switch_off", target: "kill-switch" },
          store,
        );
        // Just before the question: an approval asks with the same authenticator.
        authenticator.prompt = "Turn the kill switch off";
        await change.run();
        setOn(false);
        announce("The kill switch is off.");
      }
      setUnknown("");
      onChange();
    } catch (err) {
      if (signedOut(err)) onSignedOut();
      else
        setError(
          next
            ? `The kill switch is not on. ${reasonOf(err)}`
            : `The kill switch is still on. ${reasonFor(err)}`,
        );
    } finally {
      taps.current += 1;
      busy.current = false;
      setPending(false);
    }
  }

  return (
    <View
      accessibilityLabel="Kill switch"
      style={{
        gap: 8,
        paddingBottom: 12,
        borderBottomWidth: 1,
        borderColor: colors.line,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Text
          accessibilityLiveRegion="polite"
          tone={on ? "danger" : "ink"}
          style={{ flex: 1, fontWeight: "600" }}
        >
          {on
            ? "Everything is stopped"
            : on === false
              ? "Agents can ask"
              : unknown
                ? "Kill switch: not known"
                : "Checking the kill switch"}
        </Text>
        {on ? (
          <Button
            kind="secondary"
            pending={pending}
            onPress={() => void turn(false)}
          >
            Turn off
          </Button>
        ) : (
          <Button
            kind="danger"
            pending={pending}
            onPress={() => void turn(true)}
          >
            Stop everything
          </Button>
        )}
      </View>
      {unknown !== "" && (
        <Text size="small" tone="muted">
          {unknown}
        </Text>
      )}
      <Alert>{error}</Alert>
    </View>
  );
}
