# Developer guide

How to build and run the clients, add an app, and use the shared workspace API. For what the suite is and how the apps fit together, start with the [README](README.md). Each app's own README describes its data model and tests. The repository root owns dependencies, client configuration and the SDK lifecycle.

## Native macOS

Build the app with `npm run mac:build` (see below), then open `clients/macos/build/Offline Suite.app` in Finder or run `npm run mac` from the project root. The Apple Silicon development build is signed locally with an ad hoc signature. It runs with its own Python interpreter, SDK and UI assets. No Vite, Metro, web server or external Python installation is needed to **run** the Mac app.

1. Open the Mac app and the iPhone app on the same Wi-Fi. Grant Local Network access on both and keep the iPhone app open. The Mac uses Bonjour and TCP. The browser dial code is unnecessary here.
2. On Mac, press **⌘D** or click **Devices**. Look for your phone under **Nearby devices**. Use the refresh button if you changed networks.
3. Choose **Create link code** on Mac. On iPhone choose **Devices → Scan Mac code** and scan the one-time QR. The code expires in two minutes. Once linked, relaunching the apps does not require pairing again.
4. Save a line in **Shared pad**, edit it on the phone and save it back. **⌘W** closes the window while the Mac engine keeps running. Click the Dock icon to reopen it. **⌘Q** flushes the document store and stops the helper.

**Existing profiles.** The native Mac app and browser have separate identities. If your iPhone is already linked to another workspace, join that space using a code from an existing member reachable over a compatible transport. The iPhone app currently consumes link codes. It cannot issue one. The two clients cannot merge existing spaces.

**Storage and transport.** The Swift host serves bundled React screens in WKWebView and starts one Python helper over private pipes. SDK state lives under `~/Library/Application Support/Offline Suite/`. Keychain holds the sealing key. Raw file attachments use the local `Assets` directory and do not receive document encryption. Rebuilding with an ad hoc signature may prompt for Keychain access. Bluetooth LE is optional on Mac and starts only on request. The iPhone client currently uses Wi-Fi with BLE disabled. Physical iPhone pairing and Bluetooth require hardware verification.

| Command | Purpose |
| --- | --- |
| `npm run mac:build` | Build the SDK library and freeze the Python helper, compile the UI and Swift shell, sign and verify the app |
| `npm run mac:ui` | Rebuild after React, TypeScript or Swift changes using the existing frozen helper |
| `npm run mac` | Launch the built app |
| `npm run mac:smoke` | Run the native window against an isolated temporary identity and exercise creation, saving, the link QR, element full screen, two same-named blob downloads and one from a detached anchor (into the temporary folder), a blob PDF drawn in an iframe while a frame of anything else stays blocked, and the Core Location bridge (without asking for permission) |
| `npm run mac:test` | Run two packaged helpers, test LAN discovery, linking, sync, reconnect, persistence, assets and unlinking, then run the native smoke test |
| `npm run mac:test:ios` | Run the packaged helper with a dedicated iPhone simulator test app. The harness supplies the link code locally and removes its test app afterwards |
| `npm run mac:test:android` | The same test against an Android phone over adb (`ANDROID_SERIAL=…` to pick one). It builds a separate test app (`-PsuiteInterop`: application ID `…interoptest`, entry `tests/mac-peer.js`), installs it, pushes the pairing file into the app's external files folder, grants Nearby devices and uninstalls the app afterwards |

To build from source, use Xcode with the macOS toolchain, Rust, Cargo, uv, npm and the adjacent SDK checkout. Run `npm ci --ignore-scripts` first. The build uses Python 3.12 in `clients/macos/.venv`. Quit the Mac app before rebuilding. The simulator test also needs iOS pods and the iPhone 17 simulator by default. Override with `SIMULATOR="iPhone 17 Pro" npm run mac:test:ios`. Tests use local network access. They never use the main Mac profile.

## Run the clients

The repository uses npm workspaces and the adjacent Offline Protocol SDK. Use a recent Node version with npm 11. Keep the two repositories side by side and run `npm ci --ignore-scripts` from this directory. The flag avoids running the sibling SDK package's prepare hook.

All three clients use the SDK sources from the sibling checkout, including unreleased APIs. The web client also needs `bindings/web/pkg/offline_protocol_web_bg.wasm` and its generated JS. iOS needs the generated Swift bridge and `bindings/react-native/ios/libs/offline_protocol_uniffi.xcframework`. Android needs `bindings/react-native/android/src/main/jniLibs` from the SDK's `npm run build:android` (in `bindings/react-native`), which also regenerates the Kotlin bindings; rebuild it whenever the Mac helper's SDK revision moves, so both ends run the same protocol. If missing or out of sync, use the SDK's [build instructions](../offline-protocol-sdk/README.md#building-the-sdk) to generate matching artifacts. The installed npm version string alone does not identify the local SDK revision.

