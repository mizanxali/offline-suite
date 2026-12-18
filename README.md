# OFFLINE SUITE

**17 apps. One MacBook. One iPhone. No internet required for the demo.**

Build a local-first productivity suite with the [Offline Protocol SDK](../offline-protocol-sdk/README.md). Take a picture on the phone and open it on the Mac. Submit a form and watch a spreadsheet change. Disconnect the devices from each other, edit the same document on both, then bring them back together and see both edits survive.

**Status** — The macOS, web and iPhone shells, shared SDK service, device manager, file cache and shared pad are in place. All 17 app modules are planned. The SDK lives in the sibling directory `../offline-protocol-sdk`.

**[Start developing an app](DEVELOPMENT.md)** · Run `npm run mac` for the built desktop app or `npm run dev` for the browser. Each app session owns `apps/<slug>/` and receives a shared workspace instance from the launcher.

[App briefs](#app-briefs) · [Parallel development](#parallel-development) · [Architecture](#architecture) · [Sync rules](#sync-rules) · [Test plan](#test-plan) · [Launch video](#launch-video) · [SDK references](#sdk-references)

## What offline means

| Situation | Expected behavior |
| --- | --- |
| Same Wi-Fi, router disconnected from the internet, cellular off | Both apps run locally. The devices exchange edits, files and messages directly. This is the primary demo setup. |
| Devices completely out of contact | Each device can edit its local copy and open cached files. Changes reconcile after a link returns. Calls and live pointers stop. Files held only by the other device stay unavailable. |
| Bluetooth only | A separate experiment for small edits and messages with compatible BLE bridges. Test discovery and throughput on the target hardware before advertising it. |

The suite needs no hosted sync backend for the primary demo. Bundle or cache the application, fonts, icons and dependencies in advance. Maps needs a local region pack and AI needs a local model. Use original branding and interfaces. Google products below describe familiar workflows.

## App briefs

Each row is one development session. Use the slug as the directory name under `apps/` and as the prefix for the app's documents. Effort estimates cover the first working two-device demo.

| App | Google parallel | Slug | Effort | First demo |
| --- | --- | --- | --- | --- |
| [Keep](#01-offline-keep) | Keep | `keep` | Low | Tick a checklist item on the phone |
| [Tasks](#02-offline-tasks) | Tasks | `tasks` | Low | Complete a task created on the Mac |
| [Chat](#03-offline-chat) | Chat | `chat` | Low | Exchange encrypted messages and receipts |
| [Contacts](#04-offline-contacts) | Contacts | `contacts` | Low | Merge edits to two fields on one card |
| [Calendar](#05-offline-calendar) | Calendar | `calendar` | Low | Reschedule an event and see the new time |
| [Forms](#06-offline-forms) | Forms | `forms` | Low | Submit on iPhone and update Sheets |
| [Docs](#07-offline-docs) | Docs | `docs` | Low–medium | Merge text after a network break |
| [Drive](#08-offline-drive) | Drive | `drive` | Medium | Drag in a PDF and open it on iPhone |
| [Photos](#09-offline-photos) | Photos | `photos` | Medium | Photograph the Mac and see the photo on it |
| [Sheets](#10-offline-sheets) | Sheets | `sheets` | Medium | Recalculate a total and redraw a chart |
| [Slides](#11-offline-slides) | Slides | `slides` | Medium | Advance a Mac presentation from iPhone |
| [Canvas](#12-offline-canvas) | Drawings | `canvas` | Medium | Sketch on the phone and reload the drawing on Mac |
| [Mail](#13-offline-mail) | Gmail | `mail` | Medium | Queue a letter and deliver it on reconnect |
| [Sites](#14-offline-sites) | Sites | `sites` | Medium | Publish a local wiki and browse it on iPhone |
| [Maps](#15-offline-maps) | Maps | `maps` | Medium | Drop a pin on a downloaded map |
| [Meet](#16-offline-meet) | Meet | `meet` | High | Make a two-way call over isolated Wi-Fi |
| [AI](#17-offline-ai) | Gemini | `ai` | High | Summarize a synced note on the Mac |

### 01 Offline Keep

Capture short notes, checklists, pinned items, colors and labels. Give each note a document, use collaborative text for its body and key each checklist item's completion by a stable ID. Keep ordering separate from completion.

**Done when** the Mac adds an item while the phone checks a different item offline, then both devices show the new item and the checkmark after reconnecting.

### 02 Offline Tasks

Organize tasks into lists with due dates, subtasks and completion state. Store independently editable fields separately. Let Calendar read due dates from Tasks. Each device schedules its own reminders.

**Done when** a task created on the Mac can be completed on iPhone and remains complete after both apps restart.

### 03 Offline Chat

Build direct and group conversations with delivery states, replies and typing indicators. Use SDK messages for chat and ephemeral sends for typing. Store a local transcript keyed by message ID. Device linking alone does not copy chat history. Design an explicit history sync option if desired.

**Done when** a message arrives once, its sender sees delivery, and a lost connection clears the typing indicator. Use a separate peer profile to demonstrate a conversation between people.

### 04 Offline Contacts

Build a searchable address book with names, phone numbers, email addresses, avatars and optional protocol addresses. Keep separate keys for different fields. Expose a contact picker to Chat, Mail, Meet and Calendar.

**Done when** the Mac changes a name while the phone changes the number offline, and both changes survive. Keep contact data private unless the user explicitly shares a card.

### 05 Offline Calendar

Show day and month views, event details, invitations, RSVPs and local reminders. Preserve the event's time zone and distinguish all-day dates from instants. Store responses per attendee. Send invitations to other people through a peer session.

**Done when** moving an event on iPhone updates the Mac and reschedules the local reminder. Test an RSVP with a separate attendee profile.

### 06 Offline Forms

Create short text, multiple-choice and checkbox questions. Give questions stable IDs. Store every submission under its own ID with the form version so edits to the form leave old answers intelligible. Derive counts from submissions. Expose submissions to Sheets by ID.

**Done when** a phone submits a survey while disconnected and the Mac adds exactly one response and updates the chart after reconnecting twice.

### 07 Offline Docs

Start with a plain-text editor, titles, autosave and a visible connection indicator. Translate insertions and deletions into text operations. Keep cursor positions transient. Split longer documents into ordered sections before snapshots approach the group limit. Add formatting after text convergence works.

**Done when** both devices can type together, separate, edit different parts of the same paragraph and reconnect to identical text containing both contributions. Test emoji and selection positions.

### 08 Offline Drive

Build folders, drag-and-drop import, rename, move, download and preview. Give each entry its own ID, parent ID and metadata. File revisions reference bytes by hash. Show whether a file is local, available from a peer, transferring or unavailable. Keep conflicting binary revisions accessible.

**Done when** a PDF imported on Mac opens on the phone, a rename travels back, and the downloaded PDF still opens with the Mac disconnected. Verify the bytes match. Test a larger file over a direct session separately.

### 09 Offline Photos

Capture or import photos, browse a gallery and organize albums. Sync metadata and small thumbnail references first. Fetch thumbnails automatically when possible and request originals separately. Share storage by content hash with Drive.

**Done when** an iPhone photo of the Mac appears in the Mac gallery, the original downloads on demand and the cached image reopens offline.

### 10 Offline Sheets

Build a grid with editable cells, basic formulas such as SUM and AVERAGE, and a chart. Give each cell its own key within a small sheet region. Evaluate formulas locally with a bounded parser and report cycles. Show a linked Forms table keyed by submission ID.

**Done when** disconnected edits to two cells survive, both devices calculate the same total, and replaying a form submission creates no duplicate row. Two simultaneous writes to one cell resolve to one value.

### 11 Offline Slides

Create a deck with ordered slides, text boxes, image references, presenter notes and a full-screen viewer. Store each slide independently. Send the current slide ID during a presentation so a missed command can be corrected by the next update. Keep presenter notes out of an audience view.

**Done when** an iPhone edits a title, then controls the Mac presentation. Reconnecting the remote restores the current position without replaying old taps.

### 12 Offline Canvas

Draw freehand strokes, shapes and sticky notes on a shared whiteboard. Send sampled previews over ephemeral messages. Persist completed strokes once, keyed by ID, in small batches or tiles. Use canvas coordinates independent of screen size.

**Done when** a stroke appears on the other screen while drawing, then reloads from durable data even if intermediate preview packets were lost.

### 13 Offline Mail

Build an inbox, drafts, threads, sent items, attachments and an outbox for protocol peers. Sync drafts as documents. Give a sent letter an immutable ID and an explicit delivery state. Separate delivery to the recipient from copying history to the sender's own devices.

**Done when** a letter composed out of range is delivered once after reconnecting and can be replied to in the same thread. External email addresses require a separate mail gateway with internet access.

### 14 Offline Sites

Build an editor for a small page tree with headings, links, images and a local preview. Publish a versioned manifest referencing pages and assets. Render safe structured content and retain the previous complete version while assets arrive. Use a separate shared space for other readers.

**Done when** a wiki published on Mac can be opened and navigated on the phone after the Mac disconnects, including an image and a link to another page.

### 15 Offline Maps

Render a preloaded region with saved places, shared pins and route lines. Store annotations separately from the base map. Make live location opt-in, send it transiently and expire stale positions. Calculating new routes offline requires a local routing engine and routing data.

**Done when** both devices open the map without tile requests, a phone pin appears on Mac and the pin survives relaunch. Include attribution for the map data in use.

### 16 Offline Meet

Start with a one-to-one audio call, then add camera video, mute, camera switching and hang-up. Use SDK messages for ringing, accepting, exchanging WebRTC offers, answers and ICE candidates. Use a separate WebRTC media connection for microphone and camera tracks. Give each call an ID and expiry so stale signaling cannot ring later.

**Done when** both devices exchange live audio and video on a Wi-Fi network without internet, can end the call cleanly and release camera and microphone access. First test local media connectivity on the actual Mac and iPhone. Group conferencing is a later milestone.

### 17 Offline AI

Run a downloaded model locally on the Mac first. Let the user select a note or document, request a summary and save it back into the workspace. Sync prompts and completed answers by ID. Label where inference runs. Queue phone requests while the Mac is unreachable. Standalone phone inference needs its own compatible model and runtime.

**Done when** the phone requests a summary of a selected note, the Mac generates it with internet disabled and the phone receives the result. The note remains readable without a model.

## Parallel development

Use one **workspace session** for shared infrastructure and one **app session** per slug. Import the [shared service and test fixture](DEVELOPMENT.md#shared-api) into each module. Use one app directory per session so web, iPhone, domain logic and tests for a feature stay together.

### Layout and ownership

```text
offline-g-suite/
├── README.md
├── clients/
│   ├── macos/                AppKit host, Python engine and macOS adapter
│   ├── web/                  Shared React screens and browser runtime
│   └── ios/                  React Native shell and native permissions
├── packages/
│   ├── workspace/            SDK lifecycle, pairing, events and storage
│   ├── contracts/            Shared types, versioned events and fixtures
│   └── ui/                   Navigation, tokens and shared components
└── apps/
    └── <slug>/
        ├── web/              React screens
        ├── ios/              React Native screens
        ├── shared/           Schema, logic and integration adapter
        ├── tests/            Local and two-replica scenarios
        └── README.md         Run instructions, dependencies and handoff
```

**Workspace session.** Own the root configuration, package manager and lockfile, client shells, shared packages, app registry, native builds and integration tests. Provide a launcher with the 17 slugs above, one connection indicator and a device manager. Implement a minimal two-way text sync before integrating full features. Publish shared interfaces and a test adapter early.

**App sessions.** Create and work in `apps/<slug>/`. Own the module's screens, data model, tests and README. Consume the shared workspace service. Until it exists, use an app-local adapter and label simulated data. Record requested dependencies, permissions and contract changes in the app README for integration. Leave other apps, the SDK checkout, root lockfile and shared configuration to their owners.

**Integration.** A single session wires each module into the launcher and resolves shared dependencies. Keep status and test results in app READMEs so 17 sessions can work without editing this file. Use separate test profiles for simultaneous browser previews. Reserve the physical iPhone and its native build for one integration run at a time.

### Starter prompt for each app session

Replace `<slug>` with a slug from the table. Open the session in this project directory.

```text
Read README.md and DEVELOPMENT.md, especially the <slug> brief, architecture
and sync rules. Build Offline <slug> under apps/<slug>/ for macOS and web
(shared React screens) and React Native iPhone. Use the injected workspace service and AppProps.
Keep any temporary fixture adapter inside your app. Do not start a second SDK
instance or change another session's files. Implement the first demo and test
the relevant offline, reconnect and restart behavior. Document how to run it,
new dependencies, integration needs, tests actually run and remaining gaps in
apps/<slug>/README.md. Distinguish simulated behavior from real device results.
```

### Interfaces between apps

The producer owns the source record. Consumers read it through a shared interface or keep a derived view that can be rebuilt. The initial versioned event types are in [packages/contracts](packages/contracts/index.ts).

| Producer → consumer | Minimum information | Independent test |
| --- | --- | --- |
| Forms → Sheets | Form ID, version, submission ID, question IDs and answers | Deliver one submission twice and expect one row |
| Tasks → Calendar | Task ID, title, due date, time zone and completion | Move the due date and expect one updated calendar entry |
| Contacts → Chat, Mail, Meet, Calendar | Contact ID, display name and selected peer address, plus the card's first email when it has one | Choose between two contacts with the same name |
| Drive and Photos → Docs, Slides, Mail, Sites | Asset hash, byte length, MIME type, display name and holder | Show missing bytes, then receive and verify the asset |
| Keep and Docs → AI | Explicitly selected text, source ID and revision | Change the source during inference and retain the original revision on the result |

Use stable IDs for references. A consumer should never have to write another app's private documents. Keep previews functional with example records until both ends of each integration exist. The shell mounts one app at a time, so a consumer asks for a Drive file or photo with `pickAsset` from `@suite/workspace/pick` (`asset.pick` answered by `asset.picked`). The shell shows a picker over the open app. See [Shared API](DEVELOPMENT.md#shared-api). The shell also opens AI for Keep's and Docs' `ai.selection`, and shows an incoming-call banner for Meet while Meet is closed. See [Messages between people and closed apps](DEVELOPMENT.md#messages-between-people-and-closed-apps).

### Suggested integration order

1. **Workspace + Keep + Docs** — Prove pairing, persistence, editing and reconciliation.
2. **Drive + Photos + Forms + Sheets + Canvas** — Prove file availability, cross-app updates and live previews.
3. **Contacts + Tasks + Calendar + Chat + Mail + Slides + Sites** — Connect personal data, messaging and sharing workflows.
4. **Maps + Meet + AI** — Integrate region packs, media and local inference. Test these dependencies early in their own sessions.

This order is for integration. All app sessions can start independently.

## Architecture

Run one persistent SDK instance per client profile. Each install keeps its own identity. Link the user's devices into one personal space and let each module use that space through a shared service.

```text
MacBook                                            iPhone
AppKit + bundled React UI                          React Native
Python SDK + Keychain                              React Native SDK
         │                                                 │
         └──────── Bonjour discovery and LAN TCP ───────────┘

Browser (optional) ───── WebRTC Direct ────── iPhone listener
             Meet adds a separate media connection.
```

| Shared concern | Proposed implementation |
| --- | --- |
| macOS | [Native desktop app](DEVELOPMENT.md#native-macos) with a bundled Python engine and local React screens. It stays available while its window is closed. |
| Web | Durable browser node in a secure context. Precache a complete app build including the worker and WASM. Use browser-local storage for assets. |
| iPhone | Bundle the app and SDK for a launch without a development server. Keep a stable profile, request local network permission and open the listener in the foreground. |
| Identity | Personal space for the user's own devices. Use separate direct sessions or groups when collaborating with other people. |
| Data | A shared TypeScript service wraps the Python, browser and React Native document stores. Pass the target space explicitly. |
| Files | Local storage indexed by content hash. Keep an inventory of locally available bytes and answer peer requests. |
| Search | Build a local index from records this device holds. The SDK supplies document replication and name filtering. |
| UI | One launcher, consistent navigation and clear states for saved locally, connecting, waiting for a peer, transferring and unavailable. |

### Connect the two devices

The SDK checkout at `11afca84` lists device linking under **Unreleased**. Build matching web and iPhone bindings from a revision that includes it. Verify both sides expose the APIs before using published packages. Use the same application ID on both clients and distinct durable device identities.

1. **Prepare the devices.** Launch the Mac app or cached browser client and bundled iPhone client on the same Wi-Fi network. Keep the iPhone app in the foreground. Disable internet transports and external relays for the demo.
2. **Open a network connection.** The native Mac app and iPhone discover each other automatically over Bonjour. For the browser only, the iPhone calls `openWebrtcDirect()` and shows a dial code. The browser uses `WebRtcCarrier.dial(code)` and waits for the peer identity and secure session. The dial code opens a transport.
3. **Link the user's devices once.** The Mac creates a personal space with `createPersonalSpace()` and shows a one-time QR code from `createDeviceLinkCode()`. The phone scans it and calls `linkDeviceWithCode(code)`. Wait for `device_linked` or handle `device_link_refused`. This link code controls membership.
4. **Check the result.** Confirm that `personalSpaceId()` matches and `listLinkedDevices()` shows both devices. Write and flush a note from each side. Restart the Mac client and check its address, membership and note.
5. **Reconnect when needed.** The Mac app rediscovers the foreground iPhone over Wi-Fi. For browser connections, losing Wi-Fi or backgrounding the iPhone closes its listener. Reopen it and dial again with a fresh code as needed. A saved membership survives a network disconnect.

Never log, commit or publish usable codes. Blur them in recordings. Each linked device can add or remove devices. An unlinked device retains existing local copies. Use test data for the launch.

## Sync rules

| SDK primitive | Use it for | Concurrent behavior |
| --- | --- | --- |
| `text` | Note bodies, paragraphs and drafts | Edits merge at character level |
| `map` | Cell values, properties and task status | Last writer wins per key. Different keys merge independently |
| `list` | Simple ordered entries | Concurrent insertions survive in deterministic order |
| `counter` | Additive totals | Independent increments add together |
| Attachment reference | File content hash and metadata | References replicate. The receiving app requests the bytes |
| Encrypted message | Invitations, letters, chat and call setup | The app owns transcript storage and user-visible delivery state |
| Ephemeral message | Typing, cursors and stroke previews | Live only. A missing update must be safe to discard |

### Durable records

- Use names such as `keep.note.<id>`, `docs.section.<id>` and `forms.response.<id>`. SDK document and collection names permit 1–128 bytes of letters, numbers, dots, underscores and hyphens. Include a schema version in each record.
- Give independently editable fields their own keys. A JSON object stored as one map value gets replaced as a unit. Use text insert/delete operations for shared prose.
- Flush active edits on a short throttle, around twice per second, and once more on editing stop or lifecycle transition. Handle `data_changed` to refresh durable state. A successful local flush alone does not prove peer receipt.
- Use `removeDoc` for a replicated removal and `deleteDoc` to drop a local copy that peers may refill. A concurrent edit can revive a removed document. Handle this explicitly in the UI.
- Personal spaces are groups. **Snapshots over 32 KiB do not replicate in a group** in the referenced checkout. Partition long notes, sheets, canvases and indexes into small records. Test a fresh device joining after substantial edits. The separate compacted document ceiling is 1 MiB. Handle `data_doc_size_warning` and `data_doc_unsyncable`.
- Keep one subscription policy for the whole workspace. If using `setInterest`, coordinate prefix patterns across apps and declare them at startup. Filtering by name does not provide access control.

### Files and live traffic

- Group and personal-space attachment transfers are capped at **1 MiB per blob**. Use `fetchAttachmentFrom` with a known holder for small assets. For larger files, establish a direct 1:1 session and use `fetchAttachment` in that scope. Keep the shared metadata in the personal space.
- On `data_attachment_requested`, answer with `provideAttachment` or `declineAttachment`. Store verified received bytes, surface unavailable transfers and support retry. Set a practical size limit because a received blob is materialized in memory.
- An asset reference alone cannot open a file while its holder is away. Offer an explicit **Keep on this device** action. Use hashes for storage keys and treat names as display text.
- The SDK's WebRTC Direct channel carries protocol data. Meet adds media capture and playback via [WebRTC peer connections](https://webrtc.org/getting-started/peer-connections) and [media tracks](https://webrtc.org/getting-started/remote-streams). The separate low-latency link in the SDK checkout is Rust-only. Use available ephemeral messaging for early pointer and drawing demos.

## Test plan

The packaged macOS helper and a separate iPhone 17 simulator test client discovered each other over Bonjour, linked and exchanged text in both directions. The test passed the code through a temporary simulator file in place of scanning it. A separate two-helper test covered restart and catch-up. Run the [native tests](DEVELOPMENT.md#native-macos) after changes to the bridge.

### Evidence from the SDK

The [recorded device-linking run](../offline-protocol-sdk/docs/bridges/web-devices.md#device-linking) on December 18, 2026 used a durable MacBook Chromium profile and the React Native example on an iPhone 16 over home Wi-Fi. Linking took **634 ms**. A document synced Mac to iPhone in **339 ms** and back in **326 ms**. The browser retained its identity, space and document across restart. These are observations from one SDK run. Measure the suite itself with the internet disconnected before quoting performance publicly.

The SDK's two-replica merge example can be run from this project directory before the suite exists.

```sh
cd ../offline-protocol-sdk
cargo run --locked --offline --package offline-protocol-data --example offline_merge
```

With dependencies cached, expect `identical: true`, three packing entries and a count of two. This checks merge behavior in software. The hardware checks below exercise the actual connection.

### Release checks for each app

- [ ] Run the app's **Done when** scenario from the brief on MacBook and iPhone. Record the SDK revision, client builds, devices and result.
- [ ] Disconnect the router's internet uplink and turn off cellular. Confirm both clients launch and use only local resources.
- [ ] Test changes in both directions where applicable. Break the device link, make independent changes and reconnect. Check for loss and duplicates.
- [ ] Restart both clients and verify identity, durable data and downloaded assets. Check that live-only state expires.
- [ ] Background and resume the iPhone. Show connection loss, reopen the listener and reconnect without adding a duplicate device.
- [ ] Test missing files, oversized records and permission denials relevant to the app. Give the user a recovery action.
- [ ] Check the integrated flow with real peers. Document which tests used fixtures, simulators or physical devices.

## Launch video

Film both screens together. Show the disconnected uplink and disabled cellular data while local Wi-Fi remains on. Use the same example project throughout the video. Record only features that pass their hardware checks.

| Time | Shot |
| --- | --- |
| 0–5 s | Disconnect the router's internet cable and show cellular is off. |
| 5–10 s | Open the suite and link the devices. Obscure codes. |
| 10–17 s | Type a line in Docs on the Mac and watch it arrive on iPhone. |
| 17–23 s | Photograph the Mac with iPhone and show the photo in the Mac gallery. |
| 23–29 s | Drop a PDF into Drive and open the downloaded copy on iPhone. |
| 29–35 s | Check off an item in Keep and show both lists. |
| 35–42 s | Submit a Form and show its Sheets chart change. |
| 42–52 s | Break the local link, edit both copies, reconnect and highlight both edits. Label any time cuts. |
| 52–58 s | Make a local Meet call. If media is still in testing, draw on Canvas instead. |
| 58–60 s | End on the launcher and “Built with Offline Protocol.” |

### Draft launch post

Use once the named apps work on the isolated network. Adjust the list to match the footage.

> I built an OFFLINE SUITE.
>
> Docs, Drive, Sheets, Keep, Photos and Meet on my MacBook and iPhone over Wi-Fi with no internet.
>
> Then I cut Wi-Fi too, edited the same doc on both devices and watched the edits merge when I reconnected.
>
> Built with Offline Protocol.

## SDK references

These links assume the suite and SDK are sibling directories.

- [Release status and device-linking limits](../offline-protocol-sdk/CHANGELOG.md#unreleased)
- [Data model, durability and replication](../offline-protocol-sdk/docs/data.md) and [attachment API](../offline-protocol-sdk/docs/api-reference.md#attachments)
- [Personal space design](../offline-protocol-sdk/docs/adr/0041-a-personal-space-links-one-users-devices.md) and [device-linking wire protocol](../offline-protocol-sdk/docs/spec/device-linking.md)
- [Web client setup](../offline-protocol-sdk/bindings/web/README.md), [browser bridge behavior](../offline-protocol-sdk/docs/bridges/web.md) and [React Native integration](../offline-protocol-sdk/docs/react-native-integration.md)
- [Browser-to-phone connection example](../offline-protocol-sdk/examples/web-direct/README.md) and [durable device-link test](../offline-protocol-sdk/bindings/web/test/device-link.html)
- [Offline merge example](../offline-protocol-sdk/crates/offline-protocol-data/examples/offline_merge.rs) and [low-latency link design](../offline-protocol-sdk/docs/adr/0040-a-real-time-link-keeps-nothing.md)
