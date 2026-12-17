# Working on Offline Suite

Start each session in this directory. The [app briefs](README.md#app-briefs) define the first demo for each module. The root owns dependencies, client configuration and the SDK lifecycle.

## Native macOS

Open [Offline Suite.app](clients/macos/build/Offline%20Suite.app) in Finder or run `npm run mac` from the project root. The Apple Silicon development build is signed locally. It runs with its own Python interpreter, SDK and UI assets. No Vite, Metro, web server or external Python installation is needed to **run** the Mac app.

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
| `npm run mac:smoke` | Run the native window against an isolated temporary identity and exercise creation, saving and the link QR |
| `npm run mac:test` | Run two packaged helpers, test LAN discovery, linking, sync, reconnect, persistence, assets and unlinking, then run the native smoke test |
| `npm run mac:test:ios` | Run the packaged helper with a dedicated iPhone simulator test app. The harness supplies the link code locally and removes its test app afterwards |

To build from source, use Xcode with the macOS toolchain, Rust, Cargo, uv, npm and the adjacent SDK checkout. Run `npm ci --ignore-scripts` first. The build uses Python 3.12 in `clients/macos/.venv`. Quit the Mac app before rebuilding. The simulator test also needs iOS pods and the iPhone 17 simulator by default. Override with `SIMULATOR="iPhone 17 Pro" npm run mac:test:ios`. Tests use local network access. They never use the main Mac profile.

## Run the clients

This checkout uses npm workspaces and the adjacent Offline Protocol SDK. Use a recent Node version with npm 11. The local setup has dependencies installed. For a fresh checkout, keep the two repositories side by side and run `npm ci --ignore-scripts` from this directory. The flag avoids running the sibling SDK package's prepare hook.

All three clients use the SDK sources from the sibling checkout, including unreleased APIs. The web client also needs `bindings/web/pkg/offline_protocol_web_bg.wasm` and its generated JS. iOS needs the generated Swift bridge and `bindings/react-native/ios/libs/offline_protocol_uniffi.xcframework`. If missing or out of sync, use the SDK's [build instructions](../offline-protocol-sdk/README.md#building-the-sdk) to generate matching artifacts. The installed npm version string alone does not identify the local SDK revision.

| Command from project root | Purpose |
| --- | --- |
| `npm run dev` | Vite development server, usually http://localhost:5173 |
| `npm run build && npm run preview` | Production browser build with offline cache, usually http://localhost:4173 |
| `npm run ios:pods` | Set up CocoaPods after installing dependencies or changing native modules |
| `npm run ios` | Regenerate the iOS registry and launch via React Native CLI |
| `npm run ios:registry` | Refresh the static Metro imports before an Xcode build |
| `npm run ios:bundle` | Regenerate the registry and produce a standalone JS bundle in `clients/ios/build` |
| `npm run typecheck` | Check both clients, shared packages and module entry points |
| `npm test` | Run the fast shared tests |
| `npm run check` | Type check, run unit tests, build the browser client and test real SDK profiles in Chromium |

Run `npx playwright install chromium` once if the browser binary is missing. Reserve the production build and iOS builds for one integration session at a time. The iOS host adapts the sibling SDK's React Native example, including its Swift scene setup and CocoaPods compatibility fix. Use Xcode with the iOS SDK and CocoaPods installed. Open `clients/ios/ios/OfflineSuite.xcworkspace` for native builds. On a physical iPhone choose a valid signing team and unique bundle identifier. Use Release to run without Metro.

## Add an app without editing the shell

Use a single slug from the [registry](packages/contracts/index.ts), for example `keep`. Create these files under `apps/keep/`.

- `web/index.tsx` default exports the React screen for both macOS and web. Vite discovers the module automatically. Rebuild the Mac app with `npm run mac:ui` to include changes.
- `ios/index.tsx` default exports the React Native screen. The next iOS registry generation picks it up.
- `shared/` contains model code and tests that both screens can use. Keep platform imports in the platform directories.
- `tests/` contains app scenarios. Run TypeScript tests with `npx tsx --test apps/keep/tests/*.test.ts`.
- `README.md` records scope, dependencies, permissions and tested behavior.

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

Web sessions can share one Vite server. Use a distinct, stable browser profile such as `http://localhost:5173/?profile=keep-mac` for each open tab. Profiles are scoped to the origin, including port. The default profile is `default`. Treat a profile as a local workspace name, never as a password or credential. Do not open a second SDK instance from a module.

**First setup** — On Mac, create the workspace once, or choose **Devices → Create link code**. On the phone use **Link a device** to join that workspace. Two independently created spaces cannot be merged.

## Shared API

| API | Contract |
| --- | --- |
| `useWorkspace(workspace)` from `@suite/ui` | Subscribe to address, personal space, device roster, nearby peers, join state and errors. `space` is null before setup. `workspace.snapshot()` reads once. |
| `documentId(appId, kind, id)` from `@suite/contracts` | Produce a validated app-prefixed document name. Use a stable ID per record. |
| `workspace.data` | Shared subset of the real [SDK document methods](packages/workspace/index.ts), including `deleteDoc(space, id)` to drop only the local copy and `listSpaces()`. Pass space explicitly and flush after writes. Use portable values, including number arrays for byte fields. Reading a missing document creates an empty local copy, so list before reading records you did not create. Positions past the end throw. Use one value type per collection name. A flush emits `data_changed` only when it had edits to flush. The SDK has no list insert at a position; order records with `orderBetween` keys in a map. |
| `listDocsByPrefix(data, space, prefix)`, `hasDoc(data, space, id)` from `@suite/workspace` | Sorted document names with a prefix, and an existence check that does not create the document. |
| `readMap(data, space, id, collection)`, `readList(…)` from `@suite/workspace` | A whole map or list in `docJson` form, or `{}`/`[]` when absent. Ints and floats both read as numbers. Use `mapGet` for one typed value. |
| `applyTextEdit(data, space, id, collection, before, after)` from `@suite/workspace` | Applies one character-offset delete and insert. Returns false and writes nothing when the stored text is no longer `before`. Does not flush. |
| `orderBetween(before, after)` from `@suite/workspace` | A string sort key strictly between two keys, or at an end with null. Compare keys with `<` and break ties by record ID, since two offline devices can choose the same key. |
| `workspace.onEvent(fn)` | Receive SDK event objects with snake_case fields, including changes, removals, messages and receipts. Filter by space and application ID or document prefix. Return the unsubscribe function from React effects. |
| `workspace.send(peer, content, ephemeral?)` | Send to a peer address over a secure session. Include a version, app slug and stable ID in your payload. Validate received data. Ephemeral messages require a live link. Apps own transcripts and delivery UI. |
| `workspace.files.put(bytes)` | Save a nonempty Uint8Array in the current personal space. Returns hash, size and holder. Add the display name and MIME type, then store an attachment reference and holder in the document. |
| `workspace.files.read(hash)` | Read a local Uint8Array or null. Each profile has a separate cache. Files use OPFS on web and Application Support on iOS. Raw files do not receive the SDK's document sealing. |
| `workspace.files.request(holder, hash, size)` | Start a fetch from a linked device. Listen for `asset_saved` before reading the cache, or handle `data_attachment_unavailable`. The shared service answers requests only for linked devices in the personal space or their direct sessions. |
| `workspace.publish(event)` and `workspace.onIntegration(fn)` | In-process handoff using the [versioned contracts](packages/contracts/index.ts). Events are transient. Use source records to rebuild a durable view when a screen opens. |
| `await createTestWorkspace()` from `@suite/workspace/testing` | In-memory single-device document fixture for Node tests. Call `await workspace.close()` after a test. The fixture omits networking, conflict resolution, secure storage and real persistence. |
| `await createReplicas(options?)` from `@suite/workspace/replicas` | Real SDK replicas for Node tests: the web binding's WebAssembly engine behind real `Workspace` instances, linked into one personal space over in-memory links. `offline(i)`, `online(i)`, `converge({ prefix })`, `waitFor(check)`, `settle(ms)`, `restart(i)` with `durable: true`, and `close()`. Options: `count` (default 2), `names`, `durable`, `dir`, `link` (default true), `tickMs`, `timeoutMs`. Node only. |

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

The first file adapter sets an **8 MiB app limit** to bound in-memory transfers. It uses group transfers up to 1 MiB and a direct 1:1 session above that. Establish the direct connection before fetching a large file. External recipients and shared group access require an explicit sharing policy. Local search currently covers launcher entries. Each app should index its own records as its schema stabilizes.

## Verify the browser and phone

1. Open the production preview on Mac once while the server runs. Wait for the service worker to finish caching. Use a normal browser profile with persistent storage.
2. Launch the bundled iPhone client on the same Wi-Fi. Grant Local Network access and keep it in the foreground. Disable cellular and disconnect the router's internet uplink. The devices still need to reach each other locally.
3. On iPhone choose **Devices → Show dial code**. On Mac choose **Devices → Scan iPhone code**. Allow camera access. This establishes a local transport.
4. On Mac choose **Create link code**. On iPhone choose **Scan Mac code**. Wait for both rosters to agree. Do this only for initial membership. Keep live codes out of screenshots and logs.
5. Go home on both. Enter a line in **Shared pad**, save on Mac and check iPhone. Change it on the phone, save and check Mac. The pad uses explicit saves and protects an open draft when a peer changes its base text. Save drafts before navigating away.
6. Relaunch, check the saved text, reopen the iPhone listener and dial again. Verify the same membership still works. Disconnects can require a fresh dial code.

For a browser-only check, open two profiles on one origin. In the first, create and copy a link code. In the second, choose **Devices → Join an existing workspace** and paste it. Tabs use the SDK's BroadcastChannel transport. The automated browser tests cover this path and a real small attachment exchange. A simulator launch verifies the native build and initialization. Neither test validates a physical iPhone's camera or Wi-Fi link.
