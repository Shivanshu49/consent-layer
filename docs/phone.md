# Approve from your phone

Your phone is the trusted display: you approve an action on the phone, which shows every
parameter, after a passkey and a key that only that phone holds. The computer's browser can view
and deny, but never approve (see [THREAT_MODEL.md](THREAT_MODEL.md)).

This page is about the web app on the phone. There is also [a native app](./mobile.md), which you
build yourself. It is paired in the same way.

The phone reaches the approvals app over your own Tailscale network (your tailnet), through
Tailscale Serve. Nothing is on the public internet.

**Never use Tailscale Funnel or a public tunnel** (ngrok, Cloudflare Tunnel, a port forward). They
put the approvals app on the internet. `pnpm consent:phone check` reports Funnel as a problem.

You need:

- Consent Layer running on the computer: the API, the approvals app (`pnpm --filter
@consent-layer/web start`, port 3000) and `pnpm consent:doctor` with no warnings.
- An Android phone with Chrome, or an iPhone with iOS 16.4 or later.

## 1. Put the computer and the phone on one tailnet

1. Install Tailscale on the computer (<https://tailscale.com/download>) and sign in.
2. Install the Tailscale app on the phone and sign in **with the same account**, so both are on
   the same tailnet. Keep it connected.
3. In the Tailscale admin console, open **DNS**. Turn on **MagicDNS** and **HTTPS Certificates**.

Your computer's name on the tailnet is `<machine>.<tailnet>.ts.net`. `tailscale status --json`
shows it as `Self.DNSName` (without the trailing dot). Below, `https://<machine>.<tailnet>.ts.net`
is the address of the approvals app.

If it fails:

- `tailscale: command not found`: install Tailscale, then open a new terminal.
- Tailscale is not running: on Linux, `sudo systemctl enable --now tailscaled`, then
  `sudo tailscale up`. On macOS and Windows, open the Tailscale app.

## 2. Serve the app on your tailnet

```sh
tailscale serve --bg http://127.0.0.1:3000
```

This sends `https://<machine>.<tailnet>.ts.net` to the approvals app on this computer. The app
forwards `/api/*` to the API, so the API stays on `127.0.0.1`: never serve the API's port.

If it fails:

- Tailscale says Serve is not enabled on your tailnet: open the link it prints, allow it, then
  run the command again.
- On Linux, "access denied": run `sudo tailscale set --operator=$USER` once, then run the
  command again.
- The first `https://` visit can take up to a minute while Tailscale gets the certificate.

## 3. Set the app's address

In `.env`, set the one origin, with no slash at the end:

```sh
CONSENT_WEB_ORIGINS=https://<machine>.<tailnet>.ts.net
```

Use only this origin. The computer opens the app at this address too: one origin keeps passkeys,
cookies and push in one place. Restart the API and the approvals app.

If you started Consent Layer with [`consent-layer up`](./up.md), there is no `.env`. Run this once
instead. It saves the address and starts the two again:

```sh
CONSENT_WEB_ORIGINS=https://<machine>.<tailnet>.ts.net ~/.config/consent-layer/bin/consent-layer up
```

## 4. Check

```sh
pnpm consent:phone check
```

It reads `tailscale status --json` and `tailscale serve status --json` (what `--bg` set up, and
what each `tailscale serve` or `funnel` running in a terminal publishes), changes nothing, and
says "Ready for the phone." when all is right. Otherwise it exits 1 and each problem says what
to do:

| Problem                                               | What to do                                                                                                                                                                             |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tailscale isn't installed here / isn't running        | Step 1.                                                                                                                                                                                |
| `CONSENT_WEB_ORIGINS is …`                            | Step 3: exactly `https://<machine>.<tailnet>.ts.net`, nothing else. Restart the API and the app.                                                                                       |
| Tailscale Serve doesn't send … to the app             | Step 2.                                                                                                                                                                                |
| … goes to the API / Port … forwards TCP to the API    | Remove that handler or forward (the command shown, or Ctrl-C in the terminal running it). The phone reaches the API through the app.                                                   |
| … goes to another service: it shares the app's origin | Another path on the app's address can read its cookies. Remove it with the command shown.                                                                                              |
| Funnel is on                                          | `tailscale funnel reset`. Funnel on another port of this machine is a problem too: a public service on this machine's name receives the approvals app's cookies. Turn it off as shown. |
| Couldn't read Tailscale's answer                      | Update Tailscale, then run the check again.                                                                                                                                            |

A **warning** does not fail the check: `Port <n> on this address also receives the app's cookies (tailnet only)` means another port of the app's address is served on your tailnet. A cookie goes to every port of a name, so that service gets the app's cookies. Remove it if you don't need it.

## 5. Add the computer's passkey again

A passkey works only for the address it was made for, so your passkey for `localhost` does not
work at the new address. On the computer:

```sh
pnpm consent:enroll
```

Open the link in a browser profile that no agent controls, make the passkey, then go back to the
terminal and type `activate`. Sign in at `https://<machine>.<tailnet>.ts.net`.

If it fails: "The API sent a link for …, but this terminal expects …" means the API and this
terminal read different `CONSENT_WEB_ORIGINS`. Set the same value for both, restart the API, and
run the command again.

## 6. Pair the phone

```sh
pnpm consent:enroll --phone
```

1. Scan the QR code with the phone's camera. Don't open the link on the computer.
2. On an iPhone: the page asks you to add Consent Layer to your Home Screen first (Share, then
   Add to Home Screen), and to open it from there. Only the Home Screen app gets notifications.
3. Tap **Pair this phone**, and make a passkey when the phone asks.
4. Type the code that **your phone** shows into the terminal, within 5 minutes. Only that code is
   safe to type: a code from anywhere else (another page, the computer, a message) can belong to
   someone else's pairing, and typing it pairs their device instead. If your phone shows no code,
   type nothing and press Ctrl-C.
5. Sign in on the phone with that passkey.

If it fails:

- The camera can't read the QR code: press Ctrl-C and run `pnpm consent:enroll --phone --light`
  (for a light terminal background).
- The phone can't open the page: check that the Tailscale app on the phone is connected, with
  the same account as the computer.
- No camera, or the QR code won't scan at all: press Ctrl-C and run
  `pnpm consent:enroll --phone --show-link`, which prints the link as text too. Type it on the phone.
- "This link was used or has expired": type no code in the terminal. Press Ctrl-C there and run
  `pnpm consent:enroll --phone` again. The link works once, for 10 minutes. If you did not open it
  yourself, someone else may have read the QR code off your screen.
- "This device already has a passkey for Consent Layer": this phone's passkey manager already holds
  a Consent Layer passkey that the API still has, so it won't make another. Press Ctrl-C in the
  terminal and follow [Pair the same phone again](#pair-the-same-phone-again).

## 7. Turn on notifications

At the top of the phone's inbox, "Notifications are off for this phone." has a **Turn on
notifications** button: tap it and allow them. Once the API has the subscription, that box goes
and a small "Notifications on" line sits below the list. One notification shows the number of waiting actions. It hides agent names,
tool names, paths and content. Tap it to review a single action or open the inbox.

The phone checks the count when you open or return to the app, approve or deny.
It also checks after a service worker update. If nothing waits, the phone clears
the notification without a push. If actions remain, it silently updates the count
and link. This check does not bring back a notification you dismissed.
If the phone cannot read the count, it keeps the notification. Open the app again
when the API is available.

A decision elsewhere, a timeout or the kill switch can also empty the inbox.
The phone then replaces the notice with "Nothing is waiting" without a sound or vibration.
The API sends at most one push every 15 seconds. Changes inside the same window share
one update at the end of the window. Delivery can take longer if the phone is offline.

If it fails:

- To turn notifications off, use "Turn off notifications" below the inbox's list.
- "Notifications are blocked for this site": allow them in the browser's site settings, then
  reload.
- On an iPhone, "add Consent Layer to your Home Screen": you opened it in Safari. Open it from
  the Home Screen.
- The box at the top says "Notifications are off for this phone" after they were on: the push
  service dropped the subscription, or five newer ones replaced it. Tap **Turn on notifications**
  again.

To turn notifications off, turn them off for the site in the phone's settings.

## 8. Review changes on your phone

After you activate a phone, use a paired phone for these changes. Each change needs
your passkey and a signature from that phone. Cancelling the passkey prompt changes nothing.

- In **Inbox**, select **Review and approve**. Check every parameter before you tap **Approve**.
- To resume after a stop, tap **Turn off kill switch**. Cancelled actions stay cancelled.
- In **Rules**, select **Revisions** and choose a pending revision. Check the changes and the
  proposed rules. **Confirm revision** also confirms its gateway. **Reject revision** removes
  the restrictions that the pending revision added.
- In **Rules**, select **Gateways**. Check the ID and when the API first and last saw it.
  **Confirm gateway** lets the gateway share your limits. **Revoke gateway** gives it separate
  counters and cancels its held actions.
- In **Rules**, select **Tools** and choose a server. Read what it tells your agent, and the
  warnings. **Confirm tools** lets agents see these texts, and your rules then decide on the calls.
- In **Rules**, select **Trust** and choose a kind of call that you always approve. Read who gets it
  and what can be different each time. After you confirm, such calls are
  [delayed and do not ask](./policies.md#learned-trust). **Ask me again** takes it back.

If the details change, go back to the list and review them again. The desktop and terminal can
still deny, cancel and stop actions. The terminal also lets you list, add and remove passkeys.

## A lost or replaced phone

```sh
pnpm consent:passkeys list
pnpm consent:passkeys remove <id>
```

`remove` deletes the phone's passkey, its device key and its notifications, and ends every
session. Terminal approvals return only when you remove the last paired phone.
To use a new phone, pair it (step 6). If an approval page says **Re-pair this phone**,
that browser has lost its device key: pair it again as below.

### Pair the same phone again

A phone's passkey manager (Google Password Manager, iCloud Keychain) won't make a second Consent
Layer passkey while the API still has the first: pairing again with the same passkey manager fails
with "This device already has a passkey for Consent Layer". Remove the old one first:

1. Find the phone's passkey: `pnpm consent:passkeys list` (channel `phone`; the device key column
   shows the start of its fingerprint).
2. Remove it: `pnpm consent:passkeys remove <id>`. This also removes its device key and
   notifications, and ends every session, the computer's too: sign in there again afterwards.
3. Pair the phone: `pnpm consent:enroll --phone` (step 6), then sign in on the phone.
4. Turn notifications on again (step 7).

If the phone's passkey manager still lists an old Consent Layer passkey after that, delete the old
one in its settings: signing in with it fails, because the API no longer has it.

With a different passkey manager on the phone, you can pair without removing anything: the old
passkey and device key keep working until the new pairing is confirmed, and a pairing that fails
leaves them in place. Remove the old passkey afterwards if you no longer use it.

To start over completely (every passkey and session removed, of everybody in your team):
`pnpm consent:enroll --reset`.
