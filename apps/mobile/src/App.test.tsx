import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react-native";
import { Alert as Dialog } from "react-native";
import * as Notifications from "expo-notifications";
import { App } from "./App";
import { sentences } from "./Today";
import { setReminder } from "./reminder";
import { ID, ORIGIN, action, computer, fakeFetch, phone, reset } from "./fake";

jest.mock("expo-secure-store", () => {
  const { secureStore } = jest.requireActual<typeof import("./fake")>("./fake");
  return secureStore;
});
jest.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array<ArrayBuffer>) =>
    crypto.getRandomValues(bytes),
}));
jest.mock(
  "react-native-safe-area-context",
  () =>
    jest.requireActual<{ default: object }>(
      "react-native-safe-area-context/jest/mock",
    ).default,
);
jest.mock("expo-camera", () => ({
  CameraView: () => null,
  useCameraPermissions: () => [
    { granted: false },
    () => Promise.resolve({ granted: false }),
  ],
}));
jest.mock("expo-notifications", () => ({
  AndroidImportance: { DEFAULT: 3 },
  SchedulableTriggerInputTypes: { DAILY: "daily" },
  getAllScheduledNotificationsAsync: jest.fn(() => Promise.resolve([])),
  cancelAllScheduledNotificationsAsync: jest.fn(() => Promise.resolve()),
  setNotificationChannelAsync: jest.fn(() => Promise.resolve()),
  requestPermissionsAsync: jest.fn(() => Promise.resolve({ granted: true })),
  scheduleNotificationAsync: jest.fn(() => Promise.resolve("digest")),
  getLastNotificationResponse: () => null,
  clearLastNotificationResponse: () => undefined,
  addNotificationResponseReceivedListener: () => ({ remove: () => undefined }),
}));

const LINK = `${ORIGIN}/pair#${"a".repeat(43)}`;
const tap = async (name: string | RegExp) => {
  await fireEvent.press(await screen.findByRole("button", { name }));
};
const approved = () =>
  computer.posts.filter(({ path }) => path.endsWith("/approve"));

beforeEach(() => {
  reset();
  globalThis.fetch = fakeFetch as unknown as typeof fetch;
});

/** Pairs as a person does, up to the signed-in inbox. */
async function pair() {
  await render(<App />);
  await fireEvent.changeText(
    await screen.findByLabelText("Pairing link"),
    LINK,
  );
  await tap("Open the link");
  await screen.findByText("pc.tail1234.ts.net");
  await tap("Pair this phone");
  await screen.findByText(/^[0-9A-Z]{4} [0-9A-Z]{4}$/);
  computer.answers.set("GET /auth/get-session", null);
  await tap("I typed the code");
  await tap("Sign in");
  await screen.findByRole("header", { name: "Inbox" });
}
async function review() {
  await pair();
  phone.asked = [];
  computer.posts = [];
  await tap(/mail\.send/);
  await screen.findByText(/bob@example\.com/);
}

describe("pairing", () => {
  it("keeps the passkey behind a finger, and the rest on this phone only", async () => {
    await pair();
    expect(phone.items.get("passkey")?.locked).toBe(true);
    expect(phone.items.get("origin")).toEqual({ value: ORIGIN, locked: false });
    expect(phone.asked).toEqual([
      "Pair with pc.tail1234.ts.net",
      "Open Consent Layer",
    ]);
  });

  it("needs a phone with a fingerprint or a face", async () => {
    phone.hasBiometrics = false;
    await render(<App />);
    await screen.findByText("Add a fingerprint or a face first");
    expect(screen.queryByLabelText("Pairing link")).toBeNull();
  });

  it("refuses another link, and says that a used one is used", async () => {
    await render(<App />);
    const field = await screen.findByLabelText("Pairing link");
    await fireEvent.changeText(field, "https://evil.example/pair#x");
    await tap("Open the link");
    await screen.findByText(/This is not a pairing link/);
    expect(computer.posts).toEqual([]);

    computer.answers.set("POST /enrollments/redeem", [401, { message: "x" }]);
    await fireEvent.changeText(field, LINK);
    await tap("Open the link");
    await tap("Pair this phone");
    await screen.findByText(/Do not type a code in your terminal/);
    expect(phone.items.size).toBe(0);
  });

  it("goes on with the same link after a finger that did not match", async () => {
    await render(<App />);
    await fireEvent.changeText(
      await screen.findByLabelText("Pairing link"),
      LINK,
    );
    await tap("Open the link");
    phone.finger = false;
    await tap("Pair this phone");
    await screen.findByText(/Cancelled or timed out/);
    phone.finger = true;
    await tap("Pair this phone");
    await screen.findByText(/^[0-9A-Z]{4} [0-9A-Z]{4}$/);
    expect(
      computer.posts.filter((p) => p.path === "/enrollments/redeem"),
    ).toHaveLength(1);
  });
});

