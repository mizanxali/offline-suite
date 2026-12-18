# Offline Chat

Direct and group conversations between people, with replies, typing indicators and delivery receipts. Messages are SDK messages: end-to-end encrypted, acknowledged and retried by the engine. Each device keeps its own transcript, keyed by message ID, in a data space that never leaves the device. Typing indicators are ephemeral sends.

For example, a message reaches the other person exactly once, its sender sees it delivered and then read, and a lost connection clears the typing indicator straight away.

## Features

- Direct conversations and groups, started from [Offline Contacts](../contacts/README.md) or by pasting someone's chat address.
- Quoted replies, typing indicators, and delivery states from queued to read.
- Messages sent while the other person is away are queued and delivered once when they come back in reach.
- Messages that arrive while Chat is closed are held on the device and shown when Chat opens.
- Names come from Contacts and follow renames. People who share a name get distinct labels.

## Try it

```sh
npm run dev            # open http://localhost:5173/?profile=chat-a and ?profile=chat-b
```

**Two people in one browser.** Do **not** link the two profiles: linking makes them the same person. Open Chat in both. Pick someone with **New chat → Choose from Contacts**, or copy profile B's address from **Your chat address** and paste it into **New chat → Message an address** in profile A. B sees the conversation when the first message arrives.

**Controls.** Enter sends, Shift+Enter adds a line, Esc cancels a reply. Hover a message and click the reply arrow to quote it (long-press on iPhone). A red **Retry** (tap the bubble on iPhone) resends a message that failed. The bin icon deletes a conversation from this device only.

## Code layout

| Path | Contents |
| --- | --- |
| `shared/protocol.ts` | Wire packets (`chat.message`, `chat.receipt`, `chat.typing`, `chat.hello`), `encodePacket`, `parsePacket` validation, address and ID checks, the inbox policy |
| `shared/schema.ts` | Local space and document names, stored records, delivery states and their order, Lamport message order, IDs |
| `shared/contacts.ts` | Turning a `contacts.selected` event into a participant, labels that tell apart people with the same name, labelled example records (tests only) |
| `shared/store.ts` | `ChatStore`: transcript, sending, receiving with dedupe, receipts, resends, typing and Contacts names. Framework free, used by both screens and the Node tests |
| `shared/useChat.ts` | React hooks (React only): store lifecycle, selection, per-conversation drafts with typing signals, labels |
| `web/index.tsx`, `web/chat.css` | macOS and web screen: conversation list, thread, new chat with the Contacts picker. CSS is scoped under `.chat-app` |
| `ios/index.tsx` | React Native screen: list, thread and new chat screens with the Contacts picker |
| `tests/helpers.ts` | In-memory bus between fixture workspaces (a model of the SDK, for fast tests) |
| `tests/chat.test.ts` | Pure logic and in-memory fixture tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |
| `tests/browser.mjs` | Two separate browser profiles chatting in Chromium against the dev server |

## How it works

### Transcript storage

The transcript lives in the data space `chat.local`. The SDK keeps a space whose name is neither a peer address nor a group ID on the device, so the transcript survives restarts in the SDK's sealed store, and linking devices does not copy chat history. On the real engine, a linked phone holds no `chat.local` documents and the personal space holds no `chat.*` documents.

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

A message packet carries a stable ID chosen by the sender, the text, the sender's clock (`at`, for display), a Lamport clock (`lc`) and an optional reply ID. A group packet also carries the group ID, title and member list. The sender is always the SDK's authenticated `sender`, never a field in the packet. `parsePacket` accepts only well-formed `{v: 1, app: 'chat'}` packets under 16 KiB with text up to 4000 characters.

**Order.** Messages sort by `(lc, at, sender, id)`. A new message takes the highest `lc` seen in the conversation plus one, so a reply sorts after what it answered, even from a device with a slow clock. Both sides compute the same order.

**Dedupe.** The transcript is keyed by message ID, and a retry reuses the ID. A copy that arrives again (an SDK duplicate, an app resend or a raw replay) stores nothing, but the receiver sends its receipt again, because the first one may have been lost.

### Delivery states

| State | Meaning | Shown as |
| --- | --- | --- |
| `queued` | Saved and handed to the SDK, which queues it while the peer is away | Clock |
| `sent` | The SDK's `message_delivered`: the peer's **device** acknowledged it | One check |
| `delivered` | A `chat.receipt` from the peer's **Chat**: it is in their transcript | Two checks |
| `read` | A read receipt, sent while the conversation is open and visible | Two blue checks |
| `failed` | The SDK refused or gave up (`message_failed`) before any device acknowledged a copy | Retry |

