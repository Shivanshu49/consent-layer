import { useState } from "react";
import { Pressable, View } from "react-native";
import { RISK_WORDS } from "@consent-layer/core/action-words";
import {
  type Action,
  ActionListSchema,
  CAP,
  countdown,
  plain,
} from "@consent-layer/web/lib/actions";
import { api, reasonOf } from "@consent-layer/web/lib/api";
import { signedOut } from "./KillSwitch";
import { Alert, Text, useColors, useEvery, useNow } from "./ui";

const LIMIT = 200;

/** What waits for you, the oldest first: it expires first. */
export function Inbox({
  onOpen,
  onSignedOut,
}: {
  onOpen: (id: string) => void;
  onSignedOut: () => void;
}) {
  const colors = useColors();
  const now = useNow();
  const [actions, setActions] = useState<Action[] | null>(null);
  const [error, setError] = useState("");

  useEvery(5_000, async () => {
    try {
      setActions(
        await api(
          "GET",
          `/actions?status=pending_approval&limit=${LIMIT}`,
          ActionListSchema,
        ),
      );
      setError("");
    } catch (err) {
      if (signedOut(err)) onSignedOut();
      else setError(reasonOf(err));
    }
  });

  return (
    <>
      <Text size="title">Inbox</Text>
      <Alert>{error}</Alert>
      {actions === null
        ? !error && <Text tone="muted">Loading what waits for you.</Text>
        : actions.length === 0 && (
            <Text>Nothing waits for you. A new request shows up here.</Text>
          )}
      {actions && actions.length === LIMIT && (
        <Text tone="muted">
          These are the {LIMIT} newest. More can wait behind them.
        </Text>
      )}
      {[...(actions ?? [])].reverse().map((action) => {
        const name = plain(action.action, CAP.name);
        const untrusted = action.provenance === "untrusted_content";
        return (
          <Pressable
            key={action.id}
            accessibilityRole="button"
            accessibilityHint="Opens the full action"
            onPress={() => onOpen(action.id)}
            style={({ pressed }) => ({
              gap: 2,
              paddingVertical: 14,
              borderBottomWidth: 1,
              borderColor: colors.line,
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <Text size="heading">{name}</Text>
            <Text tone="muted">
              {plain(action.agent, 60)} wants this. Risk {action.risk} of 3,{" "}
              {RISK_WORDS.get(action.risk)}.
            </Text>
            {untrusted && (
              <Text tone="danger" style={{ fontWeight: "600" }}>
                Content that the agent read asked for this, not you.
              </Text>
            )}
            {action.expires_at && (
              <Text size="small" tone="muted">
                Expires in {countdown(Date.parse(action.expires_at) - now)}
              </Text>
            )}
          </Pressable>
        );
      })}
      <View style={{ height: 8 }} />
    </>
  );
}
