# Offline Contacts

A searchable address book with names, company and job title, phone numbers, email addresses, avatars, notes and optional Offline Protocol device addresses. Each card is its own replicated document in the personal space, which only the user's own linked devices hold. Every field that can be edited on its own has its own key. Chat, Mail, Meet, Calendar and Sites choose people through a shared contact picker and a read-only interface (`shared/export.ts`).

For example, the Mac changes a name while the phone, offline, changes the number. After they reconnect, both changes are on both devices.

## Features

- Cards with first and last name, company, job title, any number of labelled phones, emails and device addresses, private notes and an avatar.
- Search across every field, with phone numbers matched regardless of spaces and punctuation. Star, trash and restore cards.
- Field-level merges: edits to different fields on different devices both survive, and an editor that is open during a remote change takes in the other device's edits.
- **Share card** sends chosen parts of a card to another person over an encrypted message. Nothing is saved on their side until they choose to.
- An embeddable contact picker for other apps, which tells apart people who share a name.

## Try it

```sh
npm run dev            # then open http://localhost:5173/?profile=contacts-a and ?profile=contacts-b
```

Link the two profiles through **Devices**, then open Contacts in both. Edit a card's name in one and its number in the other while its editor is open, and watch the open editor show "Updated with changes from another device". **Try the picker** opens the picker other apps embed.

## Code layout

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
| `tests/browser.mjs`, `tests/harness/` | Two linked Chromium profiles against the running dev server. The harness mounts the web view directly, for a dev server that does not list Contacts |

## Data model (schema version 1)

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
- **Saving.** The editor keeps the card as it was when editing began (`base`) and the user's draft. `saveContact(data, space, doc, base, next)` writes only keys that differ from `base`, stamps `edited` and flushes once. Nothing is written when nothing changed. The other device's concurrent change to any other key therefore survives.
- **An editor open during a remote change.** When the stored card changes while the editor is open, `useDraft` rebases the draft. Untouched fields take the new value. Touched fields keep the user's value, and both screens show "Updated with changes from another device", naming fields where both sides changed. Notes are merged at character level. An entry another device removed while the user was editing it comes back as a new entry, so the edit is not lost.
- **Validation.** At least one of name, company, phone, email or device address. Phones need three or more digits. Emails need `x@y`. Device addresses must look like `off1…` (lowercased, whitespace removed). Duplicates within a card are refused. Fields are capped at 200 characters, labels at 40, notes at 4000, and each kind at 20 entries.
- **Search.** A local index over the cards this device holds: name, company, title, notes, emails, phones, device addresses and labels. Every word must match. Queries with three or more digits match phone numbers regardless of spaces and punctuation.
- **Avatars.** Bytes never enter a document. The web screen crops the image to a square, downscales it to a 256 px JPEG of at most 192 KiB, stores it with `workspace.files.put` and writes the reference. Another device requests it from the holder with `workspace.files.request` and shows it after `asset_saved`. It retries on `device_linked` or when the holder comes into range, and shows initials until then.
- **Trash and delete.** **Move to trash** is the `trashed` field, so it can be restored and a concurrent edit cannot undo it. **Delete forever** is offered only from Trash and calls `removeDoc`. If another device edits the card offline while the removal is crossing, the SDK revives the card, and both screens show "Restored … edited on another device while being deleted". Removal records count against the space's 1024-name budget for good.
- **Reads.** `readContact`, `listContacts` and every reader in `export.ts` check `hasDoc` or list first, because reading a missing name creates an empty local copy.
- **Flushing.** Every operation flushes before returning. Typing stays in React state until **Save**, so nothing is pending on page hide or app background.
- **No personal space.** The web screen offers **Create workspace**, with a warning that two workspaces cannot be merged later. The iPhone screen asks the user to link from Devices and never creates a space.

## Contacts → Chat, Mail, Meet and Calendar

Contacts owns the cards. Consumers read them through `shared/export.ts` or embed a picker, and never write a Contacts document. Chat, Mail, Meet, Calendar and Sites all do this.

**Pickers.** `web/ContactPicker.tsx` (React DOM) and `ios/ContactPicker.tsx` (React Native). Each default exports `ContactPicker({ workspace, onPick, onCancel, title?, requireAddress?, publish? })`.

- Search, avatars, starred markers.
- Cards that share a name are told apart by a second line: company, else email or phone. If that line also matches, a short device address or card number is added.
- Cards without a device address are shown disabled, or hidden with `requireAddress`.
- A card with several device addresses asks which one to use.
- `onPick(event, choice)` receives the `contacts.selected` contract event `{ v: 1, type: 'contacts.selected', id, displayName, address, email? }`. `email` is the card's first email address, present only when the card has one. The picker also calls `workspace.publish(event)` unless `publish={false}`. `selectionFor` and `publishSelection` in `export.ts` return the event without `email`.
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
- The sender sees "Delivered" on `message_delivered`, "Not delivered" on `message_failed`, or "Waiting for the other device" until then. "Delivered" means the recipient's device received it.
- The recipient's Contacts screen validates the message with `parseCardMessage` and shows "… was shared with you by …". The sender's name is shown when the sender's address is on one of the recipient's cards. Nothing is saved until the recipient chooses **Save to contacts**.
- Saving uses the card ID `r-<shareId>`, so saving the same share twice keeps one card.
- **Contacts closed.** `useContacts` reads shared cards through `workspace.onMessage('contacts', …, CONTACTS_INBOX)`. The workspace saves Contacts' opt-in (`inboxPolicies.contacts` in `@suite/contracts`) when it starts, so even before Contacts is first opened on a device, a card that arrives while Contacts is closed is held (up to 50 messages and 256 KiB) and handed over when Contacts opens.
- **Waiting for a decision.** A received card is kept in Contacts' device-local space `contacts.local` (`contacts.received.<shareId>`, at most 50, oldest dropped) until the user saves or dismisses it. It survives closing Contacts and restarts. Like `chat.local`, the space is neither a peer address nor a group, so linked devices never receive it.

