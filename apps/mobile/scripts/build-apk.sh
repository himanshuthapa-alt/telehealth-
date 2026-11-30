#!/usr/bin/env bash
# Release APK for direct download, signed with our own key (not the debug key).
# Usage: API_URL=https://telecare-api-xxxx.onrender.com scripts/build-apk.sh
# Key: ~/.telecare-release/keystore.properties (never in the repo; back it up — updates must use the same key).
set -euo pipefail
cd "$(dirname "$0")/.."

: "${API_URL:?set API_URL to the hosted API, e.g. https://telecare-api-xxxx.onrender.com}"
# prebuild --clean deletes android/local.properties, so Gradle finds the SDK through this.
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
KEYS="${TELECARE_KEYSTORE_PROPS:-$HOME/.telecare-release/keystore.properties}"
[ -f "$KEYS" ] || { echo "missing $KEYS" >&2; exit 1; }

EXPO_PUBLIC_API_URL="$API_URL" npx expo prebuild --platform android --clean --no-install

# prebuild --clean regenerates android/, so add the release signing config each time.
python3 - <<'EOF'
import re
p = 'android/app/build.gradle'
s = open(p).read()
release_cfg = """        release {
            storeFile file(findProperty('TELECARE_STORE_FILE'))
            storePassword findProperty('TELECARE_STORE_PASSWORD')
            keyAlias findProperty('TELECARE_KEY_ALIAS')
            keyPassword findProperty('TELECARE_KEY_PASSWORD')
        }
"""
s = s.replace("    signingConfigs {\n", "    signingConfigs {\n" + release_cfg, 1)
# The release buildType's signingConfig (the second one in the file) -> release.
head, sep, tail = s.partition("        release {\n            // Caution!")
assert sep, "release buildType not found in build.gradle"
tail = tail.replace("signingConfig signingConfigs.debug", "signingConfig signingConfigs.release", 1)
open(p, 'w').write(head + sep + tail)
EOF

# Gradle -P flags from the key file; arm64 only (nearly every Android phone since ~2019) keeps the APK small.
PROPS=()
while IFS='=' read -r k v; do [ -n "$k" ] && PROPS+=("-P$k=$v"); done < "$KEYS"
cd android
EXPO_PUBLIC_API_URL="$API_URL" ./gradlew :app:assembleRelease -PreactNativeArchitectures=arm64-v8a "${PROPS[@]}"
ls -lh app/build/outputs/apk/release/app-release.apk
