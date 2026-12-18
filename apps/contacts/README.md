# Offline Contacts

A searchable address book with names, company and job title, phone numbers, email addresses, avatars, notes and optional Offline Protocol device addresses. Each card is its own replicated document in the personal space, which only the user's own linked devices hold. Every field a person edits on its own has its own key. Chat, Mail, Meet and Calendar choose people through a shared contact picker and a read-only interface (`shared/export.ts`).

**First demo.** The Mac changes a name while the phone changes the number offline. After reconnecting, both changes survive on both devices. This passes against the real SDK engine in Node. The online version, with an editor left open on the other device, passes with two linked Chromium profiles (see [Test results](#test-results)). It has not been run on a physical Mac and iPhone.

## Layout

| Path | Contents |
| --- | --- |
| `shared/schema.ts` | Document layout, card parsing, display name, initials, search, sorting. Imports only `@suite/contracts` |
| `shared/contacts.ts` | Portable operations: create, save (writes only changed keys), star, trash, avatar, delete. Draft validation and cleaning. `rebaseDraft` and `mergeText` for an open editor when another device's change arrives |
| `shared/export.ts` | **Producer interface for Chat, Mail, Meet and Calendar.** Read-only. Imports only `@suite/workspace`, `@suite/contracts` and `./schema` |
| `shared/share.ts` | Explicit card sharing with another person over an encrypted SDK message: encode, validate, receive, save once |
| `shared/useContacts.ts` | React hooks for both screens (React only): card state from `data_changed`, received cards, delivery state, editor draft with rebase, avatar loading and fetch |
| `shared/usePicker.ts` | React hook behind both pickers |
| `web/index.tsx`, `web/contacts.css` | macOS and web screen. All CSS is scoped under `.contacts`/`.contacts-*` |
| `web/ContactPicker.tsx` | Embeddable picker for other apps on macOS and web |
| `web/avatar.ts` | Browser-only image crop and downscale to a 256 px JPEG |
| `ios/index.tsx` | React Native iPhone screen |
| `ios/ContactPicker.tsx` | Embeddable picker for other apps on iPhone |
| `tests/contacts.test.ts` | In-memory fixture tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |
| `tests/browser.mjs`, `tests/harness/` | Two linked Chromium profiles against the running dev server. The harness mounts the web view while the shell does not list Contacts yet |

## Run

```sh
npx tsx --test apps/contacts/tests/*.test.ts
node apps/contacts/tests/browser.mjs      # needs the running dev server; SHOT=/tmp/contacts saves screenshots
npm run typecheck
```

The dev server that was running in this checkout when Contacts was added does **not** list Contacts. Its shell shows "This app is planned", because Vite does not watch `apps/` for new files outside its root. Restarting the dev server fixes this, and that belongs to the integration session. Until then, the same screen with the same runtime is at `http://localhost:5173/@fs/<repo>/apps/contacts/tests/harness/index.html?profile=contacts-a`. Link profiles from the shell first, because the harness has no Devices panel. `tests/browser.mjs` checks whether the shell lists Contacts and uses the harness only when it does not. The Mac app picks up the screen on the next `npm run mac:ui`. The iPhone picks it up on the next `npm run ios:registry`. The integration session runs both.

## Document schema (version 1)

One document per card, `contacts.card.<id>`, built with `documentId('contacts', 'card', id)`. IDs are lowercase time plus random base36, because Hermes has no `crypto.randomUUID`. Cards are found with `listDocsByPrefix(data, space, 'contacts.card.')`. There is no index document, so concurrent creates never conflict.

| Collection | Type | Contents | Concurrent behavior |
| --- | --- | --- | --- |
| `meta` | map | `v` (int 1), `created`, `edited` (int ms), `starred`, `trashed` (bool), `avatar` (text: JSON `{hash,size,mime,holder}` or `''`) | LWW per key. The avatar is one key so a concurrent change replaces it as a unit |
| `fields` | map | `given`, `family`, `company`, `title` (text) | **LWW per field.** A name change and a company change merge |
| `notes` | text | Private notes | Character-level merge |
| `phone_value`, `email_value`, `peer_value` | map | `<entryId>` → text | **LWW per entry.** A changed number and a changed name merge |
| `phone_label`, `email_label`, `peer_label` | map | `<entryId>` → label (`mobile`, `work`, `iPhone`, …) | Per entry, separate from the value |
| `phone_order`, `email_order`, `peer_order` | map | `<entryId>` → `orderBetween` key | Sorted by (key, id) |
| `phone_removed`, `email_removed`, `peer_removed` | map | `<entryId>` → `true` tombstone | A removal beats a concurrent edit of the same entry |

- **Display name.** First and last name, or else company, first email, first phone or device address, or else "Unnamed contact". It is computed, never stored, so it cannot conflict.
- **Saving.** The editor keeps the card as it was when editing began (`base`) and the user's draft. `saveContact(data, space, doc, base, next)` writes only keys that differ from `base`, stamps `edited` and flushes once. Nothing is written when nothing changed (tested). The other device's concurrent change to any other key therefore survives. This is the first demo.
- **An editor open during a remote change.** When the stored card changes while the editor is open, `useDraft` rebases the draft. Untouched fields take the new value. Touched fields keep the user's value, and both screens show "Updated with changes from another device". The banner names fields where both sides changed. Notes are merged at character level. An entry another device removed while the user was editing it comes back as a new entry, so the edit is not lost (tested).
- **Validation.** At least one of name, company, phone, email or device address. Phones need three or more digits. Emails need `x@y`. Device addresses must look like `off1…` (lowercased, whitespace removed). Duplicates within a card are refused. Fields are capped at 200 characters, labels at 40, notes at 4000, and each kind at 20 entries.
- **Search.** A local index over the cards this device holds: name, company, title, notes, emails, phones, device addresses and labels. Every word must match. Queries with three or more digits match phone numbers regardless of spaces and punctuation.
- **Avatars.** Bytes never enter a document. The web screen crops the image to a square, downscales it to a 256 px JPEG of at most 192 KiB, stores it with `workspace.files.put` and writes the reference. Another device requests it from the holder with `workspace.files.request` and shows it after `asset_saved`. It retries on `device_linked` or when the holder comes into range. Until then it shows initials.
- **Trash and delete.** **Move to trash** is the `trashed` field, so it can be restored and a concurrent edit cannot undo it. **Delete forever** is offered only from Trash and calls `removeDoc`. If another device edits the card offline while the removal is crossing, the SDK revives the card. Both screens show "Restored … edited on another device while being deleted" (tested in Node). Removal records count against the space's 1024-name budget for good.
- **Reads.** `readContact`, `listContacts` and every reader in `export.ts` check `hasDoc` or list first, because reading a missing name creates an empty local copy (tested).
- **Flushing.** Every operation flushes before returning. Typing stays in React state until **Save**, so nothing is pending on page hide or app background. `workspace.onEvent` is unsubscribed on unmount.
- **No personal space.** The web screen explains the situation and offers **Create workspace** with a warning that two workspaces cannot be merged later. The iPhone screen asks the user to link from Devices and never creates a space.

## Contacts → Chat, Mail, Meet and Calendar

The producer owns the cards. Consumers read them through `shared/export.ts` or embed a picker. They never write a Contacts document.

**Pickers.** `web/ContactPicker.tsx` (React DOM) and `ios/ContactPicker.tsx` (React Native). Each default exports `ContactPicker({ workspace, onPick, onCancel, title?, requireAddress?, publish? })`.
- Search, avatars, starred markers.
- Cards that share a name are told apart by a second line: company, else email or phone. If that line also matches, a short device address or card number is added.
- Cards without a device address are shown disabled, or hidden with `requireAddress`.
- A card with several device addresses asks which one to use.
- `onPick(event, choice)` receives the `contacts.selected` contract event `{ v: 1, type: 'contacts.selected', id, displayName, address, email? }`. `email` is the card's first email address and is present only when the card has one. The picker also calls `workspace.publish(event)` unless `publish={false}`. `selectionFor` and `publishSelection` in `export.ts` still return the event without `email`.
- The picker stays fresh as cards change on any device.

```tsx
import ContactPicker from '../../contacts/web/ContactPicker'; // or ../../contacts/ios/ContactPicker
<ContactPicker workspace={workspace} title="Invite" onPick={(e) => addGuest(e.id, e.address)} onCancel={close} />
```

**Reader (`shared/export.ts`).**

| Function | Returns |
| --- | --- |
| `listContactChoices(data, space, { query?, requireAddress? })` | `ContactChoice[]` sorted by name, trashed cards excluded, `detail` set by `disambiguate` |
| `readContactChoice(data, space, id)` | One card by stable ID, or null when absent, trashed or unreadable |
| `selectionFor(choice, addressId?)` | The `contacts.selected` event for a card and one of its addresses (default the first), or null if it has none |
| `publishSelection(workspace, choice, addressId?)` | The same event, also published in process. Call it only on an explicit user choice |
| `resolveSelection(data, space, id, address)` | `{ event, choice, addressOnCard }` with the current name for a stored selection. Null when the card is gone or trashed |
| `contactsForAddress(data, space, address)` | Cards that list a device address, for showing who a message or call came from. There can be more than one |
| `isContactSelected(value)` | Validates a received `contacts.selected` event |

`ContactChoice` is `{ id, doc, displayName, detail, addresses: [{ id, label, address }], emails, phones, starred, avatar }`.

**Rules for consumers.** Store the contact ID and the chosen address, never the name. Two cards can share a name, and a name can change. Re-read the current name by ID with `readContactChoice` or `resolveSelection`, and refresh on `data_changed` for `contacts.card.*`. The `contacts.selected` event is transient. The **Use in apps** button on a card's device address, and **Try the picker**, publish it for whichever app listens in the same process.

## Sharing a card with someone else

Cards are private to the personal space. **Share card** is the only way one leaves it.
- The user picks a recipient (from contacts with a device address, or a pasted `off1…` address) and the parts to include. A preview shows exactly what is sent.
- The card is sent with `workspace.send` as an encrypted SDK message: `{ v: 1, app: 'contacts', type: 'contacts.card', id, card }`. Notes and the avatar are never sent.
- The sender sees "Delivered" on `message_delivered`, "Not delivered" on `message_failed`, or "Waiting for the other device" until then.
- The recipient's Contacts screen validates the message with `parseCardMessage` and shows "… was shared with you by …". The sender's name is shown when the sender's address is on one of the recipient's cards. Nothing is saved until the recipient chooses **Save to contacts**.
- Saving uses the card ID `r-<shareId>`, so saving the same share twice keeps one card (tested).
- **Contacts closed.** `useContacts` reads shared cards through `workspace.onMessage('contacts', …, CONTACTS_INBOX)`, so it sees only `{app: 'contacts'}` messages. The workspace saves Contacts' opt-in (`inboxPolicies.contacts` in `@suite/contracts`) when it opens, so even before Contacts is first opened on a device, a card that arrives while Contacts is closed is held by the workspace (up to 50 messages and 256 KiB) and handed over when Contacts opens.
- **Waiting for a decision.** A received card is kept in Contacts' device-local space `contacts.local` (`contacts.received.<shareId>`, at most 50, oldest dropped) until the user saves or dismisses it. It survives closing Contacts and restarts. Like `chat.local`, the space is neither a peer address nor a group, so linked devices never receive it (tested). Saving or dismissing removes it.

## Dependencies

No new packages. The screens use packages the clients already install: `react`, `react-native`, `lucide-react` (web), `lucide-react-native` (iPhone), `@suite/workspace` (including `@suite/workspace/files` for base64), `@suite/ui` and `@suite/contracts`. No permissions are needed. The iPhone screen shows avatars but cannot set them, because no image picker module is installed (see gaps).

## Test results

Run on 2026-12-18 with suite commit `811f130` (plus uncommitted work from parallel sessions) and SDK checkout `11afca84`.

**In-memory fixture** (`createTestWorkspace`, no networking or merging): 12/12 pass in `tests/contacts.test.ts`.
- Card document layout: one key per field, int `v`, notes text with emoji, entry value, label and order.
- Saving writes only changed keys. An unchanged save writes nothing. A number edit writes exactly `phone_value.<id>` and `meta.edited`.
- Entry order, append, tombstone removal and blanked entries.
- Validation messages, duplicate detection and cleaning.
- `rebaseDraft`: untouched fields follow the other device, touched fields stay, both-changed fields are reported, notes merge, and an entry removed remotely while edited comes back.
- A stale editor's notes merge with a change that arrived meanwhile.
- Search (including phone digits), views, star, trash and `removeDoc`.
- **Picker contract:** two "Alex Kim" cards are told apart ("Acme" and "alex@kim.family"). The second card's second address is published as `contacts.selected` with that card's ID and address. Cards without an address give no event. A rename shows through `resolveSelection`, and a trashed card resolves to null.
- Identical twins get a short device address or card number.
- Readers create no empty copies. Odd or partial data parses safely.
- Avatar reference stored as one value, with the bytes in `workspace.files`.
- A shared card carries only the chosen parts and never notes. Malformed messages are rejected. Saving a received card twice keeps one.

**Real SDK in Node** (`createReplicas` from `@suite/workspace/replicas`: the engine's WebAssembly build behind real `Workspace`s over in-memory links): 10/10 pass in `tests/sync.test.ts`. After the workspace inbox was adopted (integration session A, same day, suite commit `25b52b7` plus uncommitted work), there are 11: **11/11 pass**, and **23/23** for the whole Contacts suite.
- **First demo:** the phone goes offline. The Mac renames Jo to Josephine while the phone changes `+1 555 0100` to `+1 555 0199`. Each device shows only its own change until reconnecting. After reconnecting, both show "Josephine March" with `+1 555 0199`, and `docJson` converges.
- An editor left open on the phone rebases onto the Mac's change ("Patel") and saves its number. Both devices end with "Ravi Patel" and `555 2000`.
- The same field edited on both devices settles on one value everywhere.
- Numbers and emails added on both devices offline are all kept, in one order. A star and a character-level notes edit merge.
- **Durable restart:** the phone edits offline and restarts still offline, keeping the edit and its space. After reconnecting, the Mac's concurrent edit merges in. The Mac restarts and both still show "Lee Chen" with `555 6000`.
- An avatar set on the Mac reaches the phone. The phone requests it from the holder, gets `asset_saved` and reads identical bytes.
- The picker on the phone tells apart two same-name cards made on the Mac and selects the right ID and address.
- A card deleted on the Mac while the phone edits it offline is revived with the phone's edit, and `data_changed` fires. This test waits for the card instead of `net.converge` (see integration needs).
- **Sharing between two people:** two unlinked replicas, each with its own personal space. Alice sends a card without its phone number. Bob receives it encrypted, and the delivery is confirmed. The content contains neither the notes nor the number. Saving it twice gives one card in Bob's space and nothing in Alice's.
- **Shared while Contacts is closed (durable):** Bob (Mac and phone, linked) opened Contacts once on the Mac and closed it. Alice shares a card, and Bob's Mac holds it in the workspace inbox. The Mac restarts and Contacts opens, doing what `useContacts` does. The card is shown and moved into `contacts.local`. Bob closes Contacts without deciding and the Mac restarts again. The card is still waiting, and Bob's phone holds no copy. Saving gives one card, and the waiting copy is then removed.
- Readers create no empty copies on a real node.

**Browser, web client only** (`tests/browser.mjs`): headless Chromium (Playwright) against the running `npm run dev` with two fresh profiles, `contacts-a` and `contacts-b`, linked through the shell's Devices panel over the SDK's BroadcastChannel tab transport. Contacts was mounted through `tests/harness/` because the running shell does not list it yet. **Pass, 2 of 2 runs.**
1. A added Jo March with a phone.
2. B opened the editor and changed the number. Meanwhile A renamed the card to Josephine and saved.
3. B's open editor showed "Updated with changes from another device" with first name Josephine and its own number. After B saved, both profiles showed Josephine March with `+1 555 0199`.
4. A added two "Alex Kim" cards (Acme and Studio) with device addresses. B's picker listed them as "Acme" and "Studio" and showed Josephine as disabled. Picking Studio handed over that card's address.
5. A set a photo. B fetched the 256 × 256 JPEG from A and showed it.
6. B reloaded. The merged card and the cached photo were still there.

There were no page or console errors. Two tabs on one origin cannot be separated, so the offline part of the first demo is covered only by the Node replica tests. The share-card dialog was not exercised in the browser.

**Not run:** the native Mac app, the iPhone screen and pickers (on a simulator or device) and the physical-device first demo. The iPhone files are type-checked only. `npm run typecheck` reports no errors in `apps/contacts`. At the time of the run, the only errors were 3 in `apps/calendar/shared/useCalendar.ts`, which belong to that session's work in progress.

## Integration needs

- [ ] **Integration session:** restart the dev server so the shell lists Contacts, then run `npm run mac:ui` and `npm run ios:registry` with an iOS build. No shared files changed.
- [ ] Run the first demo on the MacBook and a physical iPhone. Separate them as the Keep README describes (turn off Local Network permission or unplug USB). Rename on the Mac, change the number on the iPhone, reconnect and record the result.
- [ ] **Calendar:** `apps/calendar/shared/sources.ts` reads a proposed `contacts.contact.<id>` layout with a `contact` map. Contacts does not write it. Read `contacts.card.*` through `listContactChoices`, `readContactChoice` and `contactsForAddress` from `apps/contacts/shared/export.ts`, or embed `ContactPicker`. Calendar already handles `contacts.selected` events, and Contacts' IDs match its ID pattern.
- [ ] **Chat, Mail, Meet:** embed `ContactPicker` (web and iPhone), and use `contactsForAddress` to name senders. Mail's `people.ts` and Chat's `contacts.ts` already key people by contact ID and address, which matches.
- [x] **Contract (optional, for Mail and Calendar):** `contacts.selected` has an optional `email?: string` (integration session C). Both pickers fill it from the chosen card's first email. Type-checked and covered by the contract type test in `tests/pick.test.ts`; the pickers were not re-rendered for this change. Mail addresses by device address and does not use it.
- [x] **Workspace session:** `createReplicas().converge` compared `JSON.stringify(docJson)`, which depends on key order. After a `removeDoc` is revived by a concurrent edit, the two replicas held identical content with collections in a different order, and `converge` timed out. **Done** (integration session B): `converge` now compares with sorted keys at every depth. `tests/sync.test.ts` uses `converge` again for the revived card (the workaround is gone), and `tests/sharing.test.ts` at the root reproduces the reordering with Contacts' own code.
- [x] **Durable receipt of shared cards** (from Remaining gaps): done (integration session A) with `workspace.onMessage` and the workspace inbox, plus `contacts.local` for cards waiting on a decision. Verified on real replicas (`tests/sync.test.ts`, "shared while Contacts is closed", and the root `tests/inbox.test.ts`). Not run in a browser, the Mac app or on an iPhone.
- No shared API changes are required.

## Remaining gaps

- ~~**Received cards are held in memory.**~~ **Fixed** (integration session A). Cards that arrive while Contacts is closed are held by the workspace inbox. Cards not yet saved or dismissed are kept in `contacts.local` (see [Sharing a card with someone else](#sharing-a-card-with-someone-else)). A card sent to a device where Contacts has never been opened is still lost, because that device has no inbox opt-in and sharing has no resend. The sender sees "Delivered" from the SDK, which proves only that the device received it. The `useContacts` hook itself is not exercised by a test, because no React test renderer is installed. The test calls the same functions it wires.
- **No avatar picking on iPhone.** It needs an image picker module, such as the camera module Photos uses or a library picker. Avatars set on the Mac display on the phone. Avatars use a single `holder`. If that device is gone for good and no other device has fetched the bytes, the photo stays unavailable (initials are shown).
- **Entry edits versus removal:** if one device removes a number while another edits it offline, the removal wins after the merge. The edit is kept only if the removal arrives while the editor is still open.
- **Document budget:** one document per card. A device accepts new document names from peers only while it holds fewer than 1024 documents (plus remembered removals) in that space, across all apps (`MAX_DOCS_PER_SPACE` in the SDK, checked in its source). `documentBudget(data, space)` from `@suite/workspace` reports `byApp.contacts` against it. Large address books (and many permanent deletions) need batching or a different layout.
- No import or export (vCard), no merging of duplicate cards, no groups or labels, no birthdays or postal addresses yet. The contract event carries one email (the first); other emails are on the `choice` object.
- The iPhone screen has no copy-to-clipboard (no clipboard module installed). Values are selectable text instead.