describe("an action", () => {
  it("is approved with a finger, for the parameters on the screen", async () => {
    await review();
    expect(screen.getByText(/Numbers/)).toBeTruthy();
    await tap("Approve");
    await screen.findByText("Approved. It runs now.");
    expect(phone.asked).toEqual(["Approve mail.send"]);
    const step = computer.posts.find(({ path }) => path === "/step-up");
    expect(step?.body).toMatchObject({ op: "approve", target: ID });
    expect(step?.body.content_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(approved()).toHaveLength(1);
  });

  it("is not approved without the finger", async () => {
    await review();
    phone.finger = false;
    await tap("Approve");
    await screen.findByText(/^Not approved\./);
    expect(approved()).toEqual([]);
    // Still there, for another try.
    phone.finger = true;
    await tap("Approve");
    await screen.findByText("Approved. It runs now.");
  });

  it("has no Approve until every parameter is on the screen", async () => {
    computer.answers.set(`GET /actions/${ID}/params`, [503, {}]);
    await pair();
    await tap(/mail\.send/);
    await screen.findByText(/cannot show the full action/);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
    computer.answers.set(`GET /actions/${ID}/params`, {
      held: true,
      params: { to: "bob@example.com" },
      omitted: 3,
    });
    await tap("Load the full action again");
    await screen.findByText(/too large to show in full/);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("can only be denied by a phone that the computer does not know", async () => {
    computer.answers.set(`GET /actions/${ID}/params`, [
      403,
      { message: "Unknown device key", code: "DEVICE_KEY" },
    ]);
    await pair();
    await tap(/mail\.send/);
    await screen.findByText(/does not know the key of this phone/);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    await tap("Deny");
    await screen.findByText("mail.send denied. Nothing was sent.");
  });

  it("is denied with one tap and no finger", async () => {
    await review();
    await tap("Deny");
    await screen.findByText("mail.send denied. Nothing was sent.");
    expect(phone.asked).toEqual([]);
  });

  it("cannot be decided after its time", async () => {
    reset([action({ expires_at: new Date(Date.now() - 1_000).toISOString() })]);
    await pair();
    await tap(/mail\.send/);
    await screen.findByText("The time to approve this is over.");
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("says in the list if content asked for it, and shows no hidden characters", async () => {
    reset([
      action({
        provenance: "untrusted_content",
        action: "mail.\u202esend",
      }),
    ]);
    await pair();
    expect(
      screen.getByText("Content that the agent read asked for this, not you."),
    ).toBeTruthy();
    expect(screen.queryByText(/\u202e/)).toBeNull();
  });
});

describe("the kill switch", () => {
  it("goes on with one tap and off only with a finger", async () => {
    await pair();
    phone.asked = [];
    await tap("Stop everything");
    await screen.findByText("Everything is stopped");
    expect(phone.asked).toEqual([]);

    computer.answers.set("GET /kill-switch", { kill_switch: true });
    computer.answers.set("POST /kill-switch", { kill_switch: false });
    computer.posts = [];
    phone.finger = false;
    await tap("Turn off");
    await screen.findByText(/The kill switch is still on\./);
    expect(computer.posts.map((p) => p.path)).toEqual(["/step-up"]);
    phone.finger = true;
    computer.answers.set("GET /kill-switch", { kill_switch: false });
    await tap("Turn off");
    await screen.findByText("Agents can ask");
    expect(phone.asked).toHaveLength(2);
  });
});

describe("the rest", () => {
  it("asks to sign in again when the session ends", async () => {
    await pair();
    computer.answers.set("GET /actions", [401, { message: "Unauthorized" }]);
    await fireEvent.press(screen.getByRole("tab", { name: "Today" }));
    await fireEvent.press(screen.getByRole("tab", { name: "Inbox" }));
    await screen.findByRole("header", { name: "Sign in" });
  });

  it("deletes every key when you unpair", async () => {
    await pair();
    const dialog = jest.spyOn(Dialog, "alert").mockImplementation(() => {});
    await fireEvent.press(screen.getByRole("tab", { name: "Phone" }));
    await tap("Unpair this phone");
    expect(phone.items.size).toBeGreaterThan(0);
    await act(async () => {
      dialog.mock.calls[0]![2]![1]!.onPress!();
      await Promise.resolve();
    });
    await screen.findByRole("header", { name: "Pair this phone" });
    expect(phone.items.size).toBe(0);
  });

  it("warns if the audit log is another one", async () => {
    await pair();
    const hash = (c: string) => c.repeat(64);
    phone.items.set("audit-head", { value: `5.${hash("a")}`, locked: false });
    computer.answers.set("GET /audit/head", {
      head: { seq: 5, hash: hash("b") },
      seen: hash("b"),
    });
    await screen.unmount();
    computer.answers.set("GET /auth/get-session", { user: { id: "owner" } });
    await render(<App />);
    await screen.findByText(/The audit log is not the one/);
    await tap("Use this log");
    await waitFor(() =>
      expect(phone.items.get("audit-head")?.value).toBe(`5.${hash("b")}`),
    );
  });

  it("says the day in sentences, what needs you first", () => {
    const none = {
      since: "",
      until: "",
      total: 0,
      waiting: 0,
      ran: 0,
      failed: 0,
      denied: 0,
      blocked: 0,
      untrusted: 0,
      top: [],
    };
    expect(sentences(none)).toEqual([]);
    expect(
      sentences({ ...none, waiting: 1, blocked: 2, ran: 30, untrusted: 1 }),
    ).toEqual([
      "1 action waits for you now.",
      "Content that an agent read asked for 1 action.",
      "Your rules blocked 2 actions.",
      "30 actions ran.",
    ]);
  });

  it("reminds you with no name, no number and no button", async () => {
    expect(await setReminder(true)).toBe(true);
    expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: {
          title: "Consent Layer",
          body: "See what your agents did today.",
        },
      }),
    );
  });
});
