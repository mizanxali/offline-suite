# Offline Mail

Letters between Offline Protocol peers: an inbox, an outbox, sent letters, drafts that sync while you type, threads with replies, and attachments from this device, Drive or Photos. Drafts and history live in your personal space, so your linked devices share them. Letters to another person travel as encrypted SDK messages to that person's device, so they land in their own space, never in a shared document. Each sent letter has an immutable ID and a per-recipient delivery state: **Queued → In the outbox → Reached their device → Delivered**, or **Not delivered yet** with a reason and **Retry now**.

For example, Alice writes a letter to Bob on her iPhone while out of range of everyone and presses Send. It waits in the iPhone's outbox. When the iPhone is back in range, the letter is delivered once, Bob's Mail sends a receipt, and the letter shows **Delivered** on Alice's iPhone and Mac. Bob's reply joins the same thread on both of Alice's devices.

Mail works between Offline Protocol device addresses (`off1…`). Sending to external email addresses would need a separate mail gateway with internet access, and is not part of this app.

## Features

- Inbox, outbox, sent letters and drafts, with threads and quoted replies.
- Drafts edited on any of your devices, merged character by character.
- Recipients from Contacts, people you have written to, or a typed device address.
- Delivery states per recipient, with automatic resends and receipts, and exactly one copy stored however many times a letter is resent.
- Letters that arrive while Mail is closed are held on the device and filed when Mail opens.
- Attachments up to 8 MiB each, from a file, Drive or Photos. Small ones travel inside the letter, and larger ones are fetched from the sender's device over a direct session.

## Try it

```sh
npm run dev            # then open http://localhost:5173/?profile=mail-alice and ?profile=mail-bob
```

To try two people in one browser, use two profiles that are **not** linked to each other. Each creates its own workspace. Copy one profile's address from the left column (**Your address on this device**) into the other's letter with **Other → off1… device address**, or add it to a contact card and use **Choose from Contacts**.

## Code layout

| Path | Contents |
| --- | --- |
| `shared/schema.ts` | Document layout, IDs, limits, parsing, delivery state, the wire format with validation, and the inbox policy |
| `shared/store.ts` | Drafts (create, merged text edits, recipients, attachments, discard), send problems, Send, read flags, replies, threads and folders |
| `shared/postman.ts` | The outbox and inbox engine: delivery, receipts, resend policy with `hello` and backoff, and the dedupe of received letters by ID |
| `shared/people.ts` | Recipients from `contacts.selected`, typed addresses and correspondents. Re-reads cards through Contacts' reader. Labelled examples |
| `shared/attachments.ts` | Availability (missing, receiving, verified), fetching and verifying bytes, local import, and the read-only Drive and Photos file list |
| `shared/bytes.ts` | Re-exports the shared `@suite/workspace/bytes` helpers (SHA-256, base64, sizes), plus Mail's display MIME guess |
| `shared/useMail.ts` | React hook for both screens (React only, no DOM or React Native imports) |
| `web/index.tsx`, `web/mail.css` | macOS and web screen. CSS is scoped under `.mail` |
| `ios/index.tsx` | React Native iPhone screen |
| `ios/native.ts` | iPhone Files picker for **Attach file** and Quick Look for opening attachments |
| `tests/model.test.ts` | In-memory fixture and pure logic |
| `tests/sync.test.ts`, `tests/contacts.test.ts` | Real SDK replicas in Node, two people. The Contacts tests use Contacts' own code |
| `tests/helpers.ts` | Two-person replica setup, a postman per device, a send counter, and a converge helper for one person's devices |

## Data model (schema version 1)

Everything is in the person's own personal space. Names come from `documentId('mail', kind, id)`. IDs are time plus random base36 (Hermes has no `crypto.randomUUID`).

```text
mail.draft.<id>        one per draft, edited on any of the person's devices
  map  meta        v, created, edited (int ms), by (address), thread, reply_to, sent (letter ID once sent)
  text subject     collaborative
  text body        collaborative
  map  to          <address> -> display name
  map  to_contact  <address> -> Contacts ID ('' typed by hand, 'example:…' for a labelled example)
  map  att         <hash> -> attachment { hash, size, name, mime }
  map  holders     <hash>@<address> -> int ms
mail.sent.<letterId>   the sender's history copy, written once on Send
  map  meta        v, id, thread, reply_to, from (sending device), from_name, subject, body, sent_at
  map  to / to_contact / att / holders   frozen from the draft
  map  tries, last_try, reached, delivered, error   <recipient address> -> value
mail.inbox.<letterId>  a received letter, written once by the receiving device
  map  meta        v, id, thread, reply_to, from (SDK-authenticated sender), from_name (their claim),
                   subject, body, sent_at, received_at, received_by
  map  to / att / holders
  map  state       read (bool)
mail.profile.v1        map meta: name (shown to people you write to)
```

