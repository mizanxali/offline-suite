#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ $(uname -sm) != "Darwin arm64" ]]; then echo 'Build on an Apple Silicon Mac.' >&2; exit 1; fi
if [[ "${1:-}" != --reuse-helper ]]; then bash package-engine.sh; fi
root="$PWD"
app="$root/build/Offline Suite.app"
contents="$app/Contents"
resources="$contents/Resources"
mkdir -p "$root/build/Suite.iconset" "$contents/MacOS" "$resources/Engine" "$resources/Notices"
cp Info.plist "$contents/"
rsync -a --delete build/helper/SuiteEngine/ "$resources/Engine/"
cp ../../../offline-protocol-sdk/bindings/python/{LICENSE,EXPORT.md,THIRD-PARTY-NOTICES.md} "$resources/Notices/"
(cd ../.. && node_modules/.bin/vite build --config clients/web/vite.config.ts --mode macos --base ./ --emptyOutDir --outDir "$resources/UI")
swift Icon.swift "$root/build/Suite.iconset"
iconutil -c icns build/Suite.iconset -o "$resources/Suite.icns"
# FoundationModels (AI) exists from macOS 26, so it is weak-linked for older systems.
swiftc -swift-version 5 -target arm64-apple-macos14.0 -O Host.swift \
  -Xlinker -weak_framework -Xlinker FoundationModels -o "$contents/MacOS/OfflineSuite"
# Local builds use an ad hoc signature. SIGN_IDENTITY (a Developer ID
# Application identity, see scripts/release.sh) signs for distribution: every
# Mach-O file in the frozen helper first, then the helper, then the app, all
# with the hardened runtime and a secure timestamp, as notarization requires.
identity="${SIGN_IDENTITY:--}"
if [[ $identity == - ]]; then
  codesign --force --sign - "$app"
else
  # Apple's timestamp server sometimes fails to answer, so retry a few times.
  sign() {
    local try
    for try in 1 2 3; do
      codesign --force --timestamp --options runtime --sign "$identity" "$@" && return
      [[ $try == 3 ]] || { echo "codesign failed, retrying in 5 seconds" >&2; sleep 5; }
    done
    return 1
  }
  helper="$resources/Engine/SuiteEngine"
  while IFS= read -r -d '' bin; do
    if [[ $bin != "$helper" ]] && file -b "$bin" | grep -q '^Mach-O'; then sign "$bin"; fi
  done < <(find "$resources/Engine" -type f -print0)
  sign --entitlements Engine.entitlements "$helper"
  sign --entitlements Host.entitlements "$app"
fi
codesign --verify --deep --strict "$app"
echo "Built $app"