States only move forward. A failure counts only against the latest attempt and only while the message is still `queued`. A group message shows its least advanced recipient. Hovering shows each recipient's state on the web.

**Messages while Chat is closed.** The launcher mounts Chat only while it is open. Chat reads its packets through the workspace inbox with `workspace.onMessage('chat', …, CHAT_INBOX)`. The workspace saves Chat's opt-in (`inboxPolicies.chat` in `@suite/contracts`) when it starts, so even before Chat is first opened on a device, a `chat.message` or `chat.receipt` that arrives while Chat is closed is held (up to 500 packets and 1 MiB, oldest dropped first) and replayed into the transcript, in arrival order, when Chat opens. The held copy is removed only after the transcript write finishes. Typing and hello packets are live only and never held.

**Why two acknowledgements.** The inbox bound can drop old packets, and a crash can lose a packet in flight, so Chat keeps resending anything without an app receipt:

- at once (at least 1.5 s after the previous attempt) when that peer's Chat sends `chat.hello` (sent ephemerally to known and nearby peers when Chat opens) or a message
- when the peer is rediscovered (`neighbor_discovered`), once its backoff has passed
- on a timer, only to peers in reach, with backoff from 20 s doubling to 10 minutes
- when the user presses Retry

The receiver dedupes, so resends cost bandwidth, never duplicates.

**Reaching strangers.** A 1:1 session with someone who is not a linked device comes from the SDK's automatic key exchange on a direct link, which is on in every client. The two people need a direct link: the same Wi-Fi, the same browser origin or a WebRTC dial code. No internet relay is used.

### Typing

`chat.typing {on}` goes out ephemerally at most every 2.5 s while the draft is non-empty, and `on: false` when it empties, on blur, on leaving the conversation, on backgrounding (iPhone) and when Chat closes. The receiver shows the indicator for 6 s after the last signal. It clears it at once on `on: false`, on a message from that person, and on `neighbor_lost` for that peer. After a lost link the sender's throttle resets, so the next keystroke signals again.

### People and Contacts

Contacts owns the cards (`contacts.card.<id>` in the personal space), and Chat never writes them. It uses:

