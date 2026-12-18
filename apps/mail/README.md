# Offline Mail

Letters between Offline Protocol peers: an inbox, an outbox, sent letters, drafts that sync while you type, threads with replies, and attachments from this device, Drive or Photos. Drafts and history live in your personal space, so your linked devices share them. Letters to another person travel as encrypted SDK messages to that person's device, so they land in their own space, never in a shared document. Each sent letter has an immutable ID and a per-recipient delivery state: **Queued → In the outbox → Reached their device → Delivered**, or **Not delivered yet** with a reason and **Retry now**.

**First demo.** On the iPhone, out of range of everyone, write a letter to Bob and press Send. It waits in the iPhone's outbox. Bring the iPhone back in range: the letter is delivered once, Bob's Mail sends a receipt, and the letter shows **Delivered** on the iPhone and on the Mac. Bob replies, and the reply joins the same thread on both of Alice's devices. This passes against the real SDK engine in Node (three and four replicas in two personal spaces). It has **not** been run in a browser, the Mac app, a simulator or on a physical iPhone (see [Test results](#test-results)).

External email addresses are out of scope. They need a separate mail gateway with internet access. Contacts' picker passes a card's email addresses to `onPick`, but Mail ignores them and writes only to `off1…` device addresses.

## Layout

| Path | Contents |
| --- | --- |
| `shared/schema.ts` | Document layout, IDs, limits, parsing, delivery state, and the wire format with validation |
| `shared/store.ts` | Drafts (create, merged text edits, recipients, attachments, discard), send problems, Send, read flags, replies, threads and folders |
| `shared/postman.ts` | The outbox and inbox engine: delivery, receipts, resend policy with `hello` and backoff, and the dedupe of received letters by ID |
| `shared/people.ts` | Recipients from `contacts.selected`, typed addresses and correspondents. Re-reads cards through Contacts' reader. Labelled examples |
| `shared/attachments.ts` | Availability (missing, receiving, verified), fetching and verifying bytes, local import, and the read-only Drive and Photos file list |
| `shared/bytes.ts` | Portable SHA-256 (copied from Drive, see integration needs), base64, sizes |
| `shared/useMail.ts` | React hook for both screens (React only, no DOM or React Native imports) |
| `web/index.tsx`, `web/mail.css` | macOS and web screen. CSS is scoped under `.mail` |
| `ios/index.tsx` | React Native iPhone screen |
| `tests/model.test.ts` | In-memory fixture and pure logic |
| `tests/sync.test.ts`, `tests/contacts.test.ts` | Real SDK replicas in Node, two people. The Contacts tests use Contacts' own code |
| `tests/helpers.ts` | Two-person replica setup, a postman per device, a send counter, and a converge helper for one person's devices |

## Run

```sh
npm run dev                                  # then open http://localhost:5173/?profile=mail-alice and ?profile=mail-bob
npx tsx --test apps/mail/tests/*.test.ts
npm run typecheck
```

To try two people in a browser, use two profiles that are **not** linked to each other. Each creates its own workspace. Copy one profile's address from the left column (**Your address on this device**) into the other's letter with **Other → off1… device address**, or add it to a contact card and use **Choose from Contacts**. The Mac app picks up the screen on the next `npm run mac:ui`. The iPhone picks it up on the next `npm run ios:registry`. The integration session runs both. No browser run has been done (no dev server was started in this session).

## Document schema (version 1)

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
- **Drafts merge.** Subject and body are SDK text. Each keystroke is applied as an edit from the text the person last saw, rebased onto newer text when another device changed it (the Keep approach). Typing flushes on a 500 ms throttle and again on closing the composer, unmounting, or the iPhone leaving the foreground.
- **Send.** Send writes `mail.sent.<new id>` with `meta.id` last, so a reader never shows half a letter. It then marks the draft `sent` and removes it with `removeDoc`. If another device edits the draft at the same moment, the draft comes back, but it is hidden because `sent` is set.
- **Limits.** Body up to 16 KiB of UTF-8 and subject up to 300 characters, so a letter document stays well under the 32 KiB group snapshot limit. A letter has at most 20 recipients and 10 attachments, with **160 KiB** of attachment bytes in total (see below). Each problem is shown in plain words before Send is enabled.
- **Reads** check `hasDoc` first, because reading a missing name creates an empty local copy (tested).
- **No personal space.** The web screen offers **Create workspace**. The iPhone screen asks the person to link from Devices.

## Delivery

**Delivery is separate from history.** The sent copy reaches the sender's other devices through the personal space. Only the device that pressed Send (`meta.from`) delivers the letter. The others show its progress, for example "In the outbox, waiting for them to be in reach (sending from your device off1q…)".