- **Separate keys.** The read flag, each recipient's tries, receipt and error, each recipient and each attachment have their own keys, so concurrent writes never replace each other. Recipients are keyed by device address and also store the contact ID, so two contacts with one name stay separate.
- **Drafts merge.** Subject and body are SDK text. Each keystroke is applied as an edit from the text the person last saw, rebased onto newer text when another device changed it. Typing flushes on a 500 ms throttle and again on closing the composer, unmounting, or the iPhone leaving the foreground.
- **Send.** Send writes `mail.sent.<new id>` with `meta.id` last, so a reader never shows half a letter. It then marks the draft `sent` and removes it with `removeDoc`. If another device edits the draft at the same moment, the draft comes back, but it is hidden because `sent` is set.
- **Limits.** Body up to 16 KiB of UTF-8 and subject up to 300 characters, so a letter document stays well under the 32 KiB group snapshot limit. A letter has at most 20 recipients and 10 attachments of up to 8 MiB each. Up to **160 KiB** of them travel inside the letter, and the rest by reference. Each problem is shown in plain words before Send is enabled.
- **Reads** check `hasDoc` first, because reading a missing name creates an empty local copy.
- **No personal space.** The web screen offers **Create workspace**. The iPhone screen asks the person to link from Devices.

## Delivery

**Delivery is separate from history.** The sent copy reaches the sender's other devices through the personal space. Only the device that pressed Send (`meta.from`) delivers the letter. The others show its progress, for example "In the outbox, waiting for them to be in reach (sending from your device off1q…)".

Wire format, sent with `workspace.send(address, JSON)` over the SDK's encrypted session:

```text
{ v: 1, app: 'mail', type: 'letter', letter: { id, thread, replyTo, fromName, subject, body, sentAt, to: [{address, name}], attachments: [{hash, size, name, mime, data?(base64)}] } }
{ v: 1, app: 'mail', type: 'receipt', id }
{ v: 1, app: 'mail', type: 'hello' }          ephemeral, "Mail is open here"
```

- **Receiver.** Mail ignores anything the SDK did not decrypt. The sender's address comes from the SDK's authenticated `sender`, never from the payload. Mail checks every field and size and stores `mail.inbox.<id>` **once**. A later copy with the same ID is acknowledged again and changes nothing. A copy from a different device that claims the same ID is ignored and not acknowledged. Attachment bytes count as held only after their length and SHA-256 match. Mail then sends a receipt.
- **Closed Mail.** The postman reads Mail's packets through `workspace.onMessage('mail', …, MAIL_INBOX)`. The workspace saves Mail's opt-in (`inboxPolicies.mail` in `@suite/contracts`) when it starts, so even before Mail is first opened on a device, a `letter` or `receipt` that arrives while Mail is closed is held (up to 100 packets and 4 MiB, oldest dropped first) and filed when Mail opens. The held copy is removed only after the letter is stored. `hello` is live only.
- **Delivered means the receipt arrived.** The SDK's `message_delivered` only proves the recipient's engine got the message. Until Mail's receipt arrives, the state is **Reached their device, waiting for their Mail to confirm**.
- **Resending.** Every copy carries the same letter ID, so duplicates are harmless. The sender resends anything without a receipt:
  - once on Send. The SDK queues it if the recipient is away;
  - **at once when the recipient's Mail shows it is open**. Opening Mail sends an ephemeral `hello` to correspondents and contact-card devices in reach (never every nearby device), and any letter or receipt from that device counts too. These resends are at least 1 s apart;
  - 5 s after the recipient's device reappears (`neighbor_discovered`), giving the SDK's queued copy a chance to land first;
  - otherwise with backoff while the recipient stays in reach: 20 s, doubling to a 10-minute cap;
  - never while the recipient is away. The SDK already holds a copy, and more would fill its 64-message per-peer queue.
- **Restart.** The outbox is the sent document, so it survives a restart. On start, the postman resends what is due and says `hello`.
- **Failure.** An SDK `message_failed` (lifetime, capacity, no answer) is shown in plain words. Mail keeps retrying when the recipient is next in reach, and **Retry now** forces a resend.
- **Replies.** A reply keeps the letter's `thread` and sets `reply_to`. A received letter is answered to the device that sent it. A sent letter is answered to its recipients. The quote is trimmed so half the body limit stays free.