## Dependencies and permissions

No extra packages. The screens use `react`, `react-native`, `lucide-react` (web), `lucide-react-native` (iPhone), `@suite/workspace` (including `@suite/workspace/files` for base64), `@suite/ui` and `@suite/contracts`. No permissions are needed.

## Known limitations

- **No avatar picking on iPhone.** The iPhone client has `react-native-image-picker` and `react-native-camera-kit` (Photos uses both), but the Contacts screen does not use them yet. Avatars set on the Mac display on the phone.
- An avatar has a single holder. If that device is gone for good and no other device has fetched the bytes, the photo stays unavailable and initials are shown.
- If one device removes a number while another edits it offline, the removal wins after the merge. The edit is kept only if the removal arrives while the editor is still open.
- Sharing has no resend. If the inbox drops a held card (more than 50 waiting), it is lost.
- One document per card. A device accepts new document names from peers only while it holds fewer than 1024 documents (plus remembered removals) in that space, across all apps. `documentBudget(data, space)` from `@suite/workspace` reports `byApp.contacts` against it. Very large address books would need batching or a different layout.
- No vCard import or export, no merging of duplicate cards, no groups or labels, no birthdays or postal addresses. The contract event carries one email (the first); other emails are on the `choice` object.
- The iPhone screen has no copy-to-clipboard. Values are selectable text instead.

## Tests

```sh
npx tsx --test apps/contacts/tests/*.test.ts
node apps/contacts/tests/browser.mjs      # needs the running dev server; SHOT=/tmp/contacts saves screenshots
npm run typecheck
```

**In-memory fixture** (`tests/contacts.test.ts`): document layout, saving only changed keys (an unchanged save writes nothing), entry order and removal, validation, `rebaseDraft` in every case above, notes merging in a stale editor, search, star, trash and `removeDoc`, the picker contract with two "Alex Kim" cards, identical twins, readers creating no empty copies, defensive parsing, avatar references, and shared cards carrying only the chosen parts.

**Real SDK in Node** (`tests/sync.test.ts`):

- The phone goes offline. The Mac renames Jo to Josephine while the phone changes `+1 555 0100` to `+1 555 0199`. After reconnecting, both show "Josephine March" with `+1 555 0199`.
- An editor left open on the phone rebases onto the Mac's change and saves its number.
- The same field edited on both devices settles on one value everywhere.
- Numbers and emails added on both devices offline are all kept, in one order. A star and a notes edit merge.
- Edits made offline survive restarts on both devices and merge on reconnect.
- An avatar set on the Mac is fetched by the phone with identical bytes.
- The picker on the phone tells apart two same-name cards made on the Mac and selects the right ID and address.
- A card deleted on the Mac while the phone edits it offline is revived with the phone's edit.
- Sharing between two people: Bob receives Alice's card encrypted, without notes or the omitted number, and saving it twice gives one card in Bob's space and nothing in Alice's.
- A card shared while Bob's Contacts is closed is held across restarts, waits in `contacts.local` without reaching his phone, and is saved once.

**Browser** (`tests/browser.mjs`, two linked Chromium profiles over the SDK's BroadcastChannel tab transport): an open editor on B took in A's rename and kept its own number, and both profiles ended with Josephine March and `+1 555 0199`. B's picker told apart two "Alex Kim" cards and handed over the right address. A photo set on A was fetched and shown on B. Everything survived a reload, with no page or console errors. Two tabs on one origin cannot be separated, so the offline part is covered by the replica tests.

**MacBook and Android phone** (Mac app and the Android release build on a Samsung Galaxy M17, Android 17, linked over shared Wi-Fi with DNS-SD/TCP, SDK `11afca84`, 2026-12-18). The router kept its internet uplink. Separations turned the phone's Wi-Fi off:

- **Sync:** a contact created on the phone appeared on the Mac.
- **Field merge:** with the phone's Wi-Fi off, the Mac renamed the contact and the phone changed its number. About 4 s after reconnecting, both showed *Ada Lovelace* with the new number.

### UI verification

With `npm run dev` running, use `node tests/ui.mjs` from the repository root. The Chromium check passed with a fresh browser SDK profile at 320, 375, 768, 1024 and 1280 px. It checks the opening screen for horizontal overflow. The visual review covered the contact list and new contact editor.

The app suite passed 23 tests on the final run. Typecheck passed. The UI uses the existing Lucide packages. Verify the updated native screens on iPhone and Android and in the packaged Mac client before release.

## Open work

This section tracks checks still to run. It will be removed once they are done.

- [ ] Run the example above on the MacBook and a physical iPhone. Separate them (turn off Local Network permission for the iPhone app, or unplug USB), rename on the Mac, change the number on the iPhone and reconnect.
- [ ] Open the iPhone screen and its picker on a device.
- [ ] Share a card between two people's devices, including while Contacts is closed on the receiving device.
