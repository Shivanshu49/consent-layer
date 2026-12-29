# The mobile app

A native app for Android and iOS. You see what waits, approve or deny it, stop everything, and read what your agents did today. Each approval takes your fingerprint or your face.

You do not need it: [the web app on your phone](./phone.md) approves too, and it can do more. Both can be paired at the same time.

|                            | Web app on the phone                     | Mobile app                                   |
| -------------------------- | ---------------------------------------- | -------------------------------------------- |
| Install                    | Open the address                         | Build it yourself                            |
| Approve, deny, stop        | Yes                                      | Yes                                          |
| Approve with               | Passkey: finger, face or the phone's PIN | Finger or face, never the PIN                |
| Code that shows the action | Comes from your computer each time       | Is on the phone                              |
| Tells you what waits       | Yes, with web push                       | No. Use web push or [a chat bot](./chat.md)  |
| Rules, tools, trust        | Yes                                      | No. Use the web app or the terminal          |
| Daily digest               | No                                       | Yes, with a reminder at 18:00 if you want it |

The app is in no store. We test it on an Android emulator with a fingerprint, and we start it in an iOS simulator. We did not test it on real phones.

## Build it for Android

You need the Android SDK (`ANDROID_HOME`), Java 17, and a checkout of this repository.

1. Install the packages, and build what the app shares with the web app:

   ```sh
   pnpm install
   pnpm --filter @consent-layer/core build
   cd apps/mobile
   pnpm install
   ```

2. Build the app:

   ```sh
   pnpm build:android
   ```

   The first time, this makes a signing key in `~/.config/consent-layer/app`. Keep it: a phone takes an update only from the same key. Do not give it to anybody.

3. Connect the phone with USB debugging on, and install the app:

   ```sh
   adb install android/app/build/outputs/apk/release/app-release.apk
   ```

Turn USB debugging off again after that.

## Build it for iOS

You need a Mac with Xcode and an Apple ID. Do step 1 above, then run `pnpm exec expo run:ios --configuration Release --device`, and choose your phone.

## Pair it

1. Put the phone and the computer on one tailnet, and serve the app there: [steps 1 to 3 of the phone guide](./phone.md#1-put-the-computer-and-the-phone-on-one-tailnet).
2. In the terminal, run `~/.config/consent-layer/bin/consent-layer enroll --phone` (in a checkout: `pnpm consent:enroll --phone`).
3. In the app, press **Scan the QR code**. Go on only if the app names your computer.
4. Touch the fingerprint reader. The app shows a code.
5. Type that code in the terminal.

Then sign in with your finger. A session lasts seven days.

## What to know

- **The app has a passkey of its own,** not one from Google or Apple. A native app can use theirs only for a public domain. The terminal calls it "Consent Layer app".
- **If somebody adds a fingerprint or a face to the phone, the phone deletes the passkey.** Then pair the app again. So a person who knows your PIN cannot add a finger and approve.
- **If you go back before the phone asks for your finger, it does not ask.** So a finger never approves an action that you left.
- **Deny and "Stop everything" take no fingerprint.** To turn the kill switch off, you need one.
- **The reminder** comes from the phone itself. It has no name, no number and no button. A tap opens the digest.
- **Unpair this phone** deletes the keys on the phone. Do it before you delete the app, because an iPhone keeps them. Without a network, the session on the computer lasts up to seven days more. Remove the phone on the computer too: `~/.config/consent-layer/bin/consent-layer passkeys remove <id>`. This ends the session.
- **A lost phone:** remove it on the computer, as above. This also ends its session.
