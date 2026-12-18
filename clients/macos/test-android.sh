#!/bin/bash
# Mac helper ↔ Android interop: builds a separate test app (tests/mac-peer.js as
# its entry, its own application ID), installs it on the adb phone, runs
# test_phone.py against the packaged Mac helper, then removes the test app.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
bundle=com.offlineprotocol.offlinesuite.interoptest
export JAVA_HOME="${JAVA_HOME:-$(/usr/libexec/java_home -v 17)}"
adb=(adb ${ANDROID_SERIAL:+-s "$ANDROID_SERIAL"})
(cd "$here/../mobile/android" && ./gradlew assembleRelease -PsuiteInterop --console=plain -q)
mkdir -p "$here/../mobile/build"
apk="$here/../mobile/build/Interop.apk"
cp "$here/../mobile/android/app/build/outputs/apk/release/app-release.apk" "$apk"
"${adb[@]}" install -r -g "$apk" >/dev/null
trap '"${adb[@]}" uninstall $bundle >/dev/null' EXIT
cd "$here"
PHONE=android .venv/bin/python test_phone.py
