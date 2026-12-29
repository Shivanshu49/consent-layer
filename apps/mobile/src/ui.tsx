import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  AppState,
  Platform,
  Pressable,
  Text as NativeText,
  type TextProps,
  View,
  type ViewStyle,
  useColorScheme,
} from "react-native";
import { countdown } from "@consent-layer/web/lib/actions";

/** The colours of the web app (apps/web/app/tokens.css): AA contrast in both themes. */
const LIGHT = {
  bg: "#f4f6f5",
  ink: "#1b2230",
  muted: "#4e5767",
  line: "#d5dae0",
  lineStrong: "#737c8c",
  accent: "#2744c2",
  onAccent: "#ffffff",
  danger: "#b42318",
  dangerBg: "#fcedeb",
};
const DARK: typeof LIGHT = {
  bg: "#14171c",
  ink: "#e6e9ef",
  muted: "#a5adbb",
  line: "#2c323d",
  lineStrong: "#6f7889",
  accent: "#93a9ff",
  onAccent: "#0d1433",
  danger: "#ff8f84",
  dangerBg: "#2a1715",
};
export const useColors = () => (useColorScheme() === "dark" ? DARK : LIGHT);

/** Each character has the same width. An iPhone has no font with the name `monospace`. */
export const MONO = Platform.select({
  ios: "ui-monospace",
  default: "monospace",
});

const SIZES = {
  title: { fontSize: 28, lineHeight: 34, fontWeight: "700" },
  heading: { fontSize: 18, lineHeight: 24, fontWeight: "600" },
  body: { fontSize: 16, lineHeight: 23 },
  small: { fontSize: 14, lineHeight: 20 },
} as const;

export function Text({
  size = "body",
  tone = "ink",
  style,
  ...props
}: TextProps & {
  size?: keyof typeof SIZES;
  tone?: "ink" | "muted" | "danger";
}) {
  const colors = useColors();
  return (
    <NativeText
      {...(size === "title" ? { accessibilityRole: "header" } : {})}
      {...props}
      style={[SIZES[size], { color: colors[tone] }, style]}
    />
  );
}

/** What went wrong. A screen reader says it as soon as it is there. */
export function Alert({ children }: { children?: ReactNode }) {
  const colors = useColors();
  if (!children) return null;
  return (
    <View
      accessibilityRole="alert"
      accessibilityLiveRegion="assertive"
      style={{
        backgroundColor: colors.dangerBg,
        borderRadius: 6,
        paddingVertical: 12,
        paddingHorizontal: 16,
      }}
    >
      <Text tone="danger">{children}</Text>
    </View>
  );
}

export function Button({
  children,
  onPress,
  kind = "primary",
  pending = false,
  disabled = false,
  style,
}: {
  children: string;
  onPress: () => void;
  kind?: "primary" | "secondary" | "danger" | "quiet";
  /** Its own request is on its way. */
  pending?: boolean;
  disabled?: boolean;
  style?: ViewStyle;
}) {
  const colors = useColors();
  const ink =
    kind === "primary"
      ? colors.onAccent
      : kind === "danger"
        ? colors.danger
        : colors.ink;
  const off = pending || disabled;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: off, busy: pending }}
      disabled={off}
      onPress={onPress}
      style={({ pressed }) => [
        {
          minHeight: kind === "quiet" ? 44 : 48,
          borderRadius: 10,
          borderWidth: 1,
          borderColor:
            kind === "primary" || kind === "quiet"
              ? "transparent"
              : kind === "danger"
                ? colors.danger
                : colors.lineStrong,
          backgroundColor: kind === "primary" ? colors.accent : "transparent",
          paddingHorizontal: kind === "quiet" ? 8 : 20,
          paddingVertical: 8,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          opacity: disabled ? 0.5 : pressed ? 0.75 : 1,
        },
        style,
      ]}
    >
      {pending && <ActivityIndicator size="small" color={ink} />}
      <Text style={{ color: ink, fontWeight: "600", textAlign: "center" }}>
        {children}
      </Text>
    </Pressable>
  );
}

/** Says it to a screen reader, wherever the focus is. */
export const announce = (text: string) =>
  AccessibilityInfo.announceForAccessibility(text);

/** Runs `work` at once and every `ms`, only while the app is open. */
export function useEvery(ms: number, work: () => Promise<void>): void {
  const latest = useRef(work);
  useEffect(() => {
    latest.current = work;
  });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let gone = false;
    const run = async () => {
      clearTimeout(timer);
      if (running || gone || AppState.currentState === "background") return;
      running = true;
      await latest.current().catch(() => undefined);
      running = false;
      if (!gone) timer = setTimeout(() => void run(), ms);
    };
    void run();
    const open = AppState.addEventListener("change", (state) => {
      if (state === "active") void run();
    });
    return () => {
      gone = true;
      clearTimeout(timer);
      open.remove();
    };
  }, [ms]);
}

/**
 * Whole hours or minutes, then seconds in the last minute. A text that changes each second costs
 * battery, and a screen reader never comes to rest.
 */
export const timeLeft = (ms: number) =>
  ms >= 7_200_000
    ? `${Math.floor(ms / 3_600_000)} h`
    : ms >= 60_000
      ? `${Math.floor(ms / 60_000)} min`
      : countdown(ms);

/** The time now, once a second, for a countdown. */
export function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
