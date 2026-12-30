import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react-native";
import { Alert as Dialog, StyleSheet } from "react-native";
import * as Notifications from "expo-notifications";
import { sha256hex } from "@consent-layer/web/lib/device";
import { App } from "./App";
import { sentences } from "./Today";
import { setReminder } from "./reminder";
import { timeLeft } from "./ui";
import {
  ID,
  LOST,
  ORIGIN,
  action,
  computer,
  fakeFetch,
  phone,
  reset,
} from "./fake";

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
const posts = (end: string) =>
  computer.posts.filter(({ path }) => path.endsWith(end));
const approved = () => posts("/approve");
/** A main button is filled, the others are not. */
const filled = (name: string) => {
  const { style } = screen.getByRole("button", { name }).props as {
    style: Parameters<typeof StyleSheet.flatten>[0];
  };
  const { backgroundColor } = StyleSheet.flatten(style) as {
    backgroundColor?: string;
  };
  return backgroundColor !== "transparent";
};
/** Holds the next answer to a request that ends with `path` until you call what it gives. */
function hold(path: string): () => Promise<void> {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  let held = false;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (held || !url.endsWith(path)) return fakeFetch(url, init);
    held = true;
    // The answer is from the time of the request.
    const answer = await fakeFetch(url, init);
    await gate;
    return answer;
  }) as unknown as typeof fetch;
  return () =>
    act(async () => {
      open();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
}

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
    // 2: only with a code on the phone, 1: only while it is unlocked. Never on another phone.
    const { passkey, ...others } = Object.fromEntries(phone.opens);
    expect(passkey).toBe(2);
    expect(new Set(Object.values(others))).toEqual(new Set([1]));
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

    phone.items.set("device-pending", { value: "{}", locked: false });
    computer.answers.set("POST /enrollments/redeem", [401, { message: "x" }]);
    await fireEvent.changeText(field, LINK);
    await tap("Open the link");
    await tap("Pair this phone");
    await screen.findByText(
      /Do not type a code in your terminal.*run the command again/,
    );
    expect(screen.getByText("pnpm consent:enroll --phone")).toBeTruthy();
    expect(screen.getByText(/bin\/consent-layer enroll --phone$/)).toBeTruthy();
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
    expect(posts("/enrollments/redeem")).toHaveLength(1);
    // The code on the screen is for the key that this phone has, not for one of the first try.
    const { fingerprint } = JSON.parse(
      phone.items.get("device-pending")!.value,
    ) as { fingerprint: string };
    const sent = posts("/redeem")[0]!.body.device_key as string;
    const key = atob(sent.replace(/-/g, "+").replace(/_/g, "/"));
    expect(fingerprint).toBe(
      await sha256hex(Uint8Array.from(key, (c) => c.charCodeAt(0))),
    );
  });

  it("does not make a second passkey if the storage failed after the first", async () => {
    await render(<App />);
    await fireEvent.changeText(
      await screen.findByLabelText("Pairing link"),
      LINK,
    );
    await tap("Open the link");
    phone.full = "device-pending";
    await tap("Pair this phone");
    await screen.findByText(/^The passkey did not work\./);
    phone.full = "";
    await tap("Pair this phone");
    await screen.findByText(/^[0-9A-Z]{4} [0-9A-Z]{4}$/);
    expect(posts("/verify-registration")).toHaveLength(1);
  });

  it("uses its key at the next start if the computer did not answer about it", async () => {
    computer.answers.set("GET /push/waiting", [503, {}]);
    await pair();
    expect(phone.items.has("device-key")).toBe(false);
    computer.answers.set("GET /push/waiting", {});
    computer.answers.set("GET /auth/get-session", { user: { id: "owner" } });
    await screen.unmount();
    await render(<App />);
    await tap(/mail\.send/);
    await screen.findByRole("button", { name: "Approve" });
    expect(phone.items.has("device-key")).toBe(true);
  });
});

