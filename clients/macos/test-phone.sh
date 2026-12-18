#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../mobile"
phone="${SIMULATOR:-iPhone 17}"
app=build/Interop.app
sourceApp=build/DerivedData/Build/Products/Debug-iphonesimulator/OfflineSuite.app
if [[ ! -d $sourceApp ]]; then
  (cd ios && xcodebuild -workspace OfflineSuite.xcworkspace -scheme OfflineSuite -configuration Debug -destination 'generic/platform=iOS Simulator' -derivedDataPath ../build/DerivedData ARCHS=arm64 CODE_SIGN_IDENTITY=- -quiet build)
fi
rsync -a --delete "$sourceApp/" "$app/"
plutil -replace CFBundleIdentifier -string com.offlineprotocol.offlinesuite.interoptest "$app/Info.plist"
../../node_modules/.bin/react-native bundle --platform ios --entry-file tests/mac-peer.js --dev false --bundle-output "$app/main.jsbundle" --assets-dest "$app"
codesign -fs - "$app"
xcrun simctl bootstatus "$phone" -b
xcrun simctl install "$phone" "$app"
trap 'xcrun simctl uninstall "$phone" com.offlineprotocol.offlinesuite.interoptest' EXIT
../macos/.venv/bin/python ../macos/test_phone.py