Wire format, sent with `workspace.send(address, JSON)` over the SDK's encrypted session:

```text
{ v: 1, app: 'mail', type: 'letter', letter: { id, thread, replyTo, fromName, subject, body, sentAt, to: [{address, name}], attachments: [{hash, size, name, mime, data(base64)}] } }
{ v: 1, app: 'mail', type: 'receipt', id }
{ v: 1, app: 'mail', type: 'hello' }          ephemeral, "Mail is open here"
```

- **Receiver.** Mail ignores other apps' payloads and anything the SDK did not decrypt (`encrypted: false`). The sender's address comes from the SDK's authenticated `sender`, never from the payload. Mail checks every field and size. It stores `mail.inbox.<id>` **once**. A later copy with the same ID is acknowledged again and changes nothing. A copy from a different device that claims the same ID is ignored and not acknowledged (tested). Attachment bytes count as held only after their length and SHA-256 match. Mail then sends a receipt.
- **Delivered means the receipt arrived.** The SDK's `message_delivered` only proves the recipient's engine got the message. The launcher unmounts closed apps, and the SDK acknowledges before it emits `message_received`, so a letter can reach a device where Mail is not listening and be dropped. That state is shown as **Reached their device, waiting for their Mail to confirm**.
- **Resending.** The scheme is the same as Chat's outbox. Every copy carries the same letter ID, so duplicates are harmless. The sender resends anything without a receipt:
  - once on Send. The SDK queues it if the recipient is away;
  - **at once when the recipient's Mail shows it is open**. Opening Mail sends an ephemeral `hello` to correspondents and contact-card devices in reach (never every nearby device), and any letter or receipt from that device counts too. These resends are at least 1 s apart;
  - 5 s after the recipient's device reappears (`neighbor_discovered`), giving the SDK's queued copy a chance to land first;
  - otherwise with backoff while the recipient stays in reach: 20 s, doubling to a 10-minute cap;
  - never while the recipient is away. The SDK already holds a copy, and more would fill its 64-message per-peer queue (tested: one copy while away).
- **Restart.** The outbox is the sent document, so it survives a restart. On start, the postman resends what is due and says `hello`.
- **Failure.** An SDK `message_failed` (lifetime, capacity, no answer) is shown in plain words. Mail keeps retrying when the recipient is next in reach, and **Retry now** forces a resend.
- **Replies.** A reply keeps the letter's `thread` and sets `reply_to`. A received letter is answered to the device that sent it. A sent letter is answered to its recipients. The quote is trimmed so half the body limit stays free.

## Contacts (consumer)

Mail reads contacts only through Contacts' published interface and never writes `contacts.*`:

- **Picker.** **Choose from Contacts** embeds `apps/contacts/web/ContactPicker.tsx` on web and macOS and `apps/contacts/ios/ContactPicker.tsx` on iPhone. Both use `requireAddress` and `publish={false}`: Mail adds the person itself, so the event is not broadcast again. The picker tells apart two cards with the same name. Mail stores the `contacts.selected` contact ID and the chosen device address.
- **Reader.** `useMail` loads `listContactChoices` from `apps/contacts/shared/export.ts` and reloads it on `contacts.*` changes. Each recipient is re-read by contact ID, the same check as `resolveSelection` (tested to agree). Mail shows the card's current name and the card's own second line. If the card no longer lists the address, the recipient is marked **No longer on this contact card**. The letter keeps the address it was sent to. A received letter's sender is named from the card or cards that list the sender's device, with "signs as “…”" for the name they claimed. Without a card, the screens say "not in your contacts". The claimed name never selects a card.
- **Other sources.** `contacts.selected` events received while Mail is open (for example a hand-off from the Contacts app) appear under **Chosen in Contacts**, and go straight into an open draft. **Other** offers people you have exchanged letters with (named from their cards), and a typed `off1…` address with a name.
- **Labelled examples.** Two example contacts called "Sam Rivera" and one "Ada Okafor" carry "Example, not a real device". The picker shows them only while no contact card has a device address. Send refuses them with a message. Tests use them.

## Attachments (Drive and Photos consumer)

`asset.selected` does not reach Mail in practice: the event is transient, and the shell mounts one app at a time. So, as Sites does, Mail attaches without it:

