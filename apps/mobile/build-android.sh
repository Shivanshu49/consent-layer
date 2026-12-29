#!/bin/sh
# Builds the Android app and signs it with a key of your own. It needs the Android SDK
# (ANDROID_HOME) and Java 17. Expo's template signs with a key that everybody has: anybody could
# then make an "update" that reads what this app keeps.
set -eu
cd "$(dirname "$0")"
# In the key directory: Consent Layer denies each tool call that names a file there.
keys="${XDG_CONFIG_HOME:-$HOME/.config}/consent-layer/app"
apk=android/app/build/outputs/apk/release/app-release.apk
export EXPO_NO_TELEMETRY=1 DO_NOT_TRACK=1

umask 077
if [ ! -f "$keys/signing.p12" ]; then
  mkdir -p "$keys"
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > "$keys/signing.password"
  keytool -genkeypair -storetype PKCS12 -keystore "$keys/signing.p12" -alias app -keyalg EC \
    -groupname secp256r1 -validity 10000 -dname "CN=Consent Layer" \
    -storepass:file "$keys/signing.password"
  echo "Your signing key is in $keys. Keep a copy: without it you have to pair the phone again."
fi

pnpm exec expo prebuild --platform android --no-install --clean \
  --template expo-template-bare-minimum@58.0.41
if [ "${EXPO_PUBLIC_TEST_BUILD:-}" = 1 ]; then
  # Only for the test on an emulator: it reaches the test server on http://localhost.
  sed -i 's/<application /<application android:usesCleartextTraffic="true" /' \
    android/app/src/main/AndroidManifest.xml
fi

password="$(cat "$keys/signing.password")"
(
  cd android
  # bash: on Debian and Ubuntu, sh drops each variable with a dot in its name.
  env "ORG_GRADLE_PROJECT_android.injected.signing.store.file=$keys/signing.p12" \
    "ORG_GRADLE_PROJECT_android.injected.signing.store.password=$password" \
    "ORG_GRADLE_PROJECT_android.injected.signing.key.alias=app" \
    "ORG_GRADLE_PROJECT_android.injected.signing.key.password=$password" \
    bash ./gradlew --no-daemon :app:assembleRelease "$@"
)

digest() { tr -d ': ' | tr 'A-F' 'a-f'; }
mine="$(keytool -list -v -keystore "$keys/signing.p12" -alias app \
  -storepass:file "$keys/signing.password" | sed -n 's/.*SHA256: //p' | digest)"
tools="$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)"
"$tools/apksigner" verify --print-certs "$apk" |
  sed -n 's/.*certificate SHA-256 digest: //p' | digest | grep -qx "$mine" || {
  echo "The app is not signed with your key. Do not install it." >&2
  exit 1
}
echo "Built and signed with your key: apps/mobile/$apk"
if [ "${EXPO_PUBLIC_TEST_BUILD:-}" = 1 ]; then
  echo "This is a test build, for an emulator only: it also takes an address without https."
fi
