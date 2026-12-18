#!/bin/bash
# Runs tests/hermes-check.js under the app's Hermes in an iPhone simulator, as a
# separate test app, prints its JSON result and removes the test app.
# Needs a Debug simulator build in build/DerivedData (built here if missing).
set -euo pipefail
cd "$(dirname "$0")/.."
phone="${SIMULATOR:-iPhone 17}"
id=com.offlineprotocol.offlinesuite.hermescheck
app=build/HermesCheck.app
sourceApp=build/DerivedData/Build/Products/Debug-iphonesimulator/OfflineSuite.app
if [[ ! -d $sourceApp ]]; then
  (cd ios && xcodebuild -workspace OfflineSuite.xcworkspace -scheme OfflineSuite -configuration Debug -destination 'generic/platform=iOS Simulator' -derivedDataPath ../build/DerivedData ARCHS=arm64 CODE_SIGN_IDENTITY=- -quiet build)
fi
rsync -a --delete "$sourceApp/" "$app/"
plutil -replace CFBundleIdentifier -string $id "$app/Info.plist"
../../node_modules/.bin/react-native bundle --platform ios --entry-file tests/hermes-check.js --dev false --bundle-output "$app/main.jsbundle" --assets-dest "$app"
codesign -fs - "$app"
xcrun simctl bootstatus "$phone" -b >/dev/null
xcrun simctl install "$phone" "$app"
trap 'xcrun simctl uninstall "$phone" $id' EXIT
xcrun simctl launch "$phone" $id >/dev/null
result="$(xcrun simctl get_app_container "$phone" $id data)/Documents/hermes-check.json"
for _ in $(seq 1 60); do
  if [[ -s $result ]]; then
    cat "$result"
    echo
    if [[ -n ${SCREENSHOT:-} ]]; then sleep 1; xcrun simctl io "$phone" screenshot "$SCREENSHOT" >/dev/null; fi
    exit 0
  fi
  sleep 1
done
echo 'No result from the simulator app' >&2
exit 1