- **Attach file** (web and macOS) and **Example file** (both screens) store the bytes with `workspace.files.put`. This is the same hash-addressed cache Drive and Photos use, so identical bytes are stored once. The draft records only the reference (hash, byte length, MIME type, display name) and the holder.
- **Your Drive and Photos files** lists `drive.entry.*` files (current revision, not trashed) and `photos.photo.*` originals. They are read through `docJson` from documents the device already lists, using the published version 1 layouts with their holder keys (`<hash>@<address>` for Drive, `<hash>:<address>` for Photos). Nothing is written (tested). The list is a derived view and is never stored.
- An `asset.selected` event received while Mail is open is still honored: it appears in that list and goes into an open draft.
- **States.** Each attachment shows **On this device · verified**, **Missing here · available from your device …** with **Get it**, **Receiving from …**, or **Missing ·** a reason with **Try again**. Bytes come from a linked holder through `workspace.files.request`. Mail checks length and SHA-256 again before opening or sending. A device that gets the bytes records itself as a holder.
- **Sending.** Send is refused until every attachment is verified on the sending device. The bytes travel inside the letter's encrypted message, because the shared file service only serves the person's own linked devices. The SDK caps message content at 256 KiB, so attachments total at most 160 KiB per letter. The receiving device verifies and caches them, and the recipient's other devices fetch them from it (tested: missing → receiving → verified on Bob's second device).
- **Opening.** The web screen previews images (type sniffed from the bytes, never the name) and downloads other files. The iPhone screen previews images inline and otherwise points to Drive.

## Dependencies and permissions

No new packages. The screens use what the clients already install: `react`, `react-native`, `lucide-react` (web) and `lucide-react-native` (iPhone), plus `@suite/workspace` (including `@suite/workspace/files` for base64), `@suite/ui` and `@suite/contracts`. Mail imports Contacts' published files `apps/contacts/shared/export.ts` (with its `schema.ts`), `web/ContactPicker.tsx` and `ios/ContactPicker.tsx`, as the Contacts session invited, and edits nothing under `apps/contacts`. The tests also import `apps/contacts/shared/contacts.ts` to create cards. No new runtime permissions.

## Integration needs

1. **A host-level inbox (`@suite/workspace`).** Chat made the same request. The launcher unmounts closed apps, and the SDK acknowledges a message before emitting it, so a letter that reaches a device where Mail is closed is dropped there. Mail recovers with receipts and resends, but a letter waits until both devices have Mail open. The request: the workspace buffers `message_received` payloads durably for closed apps, routes them by the payload's `app` tag, and replays them when the app mounts. Alternatively, apps could register a small background handler at startup so the postman runs while the screen is closed. The second option would also let the outbox deliver while Mail is closed.
2. **An `asset.pick` request/response contract (`@suite/contracts`).** This is the request Sites made. An example is `{ v: 1, type: 'asset.pick', requestId, accept }`, answered by `asset.selected` with the same `requestId`, or a launcher-held "last selected asset". Until then, Mail imports files into the shared cache and reads Drive's and Photos' version 1 layouts read-only. A read-only `export.ts` from Drive and Photos, like Contacts', would replace that coupling.
3. **Cross-person attachments.** `workspace.files` serves only the person's own linked devices, so bytes for another person go inside the letter (160 KiB limit). Larger files need a sharing policy and a direct-session transfer to non-linked peers (`fetchAttachment` in a 1:1 scope that the adapter allows for named recipients).
4. **Shared byte helpers.** `shared/bytes.ts` copies Drive's portable SHA-256. A shared package (for example `@suite/workspace/bytes`) would remove the copies in Drive, Sites and Mail.
5. **Document budget.** Each letter and draft is one document, and removed drafts keep their names. Heavy use approaches the space's document ceiling. Bucketing older letters into per-month documents is the likely fix once the budget is measured on devices.
6. **Mac downloads.** **Open** for non-images uses `<a download>` on a blob URL, which WKWebView ignores unless the Swift host implements a download delegate (Drive needs the same).

## Test results

Run on 2026-12-18 with suite commit `811f130` (plus uncommitted work from parallel sessions), SDK checkout `11afca84`, Node 24.18.1, macOS on Apple Silicon. `npx tsx --test apps/mail/tests/*.test.ts`: **15/15 pass**, and passed 5 more consecutive full runs.

**In-memory fixture and pure logic** (`createTestWorkspace`: one device, no networking, merging or persistence): **7/7 pass** in `tests/model.test.ts`, plus 1 pure test in `tests/contacts.test.ts`.
- Wire format: other apps, versions and malformed JSON are ignored. Bad IDs, addresses, the UTF-8 body limit, base64 length against the declared size, and the inline attachment total are all checked. Display names are cleaned.
- Recipients: address checks, typed addresses, `contacts.selected` validation. Two contacts with one name show different detail lines, including the two examples (this caught a real bug: their short addresses were identical). Both can be added to one draft, and removing one keeps the other.
- Drafts: a stale edit rebases onto newer text, and reading a missing draft creates nothing.
- Send: every problem is explained (no recipient, example recipient, missing bytes, attachment total). The sent letter is immutable, has a fresh ID, starts its own thread and puts the draft out of the outbox.
- Delivery states, with the receipt sticky over a later error.
- Threads, folders, replies to received and sent letters, quote trimming, correspondents, and read flags.
- Attachments: availability states and messages, SHA-256 against Node, verified reads, damaged bytes, no holder, `asset.selected` validation (names are never paths), and the read-only Drive and Photos list (nothing written, trashed skipped).
- `resolveRecipient` (typed address matched to a card, deleted card, examples never matched) and `senderName` (one device on two cards).