## Contacts (consumer)

Mail reads contacts only through Contacts' published interface and never writes `contacts.*`:

- **Picker.** **Choose from Contacts** embeds `apps/contacts/web/ContactPicker.tsx` on web and macOS and `apps/contacts/ios/ContactPicker.tsx` on iPhone, with `requireAddress` and `publish={false}`. The picker tells apart two cards with the same name. Mail stores the `contacts.selected` contact ID and the chosen device address. It ignores the card's email, because it addresses letters by device.
- **Reader.** `useMail` loads `listContactChoices` from `apps/contacts/shared/export.ts` and reloads it on `contacts.*` changes. Each recipient is re-read by contact ID, so Mail shows the card's current name and the card's own second line. If the card no longer lists the address, the recipient is marked **No longer on this contact card**, and the letter keeps the address it was sent to. A received letter's sender is named from the card or cards that list the sender's device, with "signs as “…”" for the name they claimed. Without a card, the screens say "not in your contacts". The claimed name never selects a card.
- **Other sources.** `contacts.selected` events received while Mail is open (for example a hand-off from the Contacts app) appear under **Chosen in Contacts**, and go straight into an open draft. **Other** offers people you have exchanged letters with, and a typed `off1…` address with a name.
- **Labelled examples.** Two example contacts called "Sam Rivera" and one "Ada Okafor" carry "Example, not a real device". The picker shows them only while no contact card has a device address, and Send refuses them with a message.

## Attachments (Drive and Photos consumer)

- **Choose from Drive/Photos** (web, macOS and iPhone) calls `pickAsset(workspace, { title: 'Attach a file' })` from `@suite/workspace/pick`. The shell opens its Drive and Photos picker over Mail, which stays open with the draft. The chosen `Asset` goes into the draft. Cancel leaves the draft unchanged.
- **Attach file** (the file input on web and macOS, the Files picker on iPhone) and **Example file** store the bytes with `workspace.files.put`, the same hash-addressed cache Drive and Photos use, so identical bytes are stored once. On the iPhone, the size is checked before the file is read and the picker's temporary copy is deleted afterwards. The draft records only the reference (hash, byte length, MIME type, display name) and the holder.
- **Your Drive and Photos files** lists Drive files and Photos originals through their read-only exports, `listDriveAssets` and `listPhotoAssets`. Nothing is written, and the list is never stored. An `asset.selected` event received while Mail is open appears here too.
- **States.** Each attachment shows **On this device · verified**, **Missing here · available from your device …** with **Get it**, **Receiving from …**, or **Missing ·** a reason with **Try again**. Bytes come from a linked holder through `workspace.files.request`. Mail checks length and SHA-256 again before opening or sending. A device that gets the bytes records itself as a holder.
- **Sending.** Send is refused until every attachment is verified on the sending device. Attachments travel inside the letter's encrypted message, in order, while they fit in 160 KiB together (the SDK caps message content at 256 KiB). The rest travel **by reference** (no `data`): the sending device grants each recipient's device address those hashes with `workspace.files.share`. The recipient records the sender's device as the holder and fetches the bytes from it over a direct session (`files.requestShared`). The grant is per device address, so the recipient's other devices fetch from the recipient's device once it holds the bytes.
- **Opening.** The web screen previews images (type sniffed from the bytes, never the name) and downloads other files. The Mac app saves those downloads to `~/Downloads` without overwriting. The iPhone screen previews images inline and opens other files in Quick Look, or in the share sheet when Quick Look cannot show the type.

## Dependencies and permissions

The screens use `react`, `react-native`, `lucide-react` (web) and `lucide-react-native` (iPhone), and on the iPhone `react-native-fs`, `@react-native-documents/picker` 12.1.0 and `@react-native-documents/viewer` 4.1.0 (both offline), plus `@suite/workspace`, `@suite/ui` and `@suite/contracts`. Mail imports Contacts' published files `apps/contacts/shared/export.ts` (with its `schema.ts`), `web/ContactPicker.tsx` and `ios/ContactPicker.tsx`. The tests also import `apps/contacts/shared/contacts.ts` to create cards. No runtime permissions are needed.

## Known limitations