- **Picker.** `ContactPicker` from `apps/contacts/web/ContactPicker.tsx` and `apps/contacts/ios/ContactPicker.tsx`, embedded in **New chat** with `requireAddress` and `publish={false}`. Its `contacts.selected` event gives the contact ID, display name and chosen device address. Chat stores the ID and address, and the name only as a cached label.
- **Reader.** `apps/contacts/shared/export.ts`. When a message arrives from an address Chat does not know, `contactsForAddress` names the sender. When Chat opens, and 300 ms after any `contacts.card.*` change, Chat re-reads all participants with one `listContactChoices` call: by stored contact ID first, then by a card listing the address. A rename in Contacts therefore reaches conversation titles. The cached name stays when the card is gone.
- **Hand-off.** A `contacts.selected` event while Chat is open (for example Contacts' own Message button) opens that conversation.
- **Same names.** Labels append a short address when two participants share a name, so two "Bob Lee"s are separate conversations with different labels. Senders not in Contacts show as `Unknown sender · off1qy…ab12c`.
- **No personal space.** Chat still works, since conversations are device-local. The picker then says to set up the workspace, and addresses can be pasted.

## Dependencies and permissions

No extra packages. Web uses `react` and `lucide-react`. iPhone uses `react-native` and `lucide-react-native`, plus `@suite/workspace`, `@suite/ui` and `@suite/contracts`. Chat imports `apps/contacts/shared/export.ts` (read-only) and the two `ContactPicker` components. The tests also import `apps/contacts/shared/contacts.ts` to seed cards the way Contacts writes them. No permissions are needed beyond the shell's local network access.

## Known limitations

- No history sync between a person's own devices. Each device has its own transcript, and a message goes to the one device address chosen in Contacts. A **Copy history to my devices** option is not built.
- Groups are fan-out over 1:1 sends. The member list is fixed when the group is created, though members learn others from later packets. There is no add, remove or leave, no rename after creation and no group key. A large group sends one copy per member.
- No attachments, reactions, edits, deletion for everyone or message search.
- Deleting a conversation is local. A later resend from the other side recreates it with that message.
- Read receipts are always on.
- Two Chat stores on one workspace at the same time (for example React StrictMode's double mount in development) both handle incoming live messages. The transcript dedupes by ID on load, but receipts may be sent twice.
- Time labels use the sender's clock. Order uses Lamport clocks, so a peer with a wrong clock shows an odd time in the right place.

## Tests

```sh
npx tsx --test apps/chat/tests/*.test.ts
node apps/chat/tests/browser.mjs            # needs npm run dev; SHOTS=/tmp/chat saves screenshots
npm run typecheck
```

**Pure logic and in-memory fixture** (`tests/chat.test.ts`, one fixture workspace per person joined by the `Bus` model in `tests/helpers.ts`, each feeding a real `Inbox`):

- `parsePacket` accepts the four packet types and rejects 21 malformed or foreign packets.
- Records round-trip, IDs sort in creation order, Lamport order beats wall clocks, and delivery states only move forward.
- One copy arrives, reaches `delivered`, then `read` after the receiver opens the conversation.
- Every packet delivered three times stores once. With receipts lost, a retry stores nothing new and reaches `delivered`.
- Offline in both directions: queued, then delivered on reconnect, in the same order on both sides.
- Messages and receipts that arrive while Chat is closed are held by the inbox and stored once when it opens.
- A packet lost in transit is resent on the timer after its backoff, and not before.
- Typing shows, is throttled, expires and clears on a message, a lost link and an empty draft.
- 150 messages roll into two batches and reload after a restart with read state, unread count and names, and the Lamport clock continues.
- Contacts: picked contacts, same-name contacts, renames through `data_changed`, and unknown senders.
- Groups: fan-out with per-recipient states, and quoted replies reaching every member.
- Other apps' packets, plain text, packets from itself and group packets that do not list the receiver are ignored.

**Real SDK in Node** (`tests/sync.test.ts`, three replicas: Alice's Mac and phone linked into one personal space, and Bob with his own space):

- Mac → Bob: Bob's message is encrypted and from Alice's address, stored once, and the Mac reaches `delivered`, then `read`. Bob's typing shows on the Mac, and cutting Bob's link clears it within 2 s. Alice's linked phone holds no chat documents.
- With Bob cut off, messages from both sides stay `queued`, then all reach `delivered`, in the same order on both sides.
- The same packet sent as two new SDK messages is stored once.
- With both Chats closed at different times, the workspace inbox holds the message on Bob's device across a restart and holds Bob's receipts on Alice's, and each Chat shows the right state when it opens alone.
- A message queued while Bob is away survives a restart of the Mac and is delivered once on reconnect. Read receipts work across restarts.

The browser script covers two unlinked profiles, starting a chat by address, one copy received from "Unknown sender", read state, typing shown then cleared, a quoted reply, no duplicates, and a reload keeping the transcript.

**MacBook and Android phone** (Mac app and the Android release build on a Samsung Galaxy M17, Android 17, linked over shared Wi-Fi with DNS-SD/TCP, SDK `11afca84`, 2026-12-18). The router kept its internet uplink. Separations turned the phone's Wi-Fi off:

- **Sync:** messages went both ways between the linked Mac and phone, with *Delivered* and then *Read*. These are one person's devices, not two people.
- **Offline queue:** with the phone's Wi-Fi off, a Mac message showed *Waiting to send*. It arrived about 6 s after Wi-Fi returned.

### UI verification

With `npm run dev` running, use `node tests/ui.mjs` from the repository root. The Chromium check passed with a fresh browser SDK profile at 320, 375, 768, 1024 and 1280 px. It checks the opening screen for horizontal overflow. The visual review covered the conversation list and thread pane.

The app suite passed 20 tests on the final run. Typecheck passed. The UI uses the existing Lucide packages. Verify the updated native screens on iPhone and Android and in the packaged Mac client before release.

## Open work

This section tracks checks still to run. It will be removed once they are done.

- [ ] Run `node apps/chat/tests/browser.mjs` against `npm run dev` and record the result.
- [ ] Chat between two people's devices: a Mac and an iPhone **that are not linked to each other**, or a Mac and a second Mac profile. Check delivery, receipts, typing, an offline queue and a restart.
- [ ] Check that messages reach a closed Chat on the Mac and iPhone clients, as they do on the replicas.
