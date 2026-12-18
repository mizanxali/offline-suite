# Offline Keep

Short notes and checklists with pins, colors, labels, archive and trash. Each note is its own replicated document in the personal space, so the Mac and iPhone can both edit offline and merge their changes when they reconnect.

For example, the Mac adds a checklist item while the phone, offline, checks a different one. After they reconnect, both devices show the new item and the checkmark.

## Features

- Text notes and checklists with a title, a body that merges character by character, and checklist items with stable IDs.
- Check, uncheck, add, edit, move and remove items. Checking an item never changes its position, so unchecking puts it back where it was.
- Pin, color, label, archive and trash notes. Delete forever is offered only from Trash.
- **Send to AI** and **Send selection to AI** hand the note, or the selected text, to [Offline AI](../ai/README.md).
- Clear handling of conflicts: a note deleted on one device while it was edited on another comes back with a "Restored" banner, and an open editor closes if another device deletes the note.

## Try it

```sh
npm run dev            # then open http://localhost:5173/?profile=keep-mac
```

To watch two devices sync in one browser, open `?profile=keep-mac` and `?profile=keep-phone` and link them through **Devices**. The Mac app and the iPhone client include Keep. Rebuild them with `npm run mac:ui` and `npm run ios:registry` after changing the screens.

## Code layout

| Path | Contents |
| --- | --- |
| `shared/schema.ts` | Document layout, note parsing, colors, filtering, content revision |
| `shared/notes.ts` | Portable note operations: create, text edits with rebase, checklist add/check/edit/move/remove, pin, color, labels, archive, trash, delete, AI selection |
| `shared/useKeep.ts` | React hooks for both screens (React only, no DOM or React Native imports): note state, event subscription, throttled flush, merged text fields |
| `web/index.tsx`, `web/keep.css` | macOS and web screen. All CSS is scoped under `.keep` |
| `ios/index.tsx` | React Native iPhone screen |
| `tests/notes.test.ts` | In-memory fixture tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |

## Data model (schema version 1)

One document per note, `keep.note.<id>`, built with `documentId('keep', 'note', id)`. IDs are time plus random base36, because Hermes has no `crypto.randomUUID`. Notes are found with `listDocsByPrefix(data, space, 'keep.note.')`. There is no index document, so concurrent creates never conflict.

| Collection | Type | Contents | Concurrent behavior |
| --- | --- | --- | --- |
| `meta` | map | `v` (int 1), `color` (text), `pinned`, `archived`, `trashed` (bool), `created`, `edited` (int ms) | LWW per key, so a pin and a color change merge |
| `title` | text | Title | Character-level merge |
| `body` | text | Body | Character-level merge |
| `labels` | map | `<label>` → `true`. Removing a label deletes the key | Per label |
| `item_text` | map | `<itemId>` → text | LWW per item |
| `item_done` | map | `<itemId>` → bool | **Completion keyed by stable item ID** |
| `item_order` | map | `<itemId>` → sort key from `orderBetween` | **Ordering separate from completion.** Sorted by (key, id) |
| `item_removed` | map | `<itemId>` → `true` tombstone | Stops a concurrent edit from half-reviving an item |

- **Visible items.** An item is shown when it has an `item_text` entry and no tombstone. The screens group unchecked items before checked ones, but that grouping is display only.
- **Moves and ties.** A move writes only the moved item's key. Two devices that insert at the same place offline can pick the same key. They then sort by ID, and the next insertion between them re-keys the tie.
- **One type per collection.** Each collection name has a single type, because `mapSet` on a text collection silently replaces it.
- **Reads.** `readNote` checks `hasDoc` first, because reading a missing name creates an empty local copy.
- **Removals.** **Trash** is the `trashed` field, so it can be restored and a concurrent edit cannot undo it. **Delete forever** calls `removeDoc`. If another device edits the note offline while the removal is crossing, the SDK brings the whole note back, and the screens mark it with a dismissible "Restored: edited on another device while it was being deleted" banner. Removal records count against the space's 1024-name budget for good, so the screens steer people to Trash.
- **Flushing.** Discrete actions (check, add, move, pin, color, label, trash) flush before returning. Typing is applied per keystroke and flushed on a 500 ms throttle. Pending edits are also flushed when the editor closes, on unmount, on web `visibilitychange`/`pagehide`, and when the iPhone app leaves `active`.
- **Stale drafts.** `editText` applies the user's edit from what they last saw. If another device changed the text meanwhile, the edit is rebased past the remote change instead of overwriting it. The web field keeps the caret in place when a remote edit arrives.
- **No personal space.** The web screen offers **Create workspace**, with a warning that two spaces cannot merge later. The iPhone screen asks the user to link from Devices and never creates a space.