- Only the sending device delivers. If that device stays away, the person's other devices cannot take over the outbox.
- Replies go to the device that sent the letter, not to every device of that person. Contact cards can list several devices, but Mail picks one address per recipient.
- Letters to several people are fanned out one by one. There is no reply-all list beyond the original recipients.
- No search, labels, archive, deletion of letters, removal of attachments from received letters, or forwarding.
- A grant for a by-reference attachment stays while the sent letter exists. There is no revoking.
- **Choose from Drive/Photos** and **Your Drive and Photos files** overlap and could be folded into one action.
- Received letters stay in the personal space and sync to the person's devices, unlike Chat's device-local transcript. History follows the person, but every letter and draft is one document toward the space's 1024-document ceiling, and removed drafts keep their names. `documentBudget(data, space)` from `@suite/workspace` reports Mail's count (`byApp.mail`). Heavy use would need older letters bucketed into fewer documents.

## Tests

```sh
npx tsx --test apps/mail/tests/*.test.ts
npm run typecheck
```

**In-memory fixture and pure logic** (`tests/model.test.ts`, plus one pure test in `tests/contacts.test.ts`): the wire format and every limit, recipients including two contacts with one name, drafts rebasing onto newer text, every send problem explained, immutable sent letters, delivery states, threads, folders, replies and quote trimming, read flags, attachment availability and verification, the read-only Drive and Photos list, and naming senders from Contacts.

**Real SDK in Node** (`tests/sync.test.ts`, `tests/contacts.test.ts`; replicas linked into two personal spaces, Alice's Mac and iPhone and Bob's one or two devices, with letters as real encrypted messages):

- Alice's offline phone sends, and the letter waits in the outbox. On reconnect it is delivered with exactly one inbox document and the sender taken from the SDK session. Delivered reaches Alice's Mac through her space, and Bob's reply joins the thread on both of her devices.
- Raw replays and a retry leave one letter, re-acknowledged. A forged copy from another device with the same ID is ignored.
- With Bob's Mail closed and no inbox opt-in on his device, the letter is delivered within 3 s of his Mail opening, because of its `hello`. Backoff doubles to the 10-minute cap.
- With Mail closed on both sides, the workspace inbox holds the letter on Bob's device and the receipt on Alice's, and each is handled when that Mail opens. Exactly one copy was sent.
- A draft edited on both of Alice's devices while apart merges, and survives a durable restart. A letter in the outbox survives a restart and is delivered once.
- An attachment whose bytes are only on the Mac blocks Send on the phone until fetched and verified. The letter's attachments reach Bob's other device verified.
- One copy goes to the SDK while Bob is away, not one per retry.
- Two "Sam Rivera" cards are told apart, the letter goes only to the chosen one's device, renames show by contact ID, and a device removed from the card is flagged.

**By-reference attachments** (`tests/sharing.test.ts` at the root): Alice's phone sends a 1.5 MiB PDF and a small file to Bob's Mac. The small file travels inline. The PDF travels by reference, is fetched from Alice's phone over a direct session and verified. Bob's phone, which Alice never granted, is declined, then gets the bytes from Bob's Mac.

**Builds:** the Mac app's smoke test covers the downloads that **Open** relies on. The iPhone client builds with the Files picker and Quick Look modules and launches in the iPhone 17 simulator.

**MacBook and Android phone** (Mac app and the Android release build on a Samsung Galaxy M17, Android 17, linked over shared Wi-Fi with DNS-SD/TCP, SDK `11afca84`, 2026-12-18). The router kept its internet uplink. Separations turned the phone's Wi-Fi off:

- **Sync:** letters went from the phone to the Mac and from the Mac to the phone. A PDF attached on the phone through Android's picker arrived *On this device · verified*, and the letter showed *Delivered*.
- **One person:** these are one person's linked devices. Replying to a letter from your own other device leaves the draft with no recipient, so the two-person check below is still open.

### UI verification

With `npm run dev` running, use `node tests/ui.mjs` from the repository root. The Chromium check passed with a fresh browser SDK profile at 320, 375, 768, 1024 and 1280 px. It checks the opening screen for horizontal overflow. The visual review covered the folder bar and new letter editor.

The app suite passed 17 tests on the final run. Typecheck passed. The UI uses the existing Lucide packages. Verify the updated native screens on iPhone and Android and in the packaged Mac client before release.

## Open work

This section tracks checks still to run. It will be removed once they are done.

- [ ] Run the example above with two people's devices (or two unlinked profiles).
- [ ] Add a browser test (`tests/browser.mjs`) with two unlinked Chromium profiles, like Drive's.
- [ ] Try **Attach file** and Quick Look on a physical iPhone, and opening attachments in the Mac app.
- [ ] Send a by-reference attachment between real devices.
