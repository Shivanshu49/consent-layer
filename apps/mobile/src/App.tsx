import { type ReactNode, useCallback, useEffect, useState } from "react";
import {
  AppState,
  BackHandler,
  Pressable,
  ScrollView,
  StatusBar,
  View,
  useColorScheme,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { SessionSchema, api, reasonOf } from "@consent-layer/web/lib/api";
import {
  acceptAuditLog,
  auditHeadKept,
} from "@consent-layer/web/lib/audit-head";
import { signOut } from "@consent-layer/web/lib/passkey";
import { confirmPendingKey } from "@consent-layer/web/lib/phone-actions";
import { Approval } from "./Approval";
import { Inbox } from "./Inbox";
import { KillSwitch } from "./KillSwitch";
import { Pair } from "./Pair";
import { forget, kept, pairedWith, store } from "./phone";
import { onReminder, setReminder } from "./reminder";
import { Settings, askToUnpair } from "./Settings";
import { SignIn } from "./SignIn";
import { Today } from "./Today";
import { Alert, Button, Text, useColors } from "./ui";

const TABS = ["Inbox", "Today", "Phone"] as const;
type Tab = (typeof TABS)[number];
type State = "starting" | "unpaired" | "signed-out" | "signed-in";

export function App() {
  const colors = useColors();
  return (
    <SafeAreaProvider>
      <StatusBar
        barStyle={
          useColorScheme() === "dark" ? "light-content" : "dark-content"
        }
      />
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }}>
        <Shell />
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const Page = ({ children }: { children: ReactNode }) => (
  <ScrollView
    keyboardShouldPersistTaps="handled"
    contentContainerStyle={{ padding: 20, gap: 16 }}
  >
    {children}
  </ScrollView>
);

function Shell() {
  const colors = useColors();
  const [state, setState] = useState<State>("starting");
  const [host, setHost] = useState("");
  const [tab, setTab] = useState<Tab>("Inbox");
  const [open, setOpen] = useState<string | null>(null);
  // Another number makes the lists read again.
  const [changes, setChanges] = useState(0);
  const [failed, setFailed] = useState("");
  const [otherLog, setOtherLog] = useState(false);

  const start = useCallback(async () => {
    setFailed("");
    try {
      const origin = await pairedWith();
      setHost(origin?.replace(/^https?:\/\//, "") ?? "");
      if (!origin) return setState("unpaired");
    } catch {
      return setFailed("This phone does not open its secure storage.");
    }
    // Without an answer, the screens say why. The API decides what a session can do.
    const session = await api("GET", "/auth/get-session", SessionSchema).catch(
      () => undefined,
    );
    // The key of a new pairing, if the API did not answer about it at the sign-in.
    if (session) await confirmPendingKey(store).catch(() => false);
    setState(session === null ? "signed-out" : "signed-in");
  }, []);
  useEffect(() => void start(), [start]);

  useEffect(
    () =>
      onReminder(() => {
        setOpen(null);
        setTab("Today");
      }),
    [],
  );
  useEffect(() => {
    if (state !== "signed-in") return;
    const check = () =>
      void auditHeadKept(kept).then(
        (same) => setOtherLog(!same),
        () => undefined,
      );
    check();
    const sub = AppState.addEventListener("change", (now) => {
      if (now === "active") check();
    });
    return () => sub.remove();
  }, [state]);
  useEffect(() => {
    if (!open) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      setOpen(null);
      return true;
    });
    return () => sub.remove();
  }, [open]);

  const signedOut = useCallback(() => setState("signed-out"), []);
  const unpair = () => {
    void (async () => {
      await signOut().catch(() => undefined);
      await setReminder(false).catch(() => undefined);
      await forget();
      setOpen(null);
      setTab("Inbox");
      setOtherLog(false);
      await start();
    })().catch(() => setFailed("The keys are still on this phone. Try again."));
  };

  if (failed)
    return (
      <Page>
        <Text size="title">Consent Layer</Text>
        <Alert>{failed}</Alert>
        <Button onPress={() => void start()}>Try again</Button>
      </Page>
    );
  if (state === "starting") return null;
  if (state === "unpaired")
    return (
      <Page>
        <Pair onPaired={() => void start()} />
      </Page>
    );
  if (state === "signed-out")
    return (
      <Page>
        <SignIn
          onSignedIn={() => setState("signed-in")}
          onUnpair={() => askToUnpair(unpair)}
        />
      </Page>
    );

  return (
    <>
      <View style={{ paddingHorizontal: 20, paddingTop: 12 }}>
        <KillSwitch
          onChange={() => setChanges((n) => n + 1)}
          onSignedOut={signedOut}
        />
      </View>
      <Page>
        {otherLog && (
          <>
            <Alert>
              The audit log is not the one that this phone saw before: events
              are missing, or somebody changed them. If you restored a backup or
              deleted your data, use this log from now on. If not, leave the
              database as it is and check who else can reach it.
            </Alert>
            <Button
              kind="secondary"
              onPress={() =>
                void acceptAuditLog(kept).then(
                  () => setOtherLog(false),
                  (err: unknown) => setFailed(reasonOf(err)),
                )
              }
            >
              Use this log
            </Button>
          </>
        )}
        {open ? (
          <Approval
            key={`${open} ${changes}`}
            id={open}
            onBack={() => setOpen(null)}
            onSignedOut={signedOut}
          />
        ) : tab === "Inbox" ? (
          <Inbox key={changes} onOpen={setOpen} onSignedOut={signedOut} />
        ) : tab === "Today" ? (
          <Today key={changes} onSignedOut={signedOut} />
        ) : (
          <Settings host={host} onUnpair={unpair} />
        )}
      </Page>
      <View
        accessibilityRole="tablist"
        style={{
          flexDirection: "row",
          borderTopWidth: 1,
          borderColor: colors.line,
        }}
      >
        {TABS.map((name) => {
          const selected = !open && tab === name;
          return (
            <Pressable
              key={name}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              onPress={() => {
                setOpen(null);
                setTab(name);
              }}
              style={{
                flex: 1,
                minHeight: 52,
                alignItems: "center",
                justifyContent: "center",
                borderTopWidth: 3,
                borderColor: selected ? colors.accent : "transparent",
              }}
            >
              <Text
                tone={selected ? "ink" : "muted"}
                style={{ fontWeight: selected ? "700" : "500" }}
              >
                {name}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </>
  );
}