## Keep → AI

`aiSelection(note, selectedText?)` returns the `ai.selection` contract event: `sourceId` is the note's document name, `revision` is an FNV-1a hash of the title, body and items, and `text` is the selection or the whole note. **Send to AI** publishes it with `workspace.publish`. The shell then opens AI with the selection, and AI keeps a durable job record, so a request made on the phone waits while the Mac is away. The revision changes whenever the note's text changes, so a result records which version it summarized.

## Dependencies and permissions

No extra packages. The screens use `react`, `react-native`, `lucide-react` (web), `lucide-react-native` with `react-native-svg` (iPhone), plus `@suite/workspace`, `@suite/ui` and `@suite/contracts`. No permissions are needed.

## Known limitations

- Item text is last-writer-wins per item, not merged by character. Two devices editing the same item's wording keep one version.
- Very long notes can approach the 32 KiB group snapshot limit. Data size warnings surface through the shell's error banner, but Keep does not split notes.
- No drag-to-reorder (step moves and ⌥↑/⌥↓ exist) and no automatic emptying of Trash.

## Tests

```sh
npx tsx --test apps/keep/tests/*.test.ts
npm run typecheck
```

**In-memory fixture** (`tests/notes.test.ts`, no networking): note document and schema version, emoji-safe text edits, stale-edit rebase, checklist operations with position untouched by completion, 80 repeated moves without running out of keys, offline tie repair, pins, colors, labels, archive, trash and `removeDoc`, defensive parsing and the AI revision.

**Real SDK in Node** (`tests/sync.test.ts`, the engine's WebAssembly build behind real workspaces linked over in-memory links):

- The Mac adds "Bread" while the offline phone checks "Eggs". After reconnecting, both show `Milk, [x] Eggs, Bread` and the documents converge.
- Offline body and title edits on both devices merge at character level, emoji included.
- A concurrent reorder and pin on one device plus checks and a color on the other all survive.
- Two offline adds keep both items, in the same order on both devices.
- Conflicting check and uncheck of one item settles on one value everywhere.
- After a durable restart of both replicas, the identity, space, note and checkmarks persist.
- Delete forever on one device while the other edits offline revives the note with the edit.
- Reading an unknown note creates no empty local copy.

**Browser:** headless Chromium against `npm run dev` with one profile created a list, ticked an item, edited the body, added an item and reloaded. Everything persisted with no console errors.

**MacBook and iPhone 16** (Mac app and an iPhone Release build linked over Bonjour/TCP, 2026-12-18):

- **Live sync:** a list made on the Mac appeared on the iPhone at once, and ticks made on the iPhone reached the Mac within seconds.
- **Offline merge:** with the iPhone app's Local Network permission turned off, the Mac showed "Local only / Offline". The Mac added "Hat" while the iPhone ticked "Towel", and neither change crossed for 15 s. After the permission was restored, both devices showed the same list with Hat unchecked and Towel checked.
- **Restart:** quitting and relaunching both apps kept the merged list, and they reconnected without pairing again.
- **USB note:** a USB cable alone keeps the Mac and iPhone connected, even with the phone's Wi-Fi off, because the SDK reaches it over the cable's network interfaces. Separate the devices at the app level for offline tests, or unplug the phone.

**MacBook and Android phone** (Mac app and the Android release build on a Samsung Galaxy M17, Android 17, linked over shared Wi-Fi with DNS-SD/TCP, SDK `11afca84`, 2026-12-18). The router kept its internet uplink. Separations turned the phone's Wi-Fi off:

- **Sync:** notes made on each device appeared on the other within seconds, and the Mac's existing notes arrived when the phone joined.
- **Offline merge:** with the phone's Wi-Fi off, the phone appended to a note's body while the Mac renamed the same note. About 4 s after Wi-Fi returned, both devices showed the new title and the edited body.

### UI verification

With `npm run dev` running, use `node tests/ui.mjs` from the repository root. The Chromium check passed with a fresh browser SDK profile at 320, 375, 768, 1024 and 1280 px. It checks the opening screen for horizontal overflow. The visual review covered search and the note composer.

The app suite passed 16 tests on the final run. Typecheck passed. The UI uses the existing Lucide packages. Verify the updated native screens on iPhone and Android and in the packaged Mac client before release.

## Open work

This section tracks checks still to run. It will be removed once they are done.

- [ ] Repeat the offline merge on the MacBook and iPhone with the router's internet uplink cut, and with two linked browser profiles.
- [ ] Look closely at keyboard and scroll behavior on the iPhone.
- [ ] Release checks: background and resume the iPhone, and have a fresh device join after many notes.
