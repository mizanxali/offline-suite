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
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
echo "Built $app"