describe("an action", () => {
  it("can be approved once the computer answers about the key of a new pairing", async () => {
    computer.answers.set("GET /push/waiting", [503, {}]);
    await pair();
    expect(phone.items.has("device-key")).toBe(false);
    computer.answers.set("GET /push/waiting", {});
    await tap(/mail\.send/);
    await screen.findByRole("button", { name: "Approve" });
    expect(phone.items.has("device-key")).toBe(true);
  });

  it("shows a long value in full when you ask for it", async () => {
    const end = "the end of a long text";
    computer.answers.set(`GET /actions/${ID}/params`, {
      held: true,
      params: { body: `${"x ".repeat(3_000)}${end}` },
    });
    await pair();
    await tap(/mail\.send/);
    const all = await screen.findByRole("button", { name: "Show everything" });
    expect(screen.queryByText(new RegExp(end))).toBeNull();
    await fireEvent.press(all);
    await screen.findByText(new RegExp(end));
  });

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

  it("waits for the other people if more than one must approve it", async () => {
    const approvals = { needed: 2, by: ["Asha"], you: true };
    computer.answers.set(`POST /actions/${ID}/approve`, action({ approvals }));
    await review();
    await tap("Approve");
    await screen.findByText(
      "You approved it. It runs after 1 more person approves it.",
    );
    expect(screen.queryByText(/It runs now/)).toBeNull();
    // Each person approves once, and can still stop it.
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    await tap("Deny");
    await screen.findByText("mail.send denied. Nothing was sent.");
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

  it("is not approved by a finger that you give after you left it", async () => {
    const other = action({ id: `${ID.slice(0, -2)}CD`, agent: "Other agent" });
    await pair();
    computer.answers.set("GET /actions", [action(), other]);
    computer.answers.set(`GET /actions/${other.id}`, other);
    computer.answers.set(`GET /actions/${other.id}/params`, {
      held: true,
      params: { note: "harmless" },
    });
    computer.answers.set(`POST /actions/${other.id}/approve`, {
      ...other,
      status: "executing",
    });
    phone.asked = [];
    await tap(/Claude Desktop/);
    await screen.findByText(/bob@example\.com/);
    const answer = hold("/step-up");
    await tap("Approve");
    await tap("Back to the inbox");
    await tap(/Other agent/);
    await screen.findByText(/harmless/);
    await answer();
    expect(phone.asked).toEqual([]);
    expect(approved()).toEqual([]);
    await tap("Approve");
    await screen.findByText("Approved. It runs now.");
    expect(phone.asked).toEqual(["Approve mail.send"]);
    expect(approved().map((p) => p.path)).toEqual([
      `/actions/${other.id}/approve`,
    ]);
  });

  it("takes one decision at a time", async () => {
    await review();
    const answer = hold("/step-up");
    const buttons = ["Approve", "Deny"].map(
      (name) =>
        screen.getByRole("button", { name }).props as { onClick: () => void },
    );
    // Both taps come before the screen is drawn again.
    await act(async () => {
      for (const { onClick } of [...buttons, ...buttons]) onClick();
      await Promise.resolve();
    });
    await answer();
    await screen.findByText("Approved. It runs now.");
    expect(posts("/step-up")).toHaveLength(1);
    expect(approved()).toHaveLength(1);
    expect(posts("/deny")).toEqual([]);
  });

  it("does not say that it is not approved if the answer got lost", async () => {
    await review();
    computer.answers.set(`POST /actions/${ID}/approve`, LOST);
    await tap("Approve");
    await screen.findByText(/^No answer came, so it may be approved\./);
    expect(screen.queryByText(/Not approved/)).toBeNull();
    // It was: the next look says so, and there is nothing more to decide.
    computer.answers.set(`GET /actions/${ID}`, action({ status: "done" }));
    await screen.findByText(/^It is now/, {}, { timeout: 8_000 });
    expect(screen.queryByText(/No answer came/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  }, 15_000);

  it("names the action in the question for the finger, without hidden characters", async () => {
    reset([action({ action: "mail.\u202esend\nBob" })]);
    await review();
    await tap("Approve");
    await screen.findByText("Approved. It runs now.");
    expect(phone.asked).toEqual(["Approve mail.send ⏎ Bob"]);
  });

  it("warns about a file with secrets, and about parameters that it cannot show", async () => {
    const answer = (more: object) =>
      computer.answers.set(`GET /actions/${ID}/params`, {
        held: true,
        params: { path: ".npmrc" },
        ...more,
      });
    answer({ secrets_files: [".npmrc"] });
    await pair();
    await tap(/mail\.send/);
    await screen.findByText(/this writes a secrets file: \.npmrc/);
    await tap("Back to the inbox");
    answer({ omitted: 3 });
    await tap(/mail\.send/);
    await screen.findByText(/3 more values not shown/);
    // The computer did not count here: the phone does it too.
    await tap("Back to the inbox");
    let deep: object = {};
    for (let i = 0; i < 40; i++) deep = { deep };
    answer({ params: { deep } });
    await tap(/mail\.send/);
    await screen.findByText(/too large to show in full/);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("puts Deny first if content asked for it", async () => {
    await review();
    expect([filled("Deny"), filled("Approve")]).toEqual([false, true]);
    await tap("Back to the inbox");
    computer.answers.set(
      `GET /actions/${ID}`,
      action({ provenance: "untrusted_content" }),
    );
    await tap(/mail\.send/);
    await screen.findByRole("button", { name: "Approve" });
    expect([filled("Deny"), filled("Approve")]).toEqual([true, false]);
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

  it("is denied without a proof if the computer refuses the key only then", async () => {
    await review();
    const answers: unknown[] = [
      [403, { message: "Unknown device key", code: "DEVICE_KEY" }],
      action({ status: "denied" }),
    ];
    computer.answers.set(`POST /actions/${ID}/deny`, () => answers.shift());
    await tap("Deny");
    await screen.findByText("mail.send denied. Nothing was sent.");
    expect(posts("/deny").map((p) => p.proof)).toEqual([true, false]);
  });

  it("is denied with one tap and no finger", async () => {
    await review();
    await tap("Deny");
    await screen.findByText("mail.send denied. Nothing was sent.");
    expect(phone.asked).toEqual([]);
  });

  it("counts seconds only in the last minute", () => {
    expect([3_600_000, 3_599_999, 60_000, 59_000, 7_200_000, -1].map(timeLeft)).toEqual(["60 min", "59 min", "1 min", "0:59", "2 h", "0:00"]); // prettier-ignore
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
    expect(phone.asked).toEqual([
      "Turn the kill switch off",
      "Turn the kill switch off",
    ]);
  });

  it("does not go back to an answer from before the tap, and reads the list again", async () => {
    const answer = hold("/kill-switch");
    await pair();
    const read = () =>
      computer.asked.filter((a) => a.startsWith("GET /actions?")).length;
    const before = read();
    computer.answers.set("GET /kill-switch", { kill_switch: true });
    await tap("Stop everything");
    await screen.findByText("Everything is stopped");
    await waitFor(() => expect(read()).toBeGreaterThan(before));
    await answer();
    expect(screen.getByText("Everything is stopped")).toBeTruthy();
  });

  it("says that it does not know the state, and can still stop everything", async () => {
    computer.answers.set("GET /kill-switch", [503, {}]);
    await pair();
    await screen.findByText("Kill switch: not known");
    await tap("Stop everything");
    await screen.findByText("Everything is stopped");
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
    expect(posts("/auth/sign-out")).toHaveLength(1);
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
    expect(sentences({ ...none, total: 2 })).toEqual([
      "2 actions, and none ran.",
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
