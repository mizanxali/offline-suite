# Offline Chat

Direct and group conversations between people, with replies, typing indicators and delivery receipts. Messages are SDK messages: end-to-end encrypted, acknowledged and retried by the engine. Each device keeps its own transcript, keyed by message ID, in a data space that never leaves the device. Typing indicators are ephemeral sends.

**First demo.** A message arrives once, its sender sees delivery, and a lost connection clears the typing indicator, with a separate peer acting as the other person. This passes against the real SDK engine in Node (see [Test results](#test-results)). It has **not** been run in a browser, on the Mac app or on an iPhone.

## Layout

| Path | Contents |
| --- | --- |
| `shared/protocol.ts` | Wire packets (`chat.message`, `chat.receipt`, `chat.typing`, `chat.hello`), `encodePacket`, `parsePacket` validation, address and ID checks |
| `shared/schema.ts` | Local space and document names, stored records, delivery states and their order, Lamport message order, IDs |
| `shared/contacts.ts` | Turning a `contacts.selected` event into a participant, labels that tell apart people with the same name, labelled example records (tests only) |
| `shared/store.ts` | `ChatStore`: transcript, sending, receiving with dedupe, receipts, resends, typing and Contacts names. Framework free, used by both screens and the Node tests |
| `shared/useChat.ts` | React hooks (React only): store lifecycle, selection, per-conversation drafts with typing signals, labels |
| `web/index.tsx`, `web/chat.css` | macOS and web screen: conversation list, thread, new chat with the Contacts picker. CSS is scoped under `.chat-app` |
| `ios/index.tsx` | React Native screen: list, thread and new chat screens with the Contacts picker |
| `tests/helpers.ts` | In-memory bus between fixture workspaces (a model of the SDK, for fast tests) |
| `tests/chat.test.ts` | Pure logic and in-memory fixture tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |
| `tests/browser.mjs` | Two separate browser profiles chatting in Chromium against the dev server (written, **not yet run**, see below) |

## Run

```sh
npm run dev            # shared server; open http://localhost:5173/?profile=chat-a and ?profile=chat-b
npx tsx --test apps/chat/tests/*.test.ts
node apps/chat/tests/browser.mjs            # needs the dev server; SHOTS=/tmp/chat saves screenshots
npm run typecheck
```

**Two people in the browser.** Do **not** link the two profiles: linking makes them the same person. Open Chat in both. Pick someone with **New chat → Choose from Contacts**, or copy profile B's address from **Your chat address** and paste it into **New chat → Message an address** in profile A. B sees the conversation when the first message arrives.

**Controls.** Enter sends, Shift+Enter adds a line, Esc cancels a reply. Hover a message and click the reply arrow to quote it (long-press on iPhone). A red **Retry** (tap the bubble on iPhone) resends a message that failed. The bin icon deletes a conversation from this device only.

## How it works

### Transcript storage

The transcript lives in the data space `chat.local`. The SDK keeps a space whose name is neither a peer address nor a group ID on the device (API reference, "Replicated documents"). So the transcript survives restarts with the SDK's sealed store, and linking devices does not copy chat history, as the brief asks. This was checked on the real engine: the linked phone holds no `chat.local` documents and the personal space holds no `chat.*` documents.

| Document | Collection | Type | Contents |
| --- | --- | --- | --- |
| `chat.conv.<conv>` | `meta` | map | `v` (1), `kind` (`direct`/`group`), `title`, `created`, `updated` (int ms), `example` (bool) |
| | `members` | map | `<address>` → `{name, contactId?}` JSON: a cached label, rebuilt from Contacts |
| `chat.log.<conv>.<n>` | `meta` | map | `v` |
| | `m` | map | `<messageId>` → `{v, from, at, lc, text, re?}` JSON, written once |
| | `out` | map | `<messageId>\|<recipient>` → `{s, t, n, sdk?}`: delivery state, last attempt, attempts and the SDK message ID of the last attempt |
| | `in` | map | `<messageId>` → `delivered` or `read`: the receipt this device sent |

`<conv>` is `d-<peer address>` for a direct conversation and `g-<id>` for a group. A batch holds 100 messages, then `n+1` starts. Every write is flushed before the next one starts, and writes are serialized, so dedupe checks and batch rollover never race.

### Messages, order and dedupe

A message packet carries a stable ID chosen by the sender, the text, the sender's clock (`at`, for display), a Lamport clock (`lc`) and an optional reply ID. A group packet also carries the group ID, title and member list. The sender is always the SDK's authenticated `sender`, never a field in the packet. `parsePacket` accepts only well-formed `{v: 1, app: 'chat'}` packets under 16 KiB with text up to 4000 characters. Other apps' messages (such as Canvas previews) and plain text are ignored.

**Order.** Messages sort by `(lc, at, sender, id)`. A new message takes the highest `lc` seen in the conversation plus one, so a reply sorts after what it answered, even from a device with a slow clock. Both sides compute the same order (tested after offline sends on both sides).

**Dedupe.** The transcript is keyed by message ID. A retry reuses the ID. A copy that arrives again (an SDK duplicate, an app resend or a raw replay) stores nothing, but the receiver sends its receipt again, because the first one may have been lost.

### Delivery states

| State | Meaning | Shown as |
| --- | --- | --- |
| `queued` | Saved and handed to the SDK, which queues it while the peer is away | Clock |
| `sent` | The SDK's `message_delivered`: the peer's **device** acknowledged it | One check |
| `delivered` | A `chat.receipt` from the peer's **Chat**: it is in their transcript | Two checks |
| `read` | A read receipt, sent while the conversation is open and visible | Two blue checks |
| `failed` | The SDK refused or gave up (`message_failed`) before any device acknowledged a copy | Retry |

States only move forward. A failure counts only against the latest attempt and only while the message is still `queued`. A group message shows its least advanced recipient. Hovering shows each recipient's state on the web.

**Messages while Chat is closed.** The launcher mounts Chat only while it is open. Chat reads its packets through the workspace inbox: `workspace.onMessage('chat', …, CHAT_INBOX)` (`shared/protocol.ts`). The workspace saves Chat's opt-in (`inboxPolicies.chat` in `@suite/contracts`) when it opens, so even before Chat is first opened on a device, a `chat.message` or `chat.receipt` that reaches the device while Chat is closed is held there (up to 500 packets and 1 MiB, oldest dropped first) and replayed into the transcript, in arrival order, when Chat opens. The held copy is removed only after the transcript write finishes. A replayed message does not trigger the "their Chat is open" resend. Typing and hello are live only and never held. Chat sees only `{app: 'chat'}` packets, so it no longer parses other apps' messages.

**Why two acknowledgements.** The inbox cannot cover every case. A device where Chat has never been opened has no opt-in, the inbox bound can drop old packets, and a crash can lose a packet in flight. Chat therefore still keeps resending anything without an app receipt:
- at once (at least 1.5 s after the previous attempt) when that peer's Chat sends `chat.hello` (sent ephemerally to known and nearby peers when Chat opens) or a message
- when the peer is rediscovered (`neighbor_discovered`), once its backoff has passed
- on a timer, only to peers in reach, with backoff from 20 s doubling to 10 minutes
- when the user presses Retry

The receiver dedupes, so resends cost bandwidth, never duplicates.

### Typing

`chat.typing {on}` goes out ephemerally at most every 2.5 s while the draft is non-empty, and `on: false` when it empties, on blur, on leaving the conversation, on backgrounding (iPhone) and when Chat closes. The receiver shows the indicator for 6 s after the last signal. It clears it at once on `on: false`, on a message from that person, and on `neighbor_lost` for that peer. After a lost link the sender's throttle resets, so the next keystroke signals again.

### People and Contacts

Contacts owns the cards (`contacts.card.<id>` in the personal space). Chat never writes them. It uses:
- **Picker.** `ContactPicker` from `apps/contacts/web/ContactPicker.tsx` and `apps/contacts/ios/ContactPicker.tsx`, embedded in **New chat** (Choose from Contacts, or Add from Contacts for a group), with `requireAddress` and `publish={false}`. Its `contacts.selected` event gives the contact ID, display name and chosen device address. Chat stores the ID and address, and the name only as a cached label.
- **Reader.** `apps/contacts/shared/export.ts`. When a message arrives from an address Chat does not know, `contactsForAddress` names the sender. When Chat opens, and 300 ms after any `contacts.card.*` change, Chat re-reads all participants with one `listContactChoices` call: by stored contact ID first, then by a card listing the address. A rename in Contacts therefore reaches conversation titles. The cached name stays when the card is gone.
- **Hand-off.** A `contacts.selected` event from `workspace.onIntegration` while Chat is open (for example Contacts' own Message button) opens that conversation.
- **Same names.** Labels append a short address when two participants share a name, so two "Bob Lee"s are separate conversations with different labels. Senders not in Contacts show as `Unknown sender · off1qy…ab12c`.
- **No personal space.** Chat still works. Conversations are device-local anyway. The picker then says to set up the workspace, and addresses can be pasted.

`shared/contacts.ts` keeps three labelled example records (two named "Sam Rivera") for tests. The screens no longer list them.

## Dependencies

No new packages. Web uses `react` and `lucide-react`. iPhone uses `react-native` and `lucide-react-native`, plus `@suite/workspace`, `@suite/ui` and `@suite/contracts`. Chat imports `apps/contacts/shared/export.ts` (read-only) and the two `ContactPicker` components. The tests also import `apps/contacts/shared/contacts.ts` to seed cards the way the Contacts app writes them. No permissions are needed beyond the shell's local network access.

## Test results

Run on 2026-12-18 with suite commit `811f130` (plus uncommitted work from parallel sessions) and SDK checkout `11afca84`. The full set of 18 was run three times in a row with no failures. After the workspace inbox was adopted (integration session A, same day, suite commit `25b52b7` plus uncommitted work), the set is 20 tests: **20/20 pass**.

**Pure logic and in-memory fixture** (`createTestWorkspace` per person, joined by the `Bus` model in `tests/helpers.ts`, with no real networking, encryption or SDK retries. Each fixture peer feeds a real `Inbox` from `@suite/workspace/inbox`): **15/15 pass** in `tests/chat.test.ts`.
- `parsePacket` accepts the four packet types and rejects 21 malformed or foreign packets (Canvas previews, wrong version, bad IDs, empty or 4001-character text, bad clocks, bad groups, oversized).
- Records round-trip. IDs are unique and sort in creation order. Lamport order beats wall clocks. Delivery states only move forward.
- Labels tell apart two people with the same name. Unknown senders show an address. `contacts.selected` events are validated.
- First demo: one copy arrives, `delivered`, then `read` after the receiver opens the conversation.
- Dedupe: every packet delivered three times stores once. With receipts lost, the message stays `sent`. A retry stores nothing new and reaches `delivered`.
- Offline both ways: queued, then delivered on reconnect, with the same order on both sides.
- A message that reached the device while Chat was closed is held by the workspace inbox and stored once when Chat opens. The hello-triggered resend is deduped.
- Alice closes Chat before Bob opens his. Bob's Chat gets the held message, and Alice's inbox holds his receipt until her Chat opens and shows `delivered`.
- A packet lost in transit is resent on the timer after its backoff, and not before.
- Typing shows and is throttled. It expires, and it clears on a message, on a lost link and on an empty draft.
- Restart: 150 messages roll into two batches. The transcript, read state, unread count and names reload, and the Lamport clock continues.
- A picked contact opens a named conversation. Two same-name contacts get separate labelled conversations. A Contacts name replaces a typed one. Example contacts never send.
- Groups: fan-out with per-recipient states. The least advanced recipient is shown. Replies with quotes reach every member.
- Ignored: other apps' packets, plain text, packets from itself and group packets that do not list the receiver.
- Contacts cards seeded with Contacts' `createContact` name an incoming sender (with contact ID). A second card with the same name stays a separate, differently labelled chat. A `saveContact` rename reaches the conversation through `data_changed`.

**Real SDK in Node** (`createReplicas`: the engine's WebAssembly build behind real `Workspace`s, with in-memory links). Three replicas: Alice's Mac and Alice's phone, linked into one personal space, and Bob, a separate person with his own space. **5/5 pass** in `tests/sync.test.ts`.
- **First demo:** Mac → Bob. Bob's `message_received` is `encrypted: true` from Alice's address. Bob stores one copy, the Mac reaches `delivered`, then `read`. Bob's typing shows on the Mac. Cutting Bob's link clears it within 2 s, although its expiry was set to 60 s. After 500 ms there is still one copy. Alice's linked phone holds no chat documents, and none are in the personal space.
- **Offline:** with Bob cut off, two Mac messages and one Bob message stay `queued`. After reconnecting, all three reach `delivered`. Both transcripts hold four messages in the same order.
- **Dedupe:** the same chat packet sent again as two new SDK messages is stored once. With Bob's Chat closed, a message reaches `sent` (device acknowledgement) and stays there. Reopening Bob's Chat replays the held copy and triggers a resend: `delivered`, one copy.
- **Closed apps (workspace inbox, durable):** Bob opened Chat once and closed it. The Mac sends while Bob's Chat is closed, reaches `sent`, then closes its Chat. Bob's device holds the message and keeps it across a restart. Bob's Chat then opens alone, shows the message once and marks it read. Alice's Chat was closed throughout, so her device held both receipts. Her Chat then opens alone and shows `read`, and both inboxes are empty. The two Chats were never open at the same time.
- **Durable restart:** a message queued while Bob is away survives a restart of the Mac. The transcript, states and names reload, and the message is delivered once after reconnecting. Bob restarts with both messages and two unread. Marking them read sends read receipts across both restarts.

**Browser, web client** (`tests/browser.mjs`): **not run.** The shared `npm run dev` server was already running (started by another session) and still shows "This app is planned" for Chat. Its `import.meta.glob` did not pick up `apps/chat/web/index.tsx`, even after re-adding the file and then the whole `web/` directory. This session may not restart the shared server. The script covers: two unlinked profiles, start a chat by address, one copy received from "Unknown sender", Read, typing shown then cleared, a quoted reply, no duplicates, and a reload keeping the transcript.

**Typecheck:** `npm run typecheck` passes for the whole project, with zero errors, at the time of writing.

**Not run:** the browser script (above), the native Mac app (`npm run mac:ui` not run), the iPhone screen on a simulator or device (`ios:registry` not run, so the iPhone screen is only type-checked), Bonjour/TCP between Mac and iPhone, and the internet-disconnected setup. There are no device results.

## Integration needs

- [ ] **Integration session:** restart the shared dev server (or re-glob) so Chat loads, then run `node apps/chat/tests/browser.mjs` and record the result here. Run `npm run mac:ui` and `npm run ios:registry` plus an iOS build, then the first demo between a Mac and an iPhone **that are not linked to each other** (two people), or between a Mac and a second Mac profile.
- [x] **Messages while Chat is closed:** done with `workspace.onMessage` and the workspace inbox (see [Messages while Chat is closed](#delivery-states) and DEVELOPMENT.md, "Messages between people and closed apps"). Held packets live in the device-local space `workspace.local` and survive restarts. Chat receives only `{app: 'chat'}` packets. Resends remain the fallback for a host without the opt-in. Verified with real replicas (`tests/sync.test.ts`, "closed apps") and the root `tests/inbox.test.ts`. Not verified on the browser, Mac or iPhone clients. They share the same SDK document store, so no native code is involved. Background handlers were evaluated and not built (see DEVELOPMENT.md).
- [x] **Cold contact on every client:** no change needed. A 1:1 session with a stranger comes from automatic key exchange on a direct link (`auto_key_exchange`). That is on by default in the browser's `OfflineNode.start` (the same engine as the replicas) and in the iPhone SDK, and set explicitly in `clients/macos/engine.py`. `coldContact` is a Nostr relay option. It has no effect in the replicas and is not needed offline. A stranger must share a direct link: the same Wi-Fi, the same browser origin or a WebRTC dial code. Checked from the SDK source. Not run between two physical devices.
- [x] **Live link status:** investigated. No exposed signal, because the SDK has no reliable cross-platform "session up" event (DEVELOPMENT.md, "Live links"). On the web and in the replicas, `nearby` already means a link that proved its address. On the native bindings it can also include Bluetooth sightings. A failed ephemeral send (the hello) is the exact per-send test.

## Remaining gaps

- No history sync between a person's own devices. Each device has its own transcript, as the brief allows. A message goes to the one device address chosen in Contacts. An explicit **Copy history to my devices** option (exporting `chat.local` records into personal-space documents on request) is not built.
- Groups are fan-out over 1:1 sends. The member list is fixed when the group is created, though members learn others from later packets. There is no add, remove or leave, no rename after creation, and no group key. A large group sends one copy per member.
- No attachments, reactions, edits, deletions for everyone, or message search.
- Deleting a conversation is local. A later resend from the other side recreates it with that message.
- Read receipts are always on. There is no privacy setting.
- Two Chat stores on one workspace at the same time (for example React StrictMode's double mount in development) both handle incoming live messages. A held message goes to only one of them. The transcript dedupes by ID on load, but receipts may be sent twice.
- A device where Chat has never been opened has not opted into the inbox, so a message to it waits for the sender's resend after Chat opens there.
- Time labels use the sender's clock. Order uses Lamport clocks, so a peer with a wrong clock shows an odd time in the right place.
