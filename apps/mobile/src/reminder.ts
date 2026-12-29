import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

/**
 * Once a day, at six in the evening, a notification that opens the digest. The phone makes it by
 * itself: no server sends it. It has no name, no number and no button, because a locked phone
 * shows it to everybody.
 */
const HOUR = 18;
const DIGEST = "digest";

export const reminderIsOn = async () =>
  (await Notifications.getAllScheduledNotificationsAsync()).length > 0;

/** False if you do not let the app notify you. */
export async function setReminder(on: boolean): Promise<boolean> {
  await Notifications.cancelAllScheduledNotificationsAsync();
  if (!on) return true;
  if (Platform.OS === "android")
    // Before the question: Android 13 asks only if there is a channel.
    await Notifications.setNotificationChannelAsync(DIGEST, {
      name: "Daily digest",
      importance: Notifications.AndroidImportance.DEFAULT,
    });
  if (!(await Notifications.requestPermissionsAsync()).granted) return false;
  await Notifications.scheduleNotificationAsync({
    identifier: DIGEST,
    content: {
      title: "Consent Layer",
      body: "See what your agents did today.",
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.DAILY,
      channelId: DIGEST,
      hour: HOUR,
      minute: 0,
    },
  });
  return true;
}

/** Calls `open` when you tap the notification, also if that started the app. */
export function onReminder(open: () => void): () => void {
  if (Notifications.getLastNotificationResponse()) {
    Notifications.clearLastNotificationResponse();
    open();
  }
  const sub = Notifications.addNotificationResponseReceivedListener(open);
  return () => sub.remove();
}
