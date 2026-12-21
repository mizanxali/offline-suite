# Offline Suite

**17 productivity apps for macOS, iPhone, Android and the web that work with no internet.**

Offline Suite is a local-first productivity suite built on the [Offline Protocol SDK](../offline-protocol-sdk/README.md). Your devices talk to each other directly over local Wi-Fi, with no server in between. Take a picture on the phone and open it on the Mac. Submit a form and watch a spreadsheet change. Disconnect the devices from each other, edit the same document on both, then bring them back together and see both edits survive.

Every app runs in the native Mac app, in the phone app (one React Native client for iPhone and Android) and in a browser. Each one is tested against the real SDK engine with simulated devices going offline, editing and reconnecting. Keep and Docs have also been run on a MacBook and a physical iPhone, and all 17 apps have been run between a MacBook and a physical Android phone. The checks on real devices that are still to run are listed under [Open work](#open-work).

[Apps](#apps) · [Screenshots](#screenshots) · [Getting started](#getting-started) · [Architecture](#architecture) · [Sync rules](#sync-rules) · [Testing](#testing) · [Repository layout](#repository-layout) · [Developer guide](DEVELOPMENT.md) · [Open work](#open-work)

## Apps

| App | What it does | Familiar from |
| --- | --- | --- |
| [Keep](apps/keep/README.md) | Notes and checklists with pins, colors, labels, archive and trash | Google Keep |
| [Tasks](apps/tasks/README.md) | Task lists with subtasks, due dates in their own time zone and reminders on each device | Google Tasks |
| [Chat](apps/chat/README.md) | Encrypted direct and group conversations with replies, typing indicators and read receipts | Google Chat |
| [Contacts](apps/contacts/README.md) | An address book with field-level merges, card sharing and a contact picker for other apps | Google Contacts |
| [Calendar](apps/calendar/README.md) | Day and month views, time zones, invitations, RSVPs and local reminders | Google Calendar |
| [Forms](apps/forms/README.md) | Versioned surveys with one stored response per submission and live charts | Google Forms |
| [Docs](apps/docs/README.md) | A collaborative plain-text editor that merges edits made while apart | Google Docs |
| [Drive](apps/drive/README.md) | Folders and files with previews, version history and per-file availability | Google Drive |
| [Photos](apps/photos/README.md) | Camera capture and import, a gallery, albums, thumbnails and originals on demand | Google Photos |
| [Sheets](apps/sheets/README.md) | A grid with formulas, charts and a live table of form responses | Google Sheets |
| [Slides](apps/slides/README.md) | Decks with a full-screen presenter and a phone remote | Google Slides |
| [Canvas](apps/canvas/README.md) | A shared whiteboard with live stroke previews and sticky notes | Google Drawings |
| [Mail](apps/mail/README.md) | Letters between devices with an outbox, threads and attachments | Gmail |
| [Sites](apps/sites/README.md) | A small wiki with versioned publishing and read-only sharing | Google Sites |
| [Maps](apps/maps/README.md) | A bundled region map with pins, walking routes and live location | Google Maps |
| [Meet](apps/meet/README.md) | One-to-one audio and video calls over the local network | Google Meet |
| [AI](apps/ai/README.md) | Summaries and answers about your notes from Apple's on-device model on the Mac | Gemini |

These are original apps with their own design. The products in the last column only describe familiar workflows.

**Apps work together.** Forms feeds Sheets, Tasks feeds Calendar, Contacts provides the people for Chat, Mail, Meet, Calendar and Sites, Drive and Photos provide files for Slides, Mail and Sites, and Keep and Docs hand selections to AI. See [How the apps work together](#how-the-apps-work-together).

## Screenshots

Every app in the native Mac app and on a Samsung Android phone (Release build, no Metro), taken on 18 December 2026. The data is what the Mac and the phone synced during the device runs, so the same notes, files, pins and tasks appear on both.

| App | macOS | Android |
| --- | --- | --- |
| Workspace | <img src="docs/screenshots/mac/home.png" alt="Workspace on macOS" width="560"> | <img src="docs/screenshots/android/home.png" alt="Workspace on Android" width="180"> |
| [Keep](apps/keep/README.md) | <img src="docs/screenshots/mac/keep.png" alt="Keep on macOS" width="560"> | <img src="docs/screenshots/android/keep.png" alt="Keep on Android" width="180"> |
| [Tasks](apps/tasks/README.md) | <img src="docs/screenshots/mac/tasks.png" alt="Tasks on macOS" width="560"> | <img src="docs/screenshots/android/tasks.png" alt="Tasks on Android" width="180"> |
| [Chat](apps/chat/README.md) | <img src="docs/screenshots/mac/chat.png" alt="Chat on macOS" width="560"> | <img src="docs/screenshots/android/chat.png" alt="Chat on Android" width="180"> |
| [Contacts](apps/contacts/README.md) | <img src="docs/screenshots/mac/contacts.png" alt="Contacts on macOS" width="560"> | <img src="docs/screenshots/android/contacts.png" alt="Contacts on Android" width="180"> |
| [Calendar](apps/calendar/README.md) | <img src="docs/screenshots/mac/calendar.png" alt="Calendar on macOS" width="560"> | <img src="docs/screenshots/android/calendar.png" alt="Calendar on Android" width="180"> |
| [Forms](apps/forms/README.md) | <img src="docs/screenshots/mac/forms.png" alt="Forms on macOS" width="560"> | <img src="docs/screenshots/android/forms.png" alt="Forms on Android" width="180"> |
| [Docs](apps/docs/README.md) | <img src="docs/screenshots/mac/docs.png" alt="Docs on macOS" width="560"> | <img src="docs/screenshots/android/docs.png" alt="Docs on Android" width="180"> |
| [Drive](apps/drive/README.md) | <img src="docs/screenshots/mac/drive.png" alt="Drive on macOS" width="560"> | <img src="docs/screenshots/android/drive.png" alt="Drive on Android" width="180"> |
| [Photos](apps/photos/README.md) | <img src="docs/screenshots/mac/photos.png" alt="Photos on macOS" width="560"> | <img src="docs/screenshots/android/photos.png" alt="Photos on Android" width="180"> |
| [Sheets](apps/sheets/README.md) | <img src="docs/screenshots/mac/sheets.png" alt="Sheets on macOS" width="560"> | <img src="docs/screenshots/android/sheets.png" alt="Sheets on Android" width="180"> |
| [Slides](apps/slides/README.md) | <img src="docs/screenshots/mac/slides.png" alt="Slides on macOS" width="560"> | <img src="docs/screenshots/android/slides.png" alt="Slides on Android" width="180"> |
| [Canvas](apps/canvas/README.md) | <img src="docs/screenshots/mac/canvas.png" alt="Canvas on macOS" width="560"> | <img src="docs/screenshots/android/canvas.png" alt="Canvas on Android" width="180"> |
| [Mail](apps/mail/README.md) | <img src="docs/screenshots/mac/mail.png" alt="Mail on macOS" width="560"> | <img src="docs/screenshots/android/mail.png" alt="Mail on Android" width="180"> |
| [Sites](apps/sites/README.md) | <img src="docs/screenshots/mac/sites.png" alt="Sites on macOS" width="560"> | <img src="docs/screenshots/android/sites.png" alt="Sites on Android" width="180"> |
| [Maps](apps/maps/README.md) | <img src="docs/screenshots/mac/maps.png" alt="Maps on macOS" width="560"> | <img src="docs/screenshots/android/maps.png" alt="Maps on Android" width="180"> |
| [Meet](apps/meet/README.md) | <img src="docs/screenshots/mac/meet.png" alt="Meet on macOS" width="560"> | <img src="docs/screenshots/android/meet.png" alt="Meet on Android" width="180"> |
| [AI](apps/ai/README.md) | <img src="docs/screenshots/mac/ai.png" alt="AI on macOS" width="560"> | <img src="docs/screenshots/android/ai.png" alt="AI on Android" width="180"> |

## What offline means

| Situation | Behavior |
| --- | --- |
| Same Wi-Fi, router disconnected from the internet, cellular off | Both apps run locally. The devices exchange edits, files and messages directly. This is the main setup. |
| Devices completely out of contact | Each device edits its local copy and opens cached files. Changes reconcile after a link returns. Calls and live pointers stop. Files held only by the other device stay unavailable until it is back. |
| Bluetooth only | Not used. The SDK has Bluetooth LE bridges for small edits and messages, but the suite keeps Bluetooth off on the phones, and it starts on the Mac only on request. |

The suite needs no hosted sync backend. The application, fonts, icons and dependencies are bundled or cached in advance. Maps ships with a local region pack, and AI uses the model already on the Mac.

## Getting started

The suite builds against the Offline Protocol SDK checked out next to it:

```text
parent/
├── offline-protocol-sdk/    the SDK
└── offline-g-suite/         this repository
```

You need an Apple Silicon Mac with Xcode, Node with npm 11, Rust and Cargo, `uv`, CocoaPods for the iPhone, and JDK 17 with the Android SDK and NDK for Android. All three clients use the SDK's sources from the sibling checkout, including device-linking APIs that are not in a published release yet. The web client also needs the SDK's generated WebAssembly build, the iPhone needs its generated Swift bridge and `xcframework`, and Android needs its generated Kotlin bindings and `jniLibs`. If they are missing or out of date, follow the SDK's [build instructions](../offline-protocol-sdk/README.md#building-the-sdk).

```sh
npm ci --ignore-scripts      # skips the sibling SDK package's prepare hook
npm run dev                  # the browser client at http://localhost:5173
npm run mac:build && npm run mac   # the native Mac app
npm run ios:pods             # then build clients/mobile/ios/OfflineSuite.xcworkspace in Xcode
npm run android:install      # build the Android release app and install it over adb
```

In a browser, give each tab its own profile, such as `http://localhost:5173/?profile=keep-a`, so two tabs act as two devices. The full list of commands, the Mac, iPhone and Android builds, and the shared API for apps are in the [developer guide](DEVELOPMENT.md).

### Connect two devices

1. **Prepare the devices.** Launch the Mac app (or the browser client) and the phone app on the same Wi-Fi network. Grant Local Network access on the Mac and iPhone, or Nearby devices on Android, and keep the phone app in the foreground.
2. **Find each other.** The Mac app and the phone discover each other automatically over Bonjour (DNS-SD on Android). For a browser, the phone shows a dial code under **Devices → Show dial code**, and the browser scans it to open a WebRTC Direct connection.
3. **Link once.** On the Mac, choose **Devices → Create link code**. On the phone, choose **Devices → Scan Mac code** and scan the one-time QR code (or paste the copied code), which expires in two minutes. Both devices then share one personal space.
4. **Check the result.** Both device lists show the same devices. Save a line in **Shared pad** on one device and it appears on the other. Relaunching the apps does not require linking again.

Link codes control who joins your space. Never share, log or record usable codes. Two spaces created separately cannot be merged later, so create the space once and link every other device to it.

## Architecture

Each client profile runs one persistent SDK instance with its own identity. A person's devices are linked into one personal space, and every app uses that space through a shared workspace service. Each device writes its own brand and model into `workspace.devices.v1` in that space (`workspace.describe`), so the Devices list names linked devices instead of showing only their addresses. A Mac reports its marketing name and chip, an Android phone its maker and model code, a browser its browser and OS. An iPhone reports only "Apple iPhone", because iOS exposes no hardware model without a native module.

```text
MacBook                                            iPhone or Android phone
AppKit + bundled React UI                          React Native
Python SDK + Keychain                              React Native SDK
         │                                                 │
         └──────── Bonjour/DNS-SD discovery and LAN TCP ───┘

Browser (optional) ───── WebRTC Direct ────── phone listener
             Meet adds a separate media connection.
```

| Concern | Implementation |
| --- | --- |
| macOS | A [native app](DEVELOPMENT.md#native-macos) with a Swift host, a bundled Python engine and the React screens. It keeps syncing while its window is closed. |
| Web | A durable browser node in a secure context. The production build precaches the whole app, including the worker and WebAssembly, so it opens offline. Files use the browser's private file system (OPFS). |
| iPhone and Android | One React Native client (`clients/mobile`) with an Xcode project and a Gradle project. The SDK and every app's screen are bundled, so it runs without a development server. It keeps a stable identity, asks for local network access and listens in the foreground. |
| Identity | A personal space for the user's own devices. Collaboration with other people uses direct encrypted sessions or group spaces. |
| Data | A shared TypeScript service wraps the Python, browser and React Native document stores. Every call names its space. |
| Files | Local storage indexed by SHA-256, shared by every app, with holder records so devices know who can serve which bytes. |
| UI | One launcher with consistent navigation and clear states: saved on this device, connecting, waiting for a device, transferring and unavailable. |

### How the apps work together

The producer owns the source records. Consumers read them through a published read-only interface, or keep a derived view they can rebuild, and never write another app's documents. The versioned event types are in [packages/contracts](packages/contracts/index.ts).

| Producer → consumer | Information shared | What the tests check |
| --- | --- | --- |
| Forms → Sheets | Form ID, version, submission ID, question IDs and answers | Delivering one submission twice gives one row |
| Tasks → Calendar | Task ID, title, due date, time zone and completion | Moving the due date gives one updated calendar entry |
| Contacts → Chat, Mail, Meet, Calendar, Sites | Contact ID, display name and chosen device address, plus the card's first email when it has one | Two contacts with the same name stay distinct |
| Drive and Photos → Slides, Mail, Sites | Asset hash, byte length, MIME type, display name and holder | Missing bytes show as missing, then arrive and are verified |
| Keep and Docs → AI | Explicitly selected text, source ID and revision | Changing the source during inference keeps the original revision on the result |

The shell mounts one app at a time, so a consumer asks for a Drive file or a photo with `pickAsset` from `@suite/workspace/pick`, and the shell shows a picker over the open app. The shell also opens AI for Keep's and Docs' selections, and shows an incoming-call banner for Meet while Meet is closed. Messages between people (chat messages, letters, invitations, shared cards and call rings) reach a device even while their app is closed: the workspace holds them and hands them over when the app opens. See the [Shared API](DEVELOPMENT.md#shared-api).

## Sync rules

These are the rules every app follows.

| SDK primitive | Used for | Concurrent behavior |
| --- | --- | --- |
| `text` | Note bodies, paragraphs and drafts | Edits merge at character level |
| `map` | Cell values, properties and task status | Last writer wins per key. Different keys merge independently |
| `list` | Simple ordered entries | Concurrent insertions survive in deterministic order |
| `counter` | Additive totals | Independent increments add together |
| Attachment reference | File content hash and metadata | References replicate. The receiving app requests the bytes |
| Encrypted message | Invitations, letters, chat and call setup | The app owns transcript storage and user-visible delivery state |
| Ephemeral message | Typing, cursors, stroke previews and presentation state | Live only. A missing update is safe to discard |

### Durable records

- Documents have names such as `keep.note.<id>`, `docs.section.<id>` and `forms.response.<id>`. SDK document and collection names allow 1–128 bytes of letters, numbers, dots, underscores and hyphens. Each record includes a schema version.
- Fields that can be edited independently have their own keys. A JSON object stored as one map value is replaced as a unit. Shared prose uses text insert and delete operations.
- Active edits are flushed on a short throttle, around twice a second, and once more when editing stops or the app goes to the background. A successful local flush alone does not prove that a peer received it.
- `removeDoc` is a replicated removal, and `deleteDoc` drops a local copy that peers may refill. A concurrent edit can revive a removed document, so apps either use a trash flag instead or tell the user when a document comes back.
- **Group snapshots over 32 KiB do not replicate**, and a snapshot carries the document's history. Apps split long notes, sheets, canvases and documents into small records. The separate compacted document ceiling is 1 MiB. Apps handle `data_doc_size_warning` and `data_doc_unsyncable`.
- A device accepts at most 1024 document names from peers in one space, shared by every app. Apps keep their document counts bounded, and the workspace warns when a space reaches 80% of the limit.

### Files and live traffic

- Attachment transfers in the personal space are capped at **1 MiB per blob**. Larger files go over a direct 1:1 session. The shared metadata stays in the personal space.
- A device answers file requests only from its own linked devices, or from people and group spaces it explicitly granted access to. Received bytes are verified against their hash before they are stored. Apps show unavailable transfers and offer a retry.
- An asset reference alone cannot open a file while its holder is away. Drive and Photos offer **Keep on this device**, and storage keys are hashes, with names as display text only.
- The SDK's WebRTC Direct channel carries protocol data. Meet adds its own [WebRTC peer connection](https://webrtc.org/getting-started/peer-connections) for camera and microphone [tracks](https://webrtc.org/getting-started/remote-streams).

## Testing

Each app is tested at several levels, and each README says which level covers what:

| Level | What it runs | Command |
| --- | --- | --- |
| Pure logic and in-memory fixture | One simulated device with no networking or merging | `npx tsx --test apps/<slug>/tests/*.test.ts` |
| Real SDK replicas | The SDK's WebAssembly engine behind real workspaces, linked over in-memory links that can go offline, restart and reconnect | Same command |
| Browser | Two Chromium profiles with real browser SDK nodes on the dev server | `node apps/<slug>/tests/browser.mjs` with `npm run dev` running |
| Native | The packaged Mac app, two Mac helpers over the LAN, an iPhone simulator test app and an Android test app on a phone over adb | `npm run mac:smoke`, `npm run mac:test`, `npm run mac:test:ios`, `npm run mac:test:android`, `npm run ios:check` |
| Devices | A MacBook with a physical iPhone or Android phone | By hand, recorded in each app's README |

`npm run typecheck` checks both clients, the shared packages and every app. `npm test` runs the fast shared tests, and `npm run check` adds the browser build and Chromium tests.

The packaged Mac helper has discovered, linked and exchanged text in both directions with an iPhone 17 simulator test client and with an Android test app on a Samsung Galaxy M17 (Android 17), and a two-helper test covers restart and catch-up. In the SDK's own [recorded device-linking run](../offline-protocol-sdk/docs/bridges/web-devices.md#device-linking), a MacBook browser and an iPhone 16 linked in **634 ms**, and a document synced Mac to iPhone in **339 ms** and back in **326 ms**. Those figures come from one SDK run, not from the suite.

The SDK's two-replica merge example runs from the SDK checkout:

```sh
cd ../offline-protocol-sdk
cargo run --locked --offline --package offline-protocol-data --example offline_merge
```

With dependencies cached, it prints `identical: true`, three packing entries and a count of two.

## Repository layout

```text
offline-g-suite/
├── clients/
│   ├── macos/                Swift host, Python engine and macOS adapter
│   ├── web/                  Browser shell and runtime, shared by the Mac app
│   ├── mobile/               React Native shell for iPhone and Android
│   │   ├── ios/              Xcode project
│   │   └── android/          Gradle project
│   └── shared/               Shell logic shared by all three (hand-offs, ring banner)
├── packages/
│   ├── workspace/            SDK lifecycle, linking, events, files, inbox and test harnesses
│   ├── contracts/            Shared types, versioned events and inbox policies
│   ├── notifications/        Local notifications for web, Mac, iPhone and Android
│   └── ui/                   Navigation, tokens, shared components and phone helpers (`@suite/ui/native`)
├── apps/
│   └── <slug>/
│       ├── web/              React screen for macOS and web
│       ├── ios/              React Native screen (iPhone and Android)
│       ├── shared/           Schema, logic and interfaces for other apps
│       ├── tests/            Fixture, replica and browser scenarios
│       └── README.md         What the app does, how it works and how it is tested
├── docs/screenshots/         macOS and Android screenshots of every app, used in this README
└── tests/                    Cross-app and shell tests
```

The clients discover each app's `web/index.tsx` and `ios/index.tsx` at build time (the phone client uses `ios/index.tsx` on both iPhone and Android), so adding an app needs no change to the shells. See [Add an app](DEVELOPMENT.md#add-an-app-without-editing-the-shell).

## SDK references

These links assume the suite and the SDK are sibling directories.

- [Release status and device-linking limits](../offline-protocol-sdk/CHANGELOG.md#unreleased)
- [Data model, durability and replication](../offline-protocol-sdk/docs/data.md) and [attachment API](../offline-protocol-sdk/docs/api-reference.md#attachments)
- [Personal space design](../offline-protocol-sdk/docs/adr/0042-a-personal-space-links-one-users-devices.md) and [device-linking wire protocol](../offline-protocol-sdk/docs/spec/device-linking.md)
- [Web client setup](../offline-protocol-sdk/bindings/web/README.md), [browser bridge behavior](../offline-protocol-sdk/docs/bridges/web.md) and [React Native integration](../offline-protocol-sdk/docs/react-native-integration.md)
- [Browser-to-phone connection example](../offline-protocol-sdk/examples/web-direct/README.md) and [durable device-link test](../offline-protocol-sdk/bindings/web/test/device-link.html)
- [Offline merge example](../offline-protocol-sdk/crates/offline-protocol-data/examples/offline_merge.rs) and [low-latency link design](../offline-protocol-sdk/docs/adr/0040-a-real-time-link-keeps-nothing.md)

## Open work

This section tracks work still to do. It will be removed once it is done.

### Device runs

Every app passes its automated tests, Keep and Docs have run on a MacBook and an iPhone 16, and all 17 apps have run on a MacBook and an Android phone over shared Wi-Fi (results in each app's README). Each app's README ends with an **Open work** list of the checks still to run on real devices. Most need the app's main scenario repeated on an iPhone, and on either phone with the router's internet uplink cut.

### Release checks for each app

- [ ] Run the app's main scenario on a MacBook and an iPhone. Record the SDK revision, client builds, devices and result.
- [ ] Disconnect the router's internet uplink and turn off cellular. Confirm both clients launch and use only local resources.
- [ ] Test changes in both directions. Break the device link, make independent changes and reconnect. Check for loss and duplicates.
- [ ] Restart both clients and verify identity, durable data and downloaded files. Check that live-only state expires.
- [ ] Background and resume the phone app. Show connection loss, reopen the listener and reconnect without adding a duplicate device.
- [ ] Test missing files, oversized records and permission denials relevant to the app, and check that each has a recovery action.
- [ ] Check the integrated flows between apps with real devices.