**Real SDK in Node** (`createReplicas`: the engine's WebAssembly build behind real `Workspace`s and the real shared file service). Replicas are linked into **two personal spaces**: Alice's Mac and iPhone, and Bob's one or two devices. They connect over in-memory links, and letters travel as the SDK's encrypted messages. **7/7 pass** in `tests/sync.test.ts` and `tests/contacts.test.ts`.
- **First demo.** Alice's phone is offline from everyone. It sends, and the letter is "In the outbox" while Bob has nothing. It reconnects. The letter is delivered with **exactly one** inbox document, and the sender is taken from the SDK session. Delivered reaches the Mac through Alice's space, and the Mac delivered nothing. Bob replies in the same thread, and both of Alice's devices show the thread in order with the quote.
- **Retried and replayed sends.** With Bob's Mail closed, the SDK acknowledges but nothing is stored ("Reached"). Bob opens Mail and the resend delivers. Two raw replays and a retry leave one letter, unchanged and re-acknowledged. A forged copy from another device with the same ID is ignored and not acknowledged.
- **Mail closed, then opened.** With a 60 s backoff and grace, the letter is delivered within 3 s of Bob's Mail opening, because of its `hello`. Backoff doubles to the 10-minute cap.
- **Drafts and restart.** A draft edited on both of Alice's devices while apart merges both body edits and the subject. Both devices restart durably and the draft is intact. The phone sends while Bob is away, restarts with the letter in its outbox, and delivers it once when Bob returns. Bob restarts and the letter persists.
- **Attachments.** A PDF whose bytes are only on the Mac shows as missing on the phone with the Mac as holder, and Send is refused until **Get it** fetches and verifies it. The letter carries the PDF and a local example file. Bob's receiving device stores verified bytes and holds them. Bob's second device gets the letter through Bob's space and shows missing, then receiving, then verified, with equal bytes.
- **Away recipient.** One copy goes to the SDK while Bob is away, not one per retry. It is delivered when he returns.
- **Contacts.** Two "Sam Rivera" cards created with Contacts' `createContact` are told apart by the reader. Picking one yields the contact ID and address. The letter goes only to that Sam's device. Bob's Mail names Alice from his card for her device. A rename on Alice's Mac shows on the sent letter by contact ID. Removing the device from the card flags it as no longer on the card, in agreement with Contacts' `resolveSelection`.

**Typecheck:** `npm run typecheck` passes for the whole project (exit 0, no errors), including the other sessions' in-progress files at the time of the run.

**Not run:** no browser run (no dev server was started), the native Mac app, an iPhone simulator or a physical iPhone. Both screens type-check but have never been rendered. The embedded Contacts pickers, the file input, image previews and downloads are untested in a real UI. No Bonjour, WebRTC Direct or internet-disconnected test was run. The harness's in-memory links and memory-backed assets stand in for real carriers and platform storage.

## Remaining work and gaps

- [ ] Integration session: `npm run mac:ui`, `npm run ios:registry` and an iOS build to include Mail. Then run the first demo with two people's devices (or two unlinked profiles) and record the result.
- [ ] A browser test (`tests/browser.mjs`) with two unlinked Chromium profiles, like Drive's.
- [ ] Integration needs 1 and 2. Until then, letters move only while Mail is open on both ends.
- [ ] Only the sending device delivers. If that device stays away, the person's other devices cannot take over the outbox.
- [ ] Replies go to the device that sent the letter, not to every device of that person. Contacts' cards can list several devices, but Mail picks one address per recipient.
- [ ] Group letters are fanned out to each recipient one by one. There is no reply-all list beyond the original recipients.
- [ ] No search, labels, archive, delete of letters, attachment removal from received letters, or forwarding.
- [ ] The iPhone has no file picker (it attaches from Drive, Photos or the example file) and opens only images inline.
- [ ] Received letters stay in the personal space and sync to the person's devices, unlike Chat's device-local transcript (`chat.local`). This is deliberate (history follows the person), but it counts toward the space's document and size budgets.
