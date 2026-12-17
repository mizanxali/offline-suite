# Offline Keep

Short notes and checklists with pins, colors, labels, archive and trash. Each note is its own replicated document in the personal space. The Mac and iPhone can edit offline and merge after reconnecting.

**First demo.** The Mac adds a checklist item while the phone checks a different item offline. After reconnecting, both devices show the new item and the checkmark. This passes against the real SDK engine in Node and on a physical MacBook and iPhone 16 (see [Test results](#test-results)).

## Layout

| Path | Contents |
| --- | --- |
| `shared/schema.ts` | Document layout, note parsing, colors, filtering, content revision |
| `shared/notes.ts` | Portable note operations: create, text edits with rebase, checklist add/check/edit/move/remove, pin, color, labels, archive, trash, delete, AI selection |
| `shared/useKeep.ts` | React hooks for both screens (React only, no DOM or React Native imports): note state, event subscription, throttled flush, merged text fields |
| `web/index.tsx`, `web/keep.css` | macOS and web screen. All CSS is scoped under `.keep` |
| `ios/index.tsx` | React Native iPhone screen |
| `tests/notes.test.ts` | In-memory fixture tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |

## Run

```sh
npm run dev            # then open http://localhost:5173/?profile=keep-mac
npx tsx --test apps/keep/tests/*.test.ts
npm run typecheck
```

For a two-peer browser check, use profiles `?profile=keep-mac` and `?profile=keep-phone`. Link them through **Devices** first. The Mac app picks up the screen on the next `npm run mac:ui`. The iPhone picks it up on the next `npm run ios:registry` (the integration session runs both).

## Document schema (version 1)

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

- **Visible items.** An item is shown when it has an `item_text` entry and no tombstone. Checking an item never writes its position. Unchecking it restores its place. The screens group unchecked items before checked ones, but that grouping is display only.
- **Moves and ties.** A move writes only the moved item's key. Two devices that insert at the same place offline can pick the same key. They then sort by ID, and the next insertion between them re-keys the tie (tested).
- **One type per collection.** Each collection name has a single type, because `mapSet` on a text collection silently replaces it.
- **Reads.** `readNote` checks `hasDoc` first, because reading a missing name creates an empty local copy.
- **Removals.** **Trash** is the `trashed` field, so it can be restored and a concurrent edit cannot undo it. **Delete forever** (only offered from Trash) calls `removeDoc`. If another device edits the note offline while the removal is crossing, the SDK brings the whole note back. The screens mark a revived note with a dismissible "Restored: edited on another device while it was being deleted" banner. A peer's removal closes an open editor and shows "A note was deleted on another device". Removal records count against the space's 1024-name budget for good, so the screens steer people to Trash.
- **Flushing.** Discrete actions (check, add, move, pin, color, label, trash) flush before returning. Typing is applied per keystroke and flushed on a 500 ms throttle. Pending edits are also flushed when the editor closes, on unmount, on web `visibilitychange`/`pagehide`, and when the iPhone app leaves `active`. `workspace.onEvent` is unsubscribed on unmount.
- **Stale drafts.** `editText` applies the user's edit from what they last saw. If another device changed the text meanwhile, the edit is rebased past the remote change instead of overwriting it. The web field keeps the caret in place when a remote edit arrives.
- **No personal space.** The web screen explains the situation and offers **Create workspace** with a warning that two spaces cannot merge later. The iPhone screen asks the user to link from Devices and never creates a space.

## Keep → AI

`aiSelection(note, selectedText?)` returns the `ai.selection` contract event: `sourceId` is the note's document name, `revision` is an FNV-1a hash of the title, body and items, and `text` is the selection or the whole note. Both editors have **Send to AI** or **Send selection to AI**, which calls `workspace.publish`. The event is in-process and transient, and nothing consumes it until the AI app exists. The revision changes whenever the note's text changes (tested), so a result can keep the revision it summarized.

## Dependencies

No new packages. The screens use packages the clients already install: `react`, `react-native`, `lucide-react` (web), `lucide-react-native` with `react-native-svg` (iPhone), plus `@suite/workspace`, `@suite/ui` and `@suite/contracts`. No permissions are needed.

## Test results

Run on 2026-12-18 with suite commit `8586a6d` (plus uncommitted work in progress) and SDK checkout `11afca84`.

**In-memory fixture** (`createTestWorkspace`, no networking or merging): 8/8 pass in `tests/notes.test.ts`.
- note document and schema version, emoji-safe text edits
- stale-edit rebase
- checklist add, check, uncheck, step moves and removal, with position untouched by completion
- 80 repeated moves without running out of keys
- offline tie repair
- pins, colors, labels, archive, trash and `removeDoc`
- defensive parsing
- AI revision

**Real SDK in Node** (`createReplicas` from `@suite/workspace/replicas`: the engine's WebAssembly build behind real `Workspace`s, linked into one personal space over in-memory links): 8/8 pass in `tests/sync.test.ts`.
- **First demo:** Mac adds "Bread" while the offline phone checks "Eggs". After reconnecting, both show `Milk, [x] Eggs, Bread` and `docJson` converges.
- Offline body and title edits on both devices merge at character level, emoji included.
- A concurrent reorder and pin on one device plus checks and a color on the other all survive.
- Two offline adds keep both items, in the same order on both devices.
- Conflicting check and uncheck of one item settles on one value everywhere.
- After a durable restart of both replicas, the identity, space, note and checkmarks persist.
- Delete forever on one device while the other edits offline revives the note with the edit, and `data_changed` fires.
- Reading an unknown note creates no empty local copy.

**Browser, web client only:** a headless Chromium (Playwright) run against `npm run dev` with `?profile=keep-mac` and a real browser SDK node, single profile. It created a list, ticked an item from the card, edited the body, added an item in the editor and reloaded. Everything persisted and there were no console errors. No two-profile browser sync was run.

**Physical devices, 2026-12-18:** the native Mac app (`npm run mac:build`) and a Release build on a physical iPhone 16, linked over Bonjour/TCP with a pasted link code. Driven by macOS accessibility and WebDriverAgent.
- **Live sync, Mac ↔ iPhone: pass.** A list made on the Mac appeared on the iPhone at once. Ticks made on the iPhone reached the Mac within seconds.
- **First demo: pass.** The devices were separated by turning off the iPhone app's Local Network permission. The Mac then showed "Local only / Offline" with no peer sockets. The Mac added "Hat" while the iPhone ticked "Towel", and for 15 s neither change crossed. After restoring the permission, both devices showed Hat unchecked and Towel checked, with identical lists.
- **Restart: pass.** Quitting and relaunching both apps kept the merged list, and they reconnected without pairing again.
- **USB cable note:** a USB cable alone keeps the Mac and iPhone connected. With the phone's Wi-Fi off, the SDK still reached it over the cable's network interfaces (`en12` "iPhone USB" and `anri0` CoreDevice). Separate the devices at the app level for offline tests, or unplug the phone.
- **Internet:** the router uplink stayed connected during this run. It was not tested with the uplink cut.

**Not run:** the iPhone simulator. Typecheck: `npm run typecheck` passes for the whole project.

## Remaining integration work

- [x] Integration session: `npm run mac:build`, `npm run ios:registry` and an iOS Release build, to include Keep.
- [x] Run the first demo on the MacBook and physical iPhone, separating them offline, and record the result. Still to do: repeat it with the router uplink cut, and with two linked browser profiles.
- [x] Run the iPhone screen on a device. Lists render, checkboxes, reorder and remove controls are present and ticking works. The keyboard and scroll behavior still need a closer look.
- [ ] Release checks: restart both clients, background and resume the iPhone, and test a fresh device joining after many notes.
- [ ] Item text is LWW per item, not character-merged. Concurrent edits to the same item's wording keep one version. Upgrade to per-item text collections if needed.
- [ ] Very long notes can approach the 32 KiB group snapshot limit. Data size warnings surface through the shell's error banner, but Keep does not split notes.
- [ ] The AI app needs to consume `ai.selection`. A durable request record may be needed so phone requests survive while the Mac is away.
- [ ] Optional: drag-to-reorder (step moves and ⌥↑/⌥↓ exist today) and emptying Trash after N days.

## Shared API notes for the Workspace session

- No blocking requests. Keep uses `createTestWorkspace`, `createReplicas`, `textEdit`, `orderBetween`, `hasDoc` and `listDocsByPrefix`. It has no app-local adapter.
- `editText` in `shared/notes.ts` includes a small rebase of a stale local edit over a remote one (`rebase`). If more apps need it, `applyTextEdit` could gain a rebasing variant instead of returning false.
