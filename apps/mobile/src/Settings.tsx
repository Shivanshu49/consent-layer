import { useEffect, useState } from "react";
import { Alert as Dialog, Switch, View } from "react-native";
import { command } from "@consent-layer/web/lib/command";
import { reminderIsOn, setReminder } from "./reminder";
import { Alert, Button, Text, useColors } from "./ui";

/** Asks before it deletes the keys of this phone. */
export function askToUnpair(unpair: () => void) {
  Dialog.alert(
    "Unpair this phone?",
    `This deletes its keys. Then run ${command("passkeys")} on your computer, and remove this phone there too.`,
    [
      { text: "Keep it", style: "cancel" },
      { text: "Unpair", style: "destructive", onPress: unpair },
    ],
  );
}

export function Settings({
  host,
  onUnpair,
}: {
  host: string;
  onUnpair: () => void;
}) {
  const colors = useColors();
  const [on, setOn] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    reminderIsOn().then(setOn, () => undefined);
  }, []);
  return (
    <>
      <Text size="title">This phone</Text>
      <Text>
        It is paired with <Text style={{ fontWeight: "700" }}>{host}</Text>.
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 16 }}>
        <Text style={{ flex: 1 }}>Remind me of the digest at 18:00</Text>
        <Switch
          accessibilityLabel="Remind me of the digest at 18:00"
          value={on}
          trackColor={{ true: colors.accent }}
          onValueChange={(next) => {
            setError("");
            setReminder(next).then(
              (done) => {
                setOn(next && done);
                if (!done)
                  setError(
                    "Notifications are off for this app. Turn them on in the settings of your phone.",
                  );
              },
              () => setError("The phone did not keep the reminder. Try again."),
            );
          }}
        />
      </View>
      <Alert>{error}</Alert>
      <Text tone="muted">
        This app does not tell you when an action waits. The web app on this
        phone and the chat bots can.
      </Text>
      <Button kind="danger" onPress={() => askToUnpair(onUnpair)}>
        Unpair this phone
      </Button>
    </>
  );
}
