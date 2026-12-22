#!/bin/bash
# Builds the files for a GitHub release and uploads them as a draft.
#
#   npm run release           build, sign and notarize into dist/release/<version>/
#   npm run release:upload    tag v<version>, push the tag and create a draft
#                             GitHub release with the files built above
#
# The version comes from package.json (set it with `npm run release:version`).
# Building and uploading are separate so the .dmg and .apk can be tried on
# devices first. Upload refuses files built from uncommitted changes or from
# another commit, so the tag always matches what was built.
#
# Needs, on this Mac (see DEVELOPMENT.md, "Publishing a release"):
#   - the Developer ID Application identity in the login keychain
#   - the notarytool Keychain profile "offline-suite"
#   - the Android release keystore, with its password in the login keychain
#   - the sibling offline-protocol-sdk checkout built for Mac and Android
set -euo pipefail
cd "$(dirname "$0")/.."

identity="${SIGN_IDENTITY:-Developer ID Application: Offline Protocol, Inc. (4NZGXQRKBG)}"
profile="${NOTARY_PROFILE:-offline-suite}"
keystore="${ANDROID_KEYSTORE:-$HOME/.config/offline-suite-signing/android-release.keystore}"
keychain_service=offline-suite-android-keystore
alias=offline-suite

version=$(node -p 'require("./package.json").version')
tag="v$version"
out="dist/release/$version"
app="clients/macos/build/Offline Suite.app"
dmg="$out/OfflineSuite-$version-mac-arm64.dmg"
apk="$out/OfflineSuite-$version-android.apk"

say() { printf '\n==> %s\n' "$*"; }
fail() { echo "release: $*" >&2; exit 1; }

notarize() {
  local result id status
  result=$(xcrun notarytool submit "$1" --keychain-profile "$profile" --wait --output-format json)
  id=$(node -p 'JSON.parse(process.argv[1]).id' "$result")
  status=$(node -p 'JSON.parse(process.argv[1]).status' "$result")
  if [[ $status != Accepted ]]; then
    xcrun notarytool log "$id" --keychain-profile "$profile" >&2 || true
    fail "notarization of $1 ended as $status (submission $id)"
  fi
  echo "Notarized $1 ($id)"
}

upload() {
  for f in "$dmg" "$apk" "$out/SHA256SUMS.txt" "$out/.commit"; do
    [[ -f $f ]] || fail "missing $f; run npm run release first"
  done
  [[ ! -e $out/.dirty ]] || fail "these files were built from uncommitted changes; commit, then npm run release again"
  local commit
  commit=$(cat "$out/.commit")
  [[ $(git rev-parse HEAD) == "$commit" ]] || fail "HEAD moved since the build ($commit); run npm run release again"
  [[ -n $(git branch -r --contains "$commit") ]] || fail "commit $commit is not on GitHub yet; push your branch first"
  (cd "$out" && shasum -a 256 -c SHA256SUMS.txt)
  if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
    [[ $(git rev-parse "$tag^{commit}") == "$commit" ]] || fail "tag $tag already points at another commit"
  else
    git tag -a "$tag" -m "Offline Suite $version" "$commit"
  fi
  git push origin "refs/tags/$tag"
  gh release view "$tag" >/dev/null 2>&1 && fail "a GitHub release for $tag already exists"
  gh release create "$tag" "$dmg" "$apk" "$out/SHA256SUMS.txt" \
    --verify-tag --draft --title "Offline Suite $version" --generate-notes
  echo "Draft release created. Check it on GitHub, then publish it there or with: gh release edit $tag --draft=false"
}

case "${1:-}" in
  --upload) upload; exit ;;
  "") ;;
  *) echo "usage: scripts/release.sh [--upload]" >&2; exit 2 ;;
esac

say "Checking everything before the build"
npm run --silent release:version
security find-identity -v -p codesigning | grep -qF "\"$identity\"" ||
  fail "signing identity not in the keychain: $identity"
xcrun notarytool history --keychain-profile "$profile" >/dev/null 2>&1 ||
  fail "notarytool profile \"$profile\" is missing or rejected (xcrun notarytool store-credentials $profile ...)"
[[ -f $keystore ]] || fail "Android release keystore not found at $keystore"
storepass=$(security find-generic-password -s "$keychain_service" -a "$alias" -w 2>/dev/null) ||
  fail "no Keychain password for the Android keystore (service $keychain_service)"
expected=$(KSPW="$storepass" keytool -list -v -keystore "$keystore" -storepass:env KSPW -alias "$alias" |
  awk '/SHA256:/ { gsub(":", "", $2); print tolower($2); exit }')
[[ -n $expected ]] || fail "could not read the certificate in $keystore"
apksigner=$(ls -d "${ANDROID_HOME:?set ANDROID_HOME}"/build-tools/*/apksigner | sort -V | tail -1)

rm -rf "$out" && mkdir -p "$out"
git rev-parse HEAD > "$out/.commit"
if [[ -n $(git status --porcelain) ]]; then
  touch "$out/.dirty"
  echo "Note: uncommitted changes. These files are for testing; upload will refuse them."
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

say "Mac: build and sign with $identity"
SIGN_IDENTITY="$identity" bash clients/macos/build.sh 2>&1 | grep -v ': replacing existing signature$'
say "Mac: smoke test"
"$app/Contents/MacOS/OfflineSuite" --smoke-test
say "Mac: notarize the app"
ditto -c -k --keepParent "$app" "$tmp/app.zip"
notarize "$tmp/app.zip"
# Stapled so the app opens without a network check, even copied out of the disk image.
xcrun stapler staple "$app"

say "Mac: disk image"
mkdir "$tmp/dmg"
ditto "$app" "$tmp/dmg/Offline Suite.app"
ln -s /Applications "$tmp/dmg/Applications"
hdiutil create -volname "Offline Suite" -srcfolder "$tmp/dmg" -format UDZO -ov "$dmg" >/dev/null
for try in 1 2 3; do  # the timestamp server sometimes fails to answer
  codesign --force --timestamp --sign "$identity" "$dmg" && break
  [[ $try == 3 ]] && fail "could not sign $dmg"
  sleep 5
done
notarize "$dmg"
xcrun stapler staple "$dmg"
spctl -a -vv -t open --context context:primary-signature "$dmg"
spctl -a -vv -t exec "$app"

say "Android: build and sign with the release key"
ORG_GRADLE_PROJECT_suiteReleaseStoreFile="$keystore" \
ORG_GRADLE_PROJECT_suiteReleaseStorePassword="$storepass" \
  npm run android:build
built=clients/mobile/android/app/build/outputs/apk/release/app-release.apk
"$apksigner" verify "$built"
actual=$("$apksigner" verify --print-certs "$built" | awk '/certificate SHA-256 digest/ { print tolower($NF); exit }')
[[ $actual == "$expected" ]] || fail "the APK is signed with $actual, not the release key $expected"
cp "$built" "$apk"

(cd "$out" && shasum -a 256 "$(basename "$dmg")" "$(basename "$apk")" > SHA256SUMS.txt)
say "Built $version"
ls -lh "$out"
if [[ -e $out/.dirty ]]; then
  echo "Built from uncommitted changes, so these are for testing only."
else
  echo "Try them, then run: npm run release:upload"
fi
