// Consent Layer's service worker: one job, showing a notification when a push arrives. A push is
// always empty (the API sends no payload, and this never reads one): it asks the API what is
// waiting, signed with this phone's device key, and shows one notification under one tag, so a
// new one replaces the last. No fetch handler, no cache.
"use strict";

const DB = "consent-layer";
const STORE = "device";
const TAG = "consent-layer-waiting";
const TITLE = "Consent Layer";
const GENERIC =
  "Something is waiting for your approval. Open Consent Layer to see it.";
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const TIMEOUT_MS = 10000;

/** core's deviceRequestMessage for a GET: RFC 8785, so the keys in sorted order. */
function requestMessage(path, at) {
  return JSON.stringify({
    at,
    body: null,
    method: "GET",
    path,
    purpose: "consent-layer/device-request/v1",
  });
}

/** The approval page for an action id, else the inbox: never anywhere else. */
function approvalUrl(id) {
  return typeof id === "string" && ULID.test(id) ? `/approvals/${id}` : "/";
}

/** The page's IndexedDB record (lib/device.ts): one transaction, resolved once it commits. */
function transact(mode, work) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(STORE, mode);
      let value;
      work(tx.objectStore(STORE), (v) => (value = v));
      tx.oncomplete = () => {
        db.close();
        resolve(value);
      };
      tx.onerror = tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

const readKey = () =>
  transact("readonly", (store, report) => {
    const read = store.get("key");
    read.onsuccess = () => report(read.result);
  });

/** The API's clock window (core `DEVICE_WINDOW_MS`). */
const WINDOW_MS = 120_000;

/**
 * `max(now, last + 1)`, shared with the page: two requests never sign the same time. A kept time
 * past the window ahead goes back to now (lib/device.ts `nextDeviceAt`).
 */
const nextAt = (now) =>
  transact("readwrite", (store, report) => {
    const read = store.get("last-at");
    read.onsuccess = () => {
      const last =
        typeof read.result === "number" && Number.isFinite(read.result)
          ? read.result
          : 0;
      let at = Math.max(now, last + 1);
      if (last > now + WINDOW_MS) {
        console.warn(
          "Consent Layer: the last request time kept on this phone was ahead of its clock; reset to now.",
        );
        at = now;
      }
      store.put(at, "last-at");
      report(at);
    };
  });

function base64url(bytes) {
  let binary = "";
  for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** The count and the newest agent, or why not: throws on anything it can't trust. */
async function waiting() {
  const key = await readKey();
  if (
    !key ||
    !(key.privateKey instanceof CryptoKey) ||
    typeof key.fingerprint !== "string"
  )
    throw new Error("no device key");
  const path = "/push/waiting";
  const at = await nextAt(Date.now());
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key.privateKey,
    new TextEncoder().encode(requestMessage(path, at)),
  );
  const res = await fetch(`/api${path}`, {
    headers: {
      accept: "application/json",
      "x-consent-device": `${key.fingerprint}.${at}.${base64url(signature)}`,
    },
    cache: "no-store",
    credentials: "same-origin",
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`status ${res.status}`);
  const body = await res.json();
  const count = body && body.waiting;
  const newest = body && body.newest;
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("bad reply");
  if (
    newest !== null &&
    (typeof newest !== "object" || typeof newest.agent !== "string")
  )
    throw new Error("bad reply");
  return { count, newest };
}

/** "3 actions waiting · claude-code": the count and the newest agent, nothing else. */
async function notification() {
  try {
    const { count, newest } = await waiting();
    if (count === 0 || !newest)
      return { body: "Nothing is waiting now.", url: "/" };
    return {
      body: `${count} ${count === 1 ? "action" : "actions"} waiting · ${newest.agent.slice(0, 60)}`,
      url: count === 1 ? approvalUrl(newest.id) : "/",
    };
  } catch {
    return { body: GENERIC, url: "/" };
  }
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);

// Every push shows a notification: one that shows nothing can get the subscription cancelled.
self.addEventListener("push", (event) => {
  event.waitUntil(
    notification().then(({ body, url }) =>
      self.registration.showNotification(TITLE, {
        body,
        tag: TAG,
        renotify: true,
        icon: "/icon-192.png",
        data: { url },
      }),
    ),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  // Only what approvalUrl gives: "/" or "/approvals/<id>".
  const shown = event.notification.data && event.notification.data.url;
  const url =
    typeof shown === "string" && shown.startsWith("/approvals/")
      ? approvalUrl(shown.slice("/approvals/".length))
      : "/";
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((windows) => {
        for (const w of windows)
          if (new URL(w.url).pathname === url && "focus" in w) return w.focus();
        return self.clients.openWindow(url);
      }),
  );
});