| Command from project root | Purpose |
| --- | --- |
| `npm run dev` | Vite development server, usually http://localhost:5173. It watches `apps/`, so a new `apps/<slug>/web/index.tsx` appears without a restart |
| `npm run build && npm run preview` | Production browser build with offline cache, usually http://localhost:4173 |
| `npm run ios:pods` | Set up CocoaPods after installing dependencies or changing native modules |
| `npm run ios` | Regenerate the phone registry and launch via React Native CLI |
| `npm run mobile:registry` (or `ios:registry`) | Refresh the static Metro imports before an Xcode or Gradle build |
| `npm run ios:bundle` | Regenerate the registry and produce a standalone JS bundle in `clients/mobile/build` |
| `npm run android:build` | Regenerate the registry and build the Android release APK (`clients/mobile/android/app/build/outputs/apk/release/app-release.apk`) with the bundled JS, signed with the local debug key (see [Publishing a release](#publishing-a-release) for the release key) |
| `npm run android:install` | The same build, installed on the adb phone |
| `npm run android` | Debug build against Metro through the React Native CLI |
| `npm run ios:check` | In the iPhone 17 simulator (`SIMULATOR=…` to override), run a separate test app that checks Hermes `Intl` zone conversion against Tasks' and Calendar's code, the Notifee module and the date picker. It prints JSON and removes the test app. It needs a Debug simulator build in `clients/mobile/build/DerivedData` and builds one if missing |
| `npm run typecheck` | Check both clients, shared packages and module entry points |
| `npm test` | Run the fast shared tests |
| `npm run check` | Type check, run unit tests, build the browser client and test real SDK profiles in Chromium |
| `npm run release:version` | Check that the Mac, Android and iPhone builds carry the version and build number in the root `package.json` (`version`, `buildNumber`). Add a version (`-- 0.2.0`) to set it everywhere and raise the build, `-- --build` to raise only the build, or `-- --sync` to copy `package.json`'s values everywhere. The build is one integer for all clients and only goes up. `tests/version.test.ts` fails when a client drifts |

**Phone native modules.** Besides the SDK, the phone client (iPhone and Android) links `react-native-camera-kit`, `react-native-fs`, `react-native-permissions`, `react-native-svg`, `@notifee/react-native` 9.1.8 (local notifications) and `@react-native-community/datetimepicker` 9.3.1 (Tasks' and Calendar's compact date and time pickers). Both build with React Native 0.82.1 and the New Architecture: the picker is a Fabric component and Notifee runs through the legacy-module interop layer.

Five more modules are TurboModules with codegen specs. All of them work offline and make no network calls:

| Package | Version | Used by | What it does |
| --- | --- | --- | --- |
| `@bam.tech/react-native-image-resizer` | 3.0.11 | Photos | 320 px JPEG thumbnails on the phone (UIKit decode, HEIC included) |
| `react-native-image-picker` | 8.3.0 | Photos | **Import** from the photo library through the system PHPicker (out of process, no library permission needed). HEIC is converted to JPEG |
| `@react-native-documents/picker` | 12.1.0 | Drive, Mail | The Files picker (On My iPhone, iCloud Drive, other providers) in import mode, which copies the file into the app's tmp folder |
| `@react-native-documents/viewer` | 4.1.0 | Drive, Mail | Quick Look over the app for PDFs and documents |
| `@react-native-community/geolocation` | 3.4.0 | Maps | Core Location for live location (When In Use) |

`@react-native-camera-roll/camera-roll` was tried and dropped: its save resolves by re-reading the new asset, which fails under add-only access. Photos saves to the camera roll through the share sheet's **Save Image** instead.

**iPhone permissions (Info.plist).** `NSCameraUsageDescription` covers link codes, Photos and Meet video. `NSMicrophoneUsageDescription` covers Meet. `NSPhotoLibraryUsageDescription` (library import), `NSPhotoLibraryAddUsageDescription` (Save Image from the share sheet) and `NSLocationWhenInUseUsageDescription` (Maps) cover the rest. Only the camera goes through `react-native-permissions` (`setup_permissions(['Camera'])` in the Podfile). Location asks through the geolocation module the first time live location starts. Install native packages with `npm install --ignore-scripts -w clients/mobile <pkg>`, then run `npm run ios:pods` and rebuild both apps (Gradle autolinks Android). `UIFileSharingEnabled` and `LSSupportsOpeningDocumentsInPlace` put the app's `Documents` folder (Drive Import, Slides Import) in the Files app under On My iPhone.

**Mac host.** `<a download>` on blob and data URLs saves to `~/Downloads`, whether or not the anchor is in the document (Mail's **Open** clicks a detached one). An existing name gets a number (`report 2.pdf`), and nothing is overwritten. The Downloads stack bounces when a download finishes. macOS may ask once for access to Downloads. Element full screen (`requestFullscreen`) is enabled for Slides' audience view.

- **Frames.** The page's CSP is `frame-src blob:`, and the host allows a navigation only when it goes into a subframe, starts from the app page and targets a blob the page made (`blob:suite://app/…`). That is Drive's PDF preview, which WebKit's built-in PDF view draws (checked by `mac:smoke` from a snapshot). Every other navigation, including frames of `suite://` pages, stays blocked.
- **Location.** WKWebView on macOS has no public API to grant `navigator.geolocation`, so the host serves it from Core Location. A user script replaces the page's `navigator.geolocation` with `watchPosition`, `clearWatch` and `getCurrentPosition` that call the bridge methods `locationStart` and `locationStop`, and positions arrive as `suite-location` events. Errors use the standard codes (1 denied, 2 unavailable). macOS asks once with `NSLocationWhenInUseUsageDescription` (and `NSLocationUsageDescription`) from the Mac Info.plist. Updates run only while the page has a watcher. The smoke test checks the bridge without asking for permission. A real position on the Mac is still to be checked on hardware.

Run `npx playwright install chromium` once if the browser binary is missing. Run one production build or iOS build at a time in a checkout, because they share output folders. The iOS host adapts the sibling SDK's React Native example, including its Swift scene setup and CocoaPods compatibility fix. Use Xcode with the iOS SDK and CocoaPods installed. Open `clients/mobile/ios/OfflineSuite.xcworkspace` for native builds. On a physical iPhone choose a valid signing team and unique bundle identifier. Use Release to run without Metro.

## Android

`clients/mobile` is one React Native project with two native projects: `ios/` (Xcode) and `android/` (Gradle). Both bundle `index.js`, the same `App.tsx` shell and every app's `ios/index.tsx` screen. Build with JDK 17 and the Android SDK (platform 36, build tools 36, NDK 27.1). `ANDROID_HOME` must point at the SDK. The release build bundles the JS with Hermes and needs no Metro.

- **Project.** Application ID `com.offlineprotocol.offlinesuite`, minimum SDK 24, compile and target SDK 36. Android 17 gates LAN discovery behind `ACCESS_LOCAL_NETWORK` only for apps that target 37, so the target stays at 36 until the suite requests it. `reactNativeArchitectures=arm64-v8a` (add `x86_64` for an emulator). New Architecture, Hermes and edge-to-edge are on. The theme is light only, as on iPhone.
- **Hoisted packages.** npm workspaces put every package in the repository root's `node_modules`, so `settings.gradle` and `app/build.gradle` point the React Native plugin, codegen, CLI and `hermesc` there. The bundle task also declares `apps/`, `packages/`, `clients/shared` and the SDK's `src/` as inputs. Without that, edits outside `clients/mobile` would not rebuild the bundle.
- **Transport.** `wifiDirect` on Android is Wi-Fi Direct plus DNS-SD on the current Wi-Fi network, which finds the Mac's Bonjour service. `runtime.ts` asks for Nearby devices (Android 13+) or location (12 and lower) with the SDK's `requestMeshPermissionsForConfig` before `start()`. The SDK library merges its Bluetooth, Wi-Fi, multicast and foreground-service permissions.
- **Permissions (AndroidManifest.xml).** Camera (link codes, Photos, Meet), microphone and audio settings (Meet), fine and coarse location (Maps), and notifications (reminders). Location and the call permissions are requested before the action that needs them: a permission dialog pauses the activity, which Maps and Meet would otherwise read as leaving the app.
- **Platform differences in the shared screens.** `@suite/ui/native` gives the screens `promptText` and `actionSheet` (native on iOS, drawn by `DialogHost` on Android), `shareFile` (iOS share sheet, or Android's chooser through the app's `SuiteShare` module and the document viewer's FileProvider), `pickedPaths` (copies picked `content://` files into the cache on Android), `requestCamera`, `appSupportDir` and `deviceNoun` ("iPhone" or "phone"). Tasks' and Calendar's `WallPicker` opens Android's date and time dialogs from a button. Notifications post to a "Reminders" channel through AlarmManager while idle (inexact, so no exact-alarm permission). Drive's and Slides' Files-app import folders are iPhone only.
- **Keyboard.** Edge-to-edge apps no longer resize for the keyboard, so `KeyboardAvoidingView` uses `padding` on both platforms. Android's Back hides the keyboard but leaves the field focused, so the shell blurs the focused field when the keyboard hides; screens that save on blur rely on that.

## Publishing a release

GitHub Releases carry a notarized Mac disk image and a release-signed Android APK. One Mac holds the signing material, all outside the repository:

| What | Where |
| --- | --- |
| Developer ID Application certificate for Offline Protocol, Inc. (4NZGXQRKBG), issued by the Apple team's Account Holder | Login keychain. Expires 17 January 2028 |
| Notarization credentials (App Store Connect team API key, Developer access) | Keychain profile `offline-suite`, made with `xcrun notarytool store-credentials offline-suite --key AuthKey_….p8 --key-id … --issuer …` |
| Android release keystore (PKCS12, alias `offline-suite`, valid until 2054) | `~/.config/offline-suite-signing/android-release.keystore`. Its password is the login keychain item `offline-suite-android-keystore` |

Back all three up in a password manager. A lost keystore means existing Android installs cannot take updates: people would have to uninstall, losing their data. A lost Developer ID key needs a new certificate from the Account Holder.

1. `npm run release:version -- 0.2.0` sets the version in every client and raises the shared build number. Commit it and push the branch.
2. `npm run release` checks the signing material, then builds into `dist/release/<version>/`:
   - **Mac.** `build.sh` with `SIGN_IDENTITY` set signs every Mach-O file in the frozen helper, then the helper (`Engine.entitlements`), then the app (`Host.entitlements`: camera, microphone and location, which the hardened runtime blocks otherwise), all with the hardened runtime and a timestamp. The script runs the smoke test, notarizes and staples the app (so it opens offline), wraps it in a signed disk image with an Applications link, then notarizes and staples the image and checks both with Gatekeeper.
   - **Android.** `android:build` with the keystore passed as `ORG_GRADLE_PROJECT_suiteReleaseStoreFile` and `…StorePassword`. The script checks the APK's certificate against the keystore.
   - `SHA256SUMS.txt` for both files. A build from uncommitted changes is marked as test-only.
3. Try the files on devices, then `npm run release:upload`. It refuses test-only files or files from another commit, tags `v<version>`, pushes the tag and creates a **draft** release with the files and generated notes.
4. Check the draft on GitHub and publish it there or with `gh release edit v<version> --draft=false`. The repository is public, so publishing makes the files public.

Without `SIGN_IDENTITY`, `npm run mac:build` keeps the ad hoc signature, and without the keystore properties `npm run android:build` uses the debug key. A debug-signed APK cannot install over a release-signed one (uninstall first, which deletes the app's data).

## Add an app without editing the shell

Use a single slug from the [registry](packages/contracts/index.ts), for example `keep`. Create these files under `apps/keep/`.

- `web/index.tsx` default exports the React screen for both macOS and web. Vite discovers the module automatically, including one added while the dev server runs. Rebuild the Mac app with `npm run mac:ui` to include changes.
- `ios/index.tsx` default exports the React Native screen, used on iPhone and Android. The next phone registry generation picks it up. Use `@suite/ui/native` for prompts, action sheets, file sharing, picked files and the camera permission instead of iOS-only APIs (see [Android](#android)).
- `shared/` contains model code and tests that both screens can use. Keep platform imports in the platform directories.
- `tests/` contains app scenarios. Run TypeScript tests with `npx tsx --test apps/keep/tests/*.test.ts`.
- `README.md` describes what the app does, its data model, dependencies, permissions and how it is tested.

The launcher passes the same props on each platform. A minimal web entry looks like this.

```tsx
import type { AppProps } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';

export default function Keep({ workspace, onClose }: AppProps) {
  const { space } = useWorkspace(workspace);
  if (!space) return <button onClick={onClose}>Set up a workspace first</button>;
  return <h1>Keep</h1>;
}
```

**Crashes.** The web, Mac and phone shells mount each app inside a `Boundary` from `@suite/ui`. An error thrown while the app renders replaces only that app with a "stopped working" panel offering **Reopen** (a fresh mount) and a way back to the home screen. The rest of the shell keeps running, and React unmounts the app, so its cleanup still flushes writes. A second boundary around the whole shell offers **Reload** (web and Mac) or **Try again** (phone). Boundaries do not catch errors in event handlers, timers or promises, so keep reporting those through `workspace.report`. `node tests/boundary.mjs` checks the web shell in Chromium against a running dev server. The phone shell's boundary is type-checked only.

Several browser tabs can share one Vite server. Use a distinct, stable browser profile such as `http://localhost:5173/?profile=keep-mac` for each open tab. Profiles are scoped to the origin, including port. The default profile is `default`. Treat a profile as a local workspace name, never as a password or credential. Do not open a second SDK instance from a module.

**First setup** — On Mac, create the workspace once, or choose **Devices → Create link code**. On the phone use **Link a device** to join that workspace. Two independently created spaces cannot be merged.

## Shared API

| API | Contract |
| --- | --- |
| `useWorkspace(workspace)` from `@suite/ui` | Subscribe to address, personal space, device roster, nearby peers, join state and errors. `space` is null before setup. `workspace.snapshot()` reads once. |
| `documentId(appId, kind, id)` from `@suite/contracts` | Produce a validated app-prefixed document name. Use a stable ID per record. |
| `workspace.data` | Shared subset of the real [SDK document methods](packages/workspace/index.ts), including `deleteDoc(space, id)` to drop only the local copy and `listSpaces()`. Pass space explicitly and flush after writes. Use portable values, including number arrays for byte fields. Reading a missing document creates an empty local copy, so list before reading records you did not create. Positions past the end throw. Use one value type per collection name. A flush emits `data_changed` only when it had edits to flush. The SDK has no list insert at a position; order records with `orderBetween` keys in a map. |
| `listDocsByPrefix(data, space, prefix)`, `hasDoc(data, space, id)` from `@suite/workspace` | Sorted document names with a prefix, and an existence check that does not create the document. |
| `await documentBudget(data, space, { warnAt? })`, `SPACE_DOC_LIMIT` from `@suite/workspace` | This device's document count in a space by app prefix (`byApp`), against the SDK's ceiling of 1024 per space, with `remaining` and `state` (`ok`, `warning` from 80 %, `full`). The ceiling is per device and space, shared by every app: past it, the device ignores new document names a peer offers (logged by the engine, no event), though local creation still works and that document then fails to reach a full peer. Removed names count but are not listed, so `total` is a lower bound. Warn early. |
| `readMap(data, space, id, collection)`, `readList(…)` from `@suite/workspace` | A whole map or list in `docJson` form, or `{}`/`[]` when absent. Ints and floats both read as numbers. Use `mapGet` for one typed value. |
| `applyTextEdit(data, space, id, collection, before, after)` from `@suite/workspace` | Applies one character-offset delete and insert. Returns false and writes nothing when the stored text is no longer `before`. Does not flush. |
| `orderBetween(before, after)` from `@suite/workspace` | A string sort key strictly between two keys, or at an end with null. Compare keys with `<` and break ties by record ID, since two offline devices can choose the same key. |
| `workspace.onEvent(fn)` | Receive SDK event objects with snake_case fields, including changes, removals, messages and receipts. Filter by space and application ID or document prefix. Return the unsubscribe function from React effects. |
| `workspace.send(peer, content, ephemeral?)` | Send to a peer address over a secure session. Include a version, app slug and stable ID in your payload. Validate received data. Ephemeral messages require a live link. Apps own transcripts and delivery UI. |
| `workspace.onMessage(app, handler, policy?)` | Your app's own messages only: JSON objects whose `app` is your slug and whose `type` is a string. The handler gets `{ app, type, packet, content, from, id, at, replayed, event }`. `from` is the SDK-authenticated sender, and `packet` is checked only for `app` and `type`, so validate the rest. Returns the unsubscribe function. **Closed apps:** pass `policy: { keep: [types], maxCount?, maxBytes? }` to opt in. The opt-in is saved on the device. From then on, while your app has no handler (the launcher has unmounted it), the workspace holds messages of those types and replays them in arrival order when a handler attaches (`replayed: true`), each to one handler, once. The default bound per app is 100 messages and 512 KiB (at most 1000 and 4 MiB), and the oldest message is dropped first. Larger messages are not held. Never list live-only types (typing, heartbeats, previews): the SDK does not mark ephemeral messages on receipt. Return a promise from the handler to have a held copy removed only after you stored it (up to 10 s). A crash can still replay a message, so keep deduping by your own IDs. Held messages live in the device-local space `workspace.local` and survive restarts. `onEvent` still sees every message. |
| `workspace.inbox` | `register(app, policy \| null)` (null removes the opt-in and what was held), `status(app)` → `{ policy, held, bytes, dropped }`, `idle()`. Do not await these inside a replaying handler. `Inbox` from `@suite/workspace/inbox` wraps any `Documents` for test hosts. |
| `workspace.files.put(bytes)` | Save a nonempty Uint8Array in the current personal space. Returns hash, size and holder. Add the display name and MIME type, then store an attachment reference and holder in the document. |
| `workspace.files.read(hash)` | Read a local Uint8Array or null. Each profile has a separate cache. Files use OPFS on web and Application Support on iOS. Raw files do not receive the SDK's document sealing. |
| `workspace.files.request(holder, hash, size)` | Start a fetch from a linked device. Listen for `asset_saved` before reading the cache, or handle `data_attachment_unavailable`. Without a grant (below) the shared service answers only linked devices in the personal space or their direct sessions. |
| `workspace.files.has(hash)`, `workspace.files.evict(hash)` | Whether this device caches the bytes, without reading them, and drop them from this device only. `has` is not a hash check, so verify on `read`. Evicting a missing file is fine. References, holder records and grants are the app's to update. A peer asking afterwards is declined. |
| `workspace.files.share(scope, hash)`, `unshare(scope, hash)`, `shared(scope)` | Grant another person's device address, or a group space, access to one hash. The grant lives in the personal space (`workspace.share.<scope>`), so it survives restarts, reaches this person's other devices (any of them that holds the bytes serves them) and is withdrawn everywhere by `unshare`. Linked devices need no grant. The personal space and this device's own address are refused. See [Sharing files beyond your devices](#sharing-files-beyond-your-devices). |
| `workspace.files.requestShared(holder, hash, size, space?)` | Fetch bytes another person shared with this device. Without `space`, asks `holder` over a direct 1:1 session (`fetchAttachment` in the holder's scope). With a group space this device is in, asks a member there, or over a direct session above 1 MiB. The bytes are kept only when they come from `holder` within 15 minutes of asking and hash to `hash`. `asset_saved` (with `peer_id`) or `data_attachment_unavailable` follows. A linked holder without `space` uses `request`. |
| `workspace.createSpace(name)`, `invite(space, peer, timeoutMs?)`, `members(space)`, `removeMember(space, peer)`, `spaces()` | Group spaces for people beyond this person's devices. A group's id (`group:…`) is also its data space, so pass it to `data` calls. `createSpace` writes `SPACE_DOC` (`workspace.space.v1`, map `meta.name`). Only the creator invites and removes. `invite` retries for up to 20 s while the peer's key package arrives over a secure session, so the peer must be in reach. A removed member keeps documents it holds and gets no later edits or files. `spaces()` lists `{ id, name, members }` for every group this device is in, excluding the personal space. |
| `@suite/workspace/bytes` | Portable helpers for every client, including Hermes: `sha256Sync` and `sha256` (WebCrypto when present), `sha256Text`, `matches(bytes, { hash, size })`, `isHash`, `toHex`/`fromHex`, `toBase64`/`fromBase64`, `encodeText`/`decodeText` (identical output with and without TextEncoder), `sniffImage`, `crc32` and `formatSize`. Tested against FIPS 180-2 and NIST vectors in `tests/bytes.test.ts`. Drive, Mail, Slides and Sites re-export them. |
| `workspace.publish(event)` and `workspace.onIntegration(fn)` | In-process handoff using the [versioned contracts](packages/contracts/index.ts). Events are transient. Use source records to rebuild a durable view when a screen opens. The shells open AI for `ai.selection` (see [Shell hand-offs](#messages-between-people-and-closed-apps)). |
| `await pickAsset(workspace, { accept?, title?, signal? })` from `@suite/workspace/pick` | Lets the person choose a Drive file or a photo without leaving your app. Publishes `asset.pick` and resolves with the `Asset` from the matching `asset.picked`, or null on cancel or abort. The web, Mac and iPhone shells answer it with a picker over the open app, which stays mounted. `accept` takes MIME types or patterns such as `image/*`. Rejects with `PickUnavailable` when no host serves picks (tests, bare harnesses) and when the answer is not a valid asset of an accepted type. The bytes may still be on another device: store the reference and fetch from `asset.holder`. `canPickAssets(workspace)` says whether a host is listening. `servePicks`, `answerPick`, `matchesAccept`, `isAsset`, `chooseHolder` and `whereabouts` are the host side and helpers. Tests: `tests/pick.test.ts`, and `node tests/picker.mjs` in Chromium against a running dev server. |
| `listDriveAssets(data, space, net, { accept? })` from `apps/drive/shared/export.ts`, `listPhotoAssets(data, space, net, { accept?, album? })` from `apps/photos/shared/export.ts` | Read-only producer exports, like Contacts' `export.ts`. Current Drive file versions and Photos originals as `Asset`s with their reported `holders`, `claimedHere`, folder or albums. Trashed entries are excluded. Nothing is written or created. `claimedHere` is a holder record, not proof: check the cache before saying "on this device", then use `driveAssetFor` or `photoAssetFor` to set the holder. |
| `notifications`, `ReminderHandoff` from `@suite/notifications` | Local notifications. `schedule({ id, at, title, body?, quietInForeground? })`, `cancel(id)`, `dismiss(id)` (also withdraws it from Notification Center once shown, for alerts that stop being true), `replace(owner, items)` (makes the scheduled set for IDs starting `owner.` exactly `items`, soonest 24), `permission()`, `requestPermission()`, `delivered(id)` and `background`. On iPhone (`native.ts`, picked by Metro through the package's `react-native` field) iOS shows them while the app is in the background or closed. Scheduling asks for permission once when it was never asked. On web and Mac (`index.ts`) they need the page open and show through the Notification API where the host has it (not in WKWebView), and `background` is false. Put the fire time in the ID so a moved item gets a new one. For reminders that already have in-app timers, use `new ReminderHandoff(app, notifications)`. `plan(items)` after loading, `release()` on unmount and `shownByOs(id, at)` before showing a late in-app banner. It is a no-op where `background` is false, so the in-app path never doubles up. Tasks and Calendar use it. Tests: `tests/notifications.test.ts` (fake notifier), `npm run ios:check` (Notifee in the simulator). |
| `await createTestWorkspace()` from `@suite/workspace/testing` | In-memory single-device document fixture for Node tests. Call `await workspace.close()` after a test. The fixture omits networking, conflict resolution, secure storage and real persistence. |
| `await createReplicas(options?)` from `@suite/workspace/replicas` | Real SDK replicas for Node tests: the web binding's WebAssembly engine behind real `Workspace` instances, linked into one personal space over in-memory links. `offline(i)`, `online(i)`, `converge({ prefix, space?, among? })` (documents compare with sorted keys, so key order never matters; `among` compares only some replicas, such as one person's devices), `waitFor(check)`, `settle(ms)`, `restart(i)` with `durable: true`, and `close()`. Options: `count` (default 2), `names`, `durable`, `dir`, `link` (default true), `tickMs`, `timeoutMs`. Node only. |

Example of a shared write from an app that already has a personal space.

```ts
const id = documentId('keep', 'note', noteId);
await workspace.data.mapSet(space, id, 'meta', 'version', { kind: 'int', value: 1 });
await workspace.data.textInsert(space, id, 'body', 0, 'Packing list');
await workspace.data.flush(space, id);
```

Two replicas going offline, editing and reconnecting, with the SDK's own merge.

```ts
const net = await createReplicas({ names: ['mac', 'phone'] });
const [mac, phone] = net.workspaces, space = net.space!;
net.offline(phone);
await mac.data.textInsert(space, id, 'body', 0, 'Mac ');
await mac.data.flush(space, id);
await phone.data.textInsert(space, id, 'body', 0, 'Phone ');
await phone.data.flush(space, id);
net.online(phone);
await net.converge({ prefix: 'keep.' }); // every online replica holds identical documents
await net.close();
```

`converge` never flushes, so a missing flush appears as a timeout listing the differing documents. Edits arrive synchronously over in-memory links, so assert on `converge` or `waitFor` rather than timing. The replicas cover the SDK's merge, replication, linking, attachments and durable restarts. They do not cover Bonjour, WebRTC, the Python and React Native bindings, platform storage or devices. Record which tests use them.

The first file adapter sets an **8 MiB app limit** to bound in-memory transfers. It uses group transfers up to 1 MiB and a direct 1:1 session above that. Establish the direct connection before fetching a large file. The SDK silently ignores a repeat fetch of the same hash in the same scope within 30 s of the previous one, even after it finished, so a **Retry** sooner than that does nothing. Local search currently covers launcher entries. Each app should index its own records as its schema stabilizes.

### Sharing files beyond your devices

A hash names bytes, but knowing it grants nothing. Each device serves its cache to:

- its own linked devices, in the personal space or their direct sessions, unchanged;
- another person's device, over a direct session, for hashes this person granted to that address (`files.share(address, hash)`);
- current members of a group space, in that space (up to 1 MiB) or over a direct session, for hashes this person granted to the space (`files.share(space, hash)`). Membership is checked with the SDK's group roster on every request, so a removed member is declined.

A device stores received bytes only from a linked device, or from a peer it asked for that hash in that scope within the last 15 minutes. The bytes must hash to their name. The SDK also drops blobs nobody asked for. Grants are per device address, so another person's second device is declined until the first one, which fetched the bytes, serves it as a linked holder. Mail sends attachments over its inline limit this way. Sites copies a release into a reader space with `shareRelease` (`apps/sites/shared/share.ts`).

Verified on real SDK replicas in `tests/sharing.test.ts`, `apps/mail/tests/sharing.test.ts` and `apps/sites/tests/share.test.ts`. The Mac Python engine's group and cache methods were exercised with two isolated `engine.py` processes over Bonjour and the LAN. The OPFS and iPhone storage methods and the web and React Native group calls are type-checked only.

### Messages between people and closed apps

- **Routing and closed apps.** Use `workspace.onMessage` rather than parsing every `message_received`. Chat, Mail, Calendar, Contacts and Meet use it with a saved opt-in, so their messages reach a device while they are closed. Their opt-ins are listed in `inboxPolicies` in `@suite/contracts`, and `Workspace.open` saves them before returning, so a device holds these messages even before the app is first opened there. Add an app's durable packet types there to opt it in. The sender's receipts and resends remain the fallback. The workspace also warns through `problem` when the personal space reaches 80% of the SDK's 1024-document ceiling, and again when it is full. `tests/inbox.test.ts` covers this on real replicas.
- **No background handlers.** App code runs only while the app is mounted. A registered background handler would need the host to load every app's module at startup (the clients load app screens only through their build-time registry). It would also run a second copy of the app's delivery logic beside the mounted one, and the iPhone suspends JavaScript in the background anyway. The inbox holds what arrives, and each app acts on it when it opens.
- **Shell hand-offs.** The shells run the few cross-app paths that must work while the consumer is closed. The logic is in `clients/shared`, shared by web, Mac and iPhone. `routeIntegration` (`handoffs.ts`) handles `ai.selection` from Keep or Docs. It holds the selection with `holdSelection` (`apps/ai/shared/handoff.ts`) and opens AI, unless AI is already open. `RingWatcher` (`rings.ts`) shows an incoming-call banner for `meet.ring` while Meet is not on screen and posts it as a notification on iPhone. It reads through `onEvent`, so the inbox still holds the ring for Meet. Add another route to `routeIntegration` rather than to one shell. `tests/shell.test.ts` covers the logic, `apps/meet/tests/sync.test.ts` covers the ring path on real replicas, and `node tests/handoffs.mjs` covers both in Chromium against a running dev server.
- **Live links.** `nearby` is the closest signal to "a live session is up". On the web and in the replicas, `neighbor_discovered` and `neighbor_lost` track a link that proved its address (checked on replicas). On the iPhone and Mac bindings, the same events also fire for Bluetooth sightings and for messages arriving over other transports. The SDK has no cross-platform "session up" event. `secure_session_established` fires once, when a 1:1 MLS session is first created. It does not fire again on reconnect or after a restart. No event reports that a session ended, and `secure_session_failed` does not mean the session is gone. An ephemeral send is the exact test: it throws at once without a live direct link and a confirmed session, and queues nothing.
- **Cold contact.** A 1:1 session with someone who is not a linked device works by default on all three clients. Discovery exchanges key packages automatically (`auto_key_exchange`, on by default in the web and React Native SDKs, and set explicitly in `clients/macos/engine.py`). The SDK's `coldContact` option only publishes key packages to Nostr relays over the internet. The suite leaves it off because no client enables Nostr. The `coldContact: true` in `replicas.ts` has no effect there because Nostr is off. Strangers therefore need a direct link: the same Wi-Fi, the same browser origin, or a WebRTC dial code.

## Verify the browser and phone

1. Open the production preview on Mac once while the server runs. Wait for the service worker to finish caching. Use a normal browser profile with persistent storage.
2. Launch the bundled iPhone client on the same Wi-Fi. Grant Local Network access and keep it in the foreground. Disable cellular and disconnect the router's internet uplink. The devices still need to reach each other locally.
3. On iPhone choose **Devices → Show dial code**. On Mac choose **Devices → Scan iPhone code**. Allow camera access. This establishes a local transport.
4. On Mac choose **Create link code**. On iPhone choose **Scan Mac code**. Wait for both rosters to agree. Do this only for initial membership. Keep live codes out of screenshots and logs.
5. Go home on both. Enter a line in **Shared pad**, save on Mac and check iPhone. Change it on the phone, save and check Mac. The pad uses explicit saves and protects an open draft when a peer changes its base text. Save drafts before navigating away.
6. Relaunch, check the saved text, reopen the iPhone listener and dial again. Verify the same membership still works. Disconnects can require a fresh dial code.

For a browser-only check, open two profiles on one origin. In the first, create and copy a link code. In the second, choose **Devices → Join an existing workspace** and paste it. Tabs use the SDK's BroadcastChannel transport. The automated browser tests cover this path and a real small attachment exchange. A simulator launch verifies the native build and initialization. Neither test validates a physical iPhone's camera or Wi-Fi link.
