import { useState } from "react";
import { View } from "react-native";
import { CAP, plain } from "@consent-layer/web/lib/actions";
import { api, reasonOf } from "@consent-layer/web/lib/api";
import {
  type Digest,
  DigestSchema,
} from "@consent-layer/web/lib/mobile/digest";
import { signedOut } from "./KillSwitch";
import { Alert, Text, useColors, useEvery } from "./ui";

const times = (n: number) => (n === 1 ? "1 action" : `${n} actions`);

/** The day in sentences, the ones that need you first. Those with nothing to say are left out. */
export function sentences(d: Digest): string[] {
  const all = [
    d.waiting &&
      `${times(d.waiting)} ${d.waiting === 1 ? "waits" : "wait"} for you now.`,
    d.untrusted &&
      `Content that an agent read asked for ${times(d.untrusted)}.`,
    d.blocked && `Your rules blocked ${times(d.blocked)}.`,
    d.failed && `${times(d.failed)} failed.`,
    d.denied && `You denied ${times(d.denied)}.`,
    d.ran && `${times(d.ran)} ran.`,
  ].filter((s): s is string => Boolean(s));
  // They expired, or you cancelled them.
  return all.length || !d.total ? all : [`${times(d.total)}, and none ran.`];
}

export function Today({ onSignedOut }: { onSignedOut: () => void }) {
  const colors = useColors();
  const [digest, setDigest] = useState<Digest | null>(null);
  const [error, setError] = useState("");
  useEvery(60_000, async () => {
    try {
      setDigest(await api("GET", "/digest", DigestSchema));
      setError("");
    } catch (err) {
      if (signedOut(err)) onSignedOut();
      else setError(reasonOf(err));
    }
  });
  return (
    <>
      <Text size="title">The last 24 hours</Text>
      <Alert>{error}</Alert>
      {!digest && !error && <Text tone="muted">Loading the digest.</Text>}
      {digest && digest.total + digest.waiting === 0 && (
        <Text>Your agents asked for nothing.</Text>
      )}
      {digest && sentences(digest).map((s) => <Text key={s}>{s}</Text>)}
      {digest && digest.top.length > 0 && (
        <View style={{ paddingTop: 12 }}>
          <Text size="heading" accessibilityRole="header">
            What they asked for most
          </Text>
          {digest.top.map(({ action, count }) => (
            <View
              key={action}
              accessible
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                gap: 16,
                paddingVertical: 10,
                borderBottomWidth: 1,
                borderColor: colors.line,
              }}
            >
              <Text style={{ flex: 1 }}>{plain(action, CAP.name)}</Text>
              <Text style={{ fontVariant: ["tabular-nums"] }}>{count}</Text>
            </View>
          ))}
        </View>
      )}
    </>
  );
}
