# Offline Docs

A plain-text collaborative editor with a document list, titles, autosave and a connection indicator. Typing becomes minimal SDK text insert and delete operations, so two devices can type together, separate, edit the same paragraph and reconnect to identical text that contains both contributions. Emoji, flags and combining marks are handled correctly throughout.

For example, the Mac inserts a word near the start of a paragraph while the iPhone, offline, appends a sentence to it. After they reconnect, both devices hold the same text with both edits.

## Features

- A document list with titles, trash and restore.
- Live typing between devices, with the caret and selection kept in place when another device's edit arrives.
- Offline editing that merges at character level on reconnect.
- Autosave about twice a second, and on leaving the document or the app.
- Long documents split into sections automatically, so they keep syncing past the SDK's snapshot size limit.
- **Ask AI about selection** sends the selected text to [Offline AI](../ai/README.md).

## Try it

```sh
npm run dev            # then open http://localhost:5173/?profile=docs-a and ?profile=docs-b
```

Link the two profiles from **Devices** (create a link code in one, join in the other), then open **Docs** in both and type in the same document.

## Code layout

| Path | Contents |
| --- | --- |
| `web/index.tsx` | macOS app and browser (React). Document list plus an editor |
| `ios/index.tsx` | iPhone (React Native). A list screen and an editor screen |
| `shared/` | Schema, store helpers, diff-to-operations, selection mapping, sections, the `DocSession` controller and React hooks (React only, no DOM or React Native imports) |
| `tests/` | Unit tests, fixture scenarios, real SDK replica scenarios and a Chromium script |

## Data model (schema version 1)

```text
docs.doc.<docId>                    one per document
  map  meta    v: int 1, title: text, created: int ms, trashed: bool
  map  order   <sectionId>: text      orderBetween key
docs.section.<docId>.<sectionId>    one per ordered section
  map  meta    v: int 1, doc: text <docId>
  text body    the section's characters, including its trailing newline
```

- **Text** is the concatenation of section bodies sorted by `(order key, sectionId)`, using code-unit `<` with ties broken by ID. Sections have no separator. A paragraph break is an ordinary `\n` in a body.
- **Title, trash and created** are separate map keys. A rename never touches the body. Concurrent renames resolve last-writer-wins.
- **Trash** is a replicated `trashed` flag, not `removeDoc`. A removal could be revived by a concurrent edit, and a removed name cannot be reopened. Section documents are never removed.
- **Cursor and selection** are never stored or sent.
- The list reads `listDocs` and `docJson`. The editor checks `listDocs` before reading so it does not create empty local copies. A section that is listed in `order` but has not arrived yet reads as empty, and the editor shows "Waiting for N sections".

## How text operations work

**Units.** The SDK's text collection is Loro text. `textInsert(position)` and `textDelete(position, count)` count **Unicode scalar values (code points)**, not UTF-16 units or bytes. Text fields on the web and in React Native report **UTF-16** offsets. Every position in `shared/` is a code point index. Views convert only at the edge with `toUtf16` and `fromUtf16`, and an offset inside a surrogate pair rounds down. A ZWJ family 👨‍👩‍👧 is 5 code points and 8 UTF-16 units. A flag 🇯🇵 is 2 code points and 4 units.

**Field change to operations.** `localEdit(before, after, caret)` strips the common prefix and suffix over code point arrays, so a surrogate pair is never split. The result is one `{start, remove, insert}` edit. Within a run of equal characters, the caret places the edit where it was typed: typing `a` at the start of `aa` is an insert at 0, not at 2. The whole body is never rewritten. `resolve()` turns a document edit into per-section operations. A deletion across a boundary becomes one deletion per section. An insertion exactly on a boundary goes to the earlier section, unless that section ends a paragraph.

**Queue and rebase (`DocSession`).** All store calls run on one serial queue. The queue keeps a `base` model of the sections that always matches the text the editor showed when the next queued keystroke was typed. Before an operation is applied, the session reads the section. If the store has merged text the view has not seen yet, the operation is rebased through a Myers diff, so it lands next to the same characters. After the write, it reads the section back. The engine can merge a peer's frame between the read and the write, because these are separate calls. If that pushed an insertion to the wrong place, the insertion is moved (`repairInsert`). A deletion that hits the same window is detected and triggers a refresh, but it is not moved (see limitations).

**Remote changes and selection.** `data_changed` for the document or any of its sections schedules a refresh. A refresh replaces the editor text only when no local keystroke is in flight. Otherwise it retries after the keystroke is applied. The caret and selection are mapped through every hunk of the remote change. A remote insertion exactly at the caret goes after it. A caret inside deleted text moves to the deletion point. A mapped caret is snapped out of a grapheme cluster with `Intl.Segmenter` where it exists (Hermes lacks it). On the web the session reads the live textarea selection just before applying a change. While an IME is composing (`compositionstart`), remote changes are held back.

**Autosave.** Edits are flushed on a 450 ms throttle, and on blur, `visibilitychange`/`pagehide`, iPhone backgrounding, leaving the document and unmount. "Saved on this device" means flushed locally. Peer receipt is not tracked.

**Sections.** A group snapshot over **32 KiB** does not replicate, and a snapshot carries history too. After a flush, a section over **4 KiB of UTF-8** or **16 KiB compacted** (`docSize`) is split. The cut goes after the paragraph break nearest its middle, then after the nearest space, then at a grapheme boundary. Text is copied into the new section before it is cut from the old one, so an interruption duplicates text and never loses it. Two devices splitting the same section while apart would duplicate it, so only one device restructures (`mayRestructure`): a device with no other linked devices, or the device with the lowest address among itself and the linked devices that are nearby. Devices out of contact never split. A warning appears above 24 KiB, and on `data_doc_size_warning` and `data_doc_unsyncable`.

**Docs → AI.** `session.selectionForAI()` returns `{ v: 1, type: 'ai.selection', sourceId: 'docs.doc.<id>', revision, text }` for an explicit, non-empty selection. `revision` is a deterministic content hash (`fnv1a-…-<length>`), so equal text gives an equal revision on every device. **Ask AI about selection** publishes it with `workspace.publish`, and the shell opens AI with it.

## Dependencies and permissions

No extra packages. Uses `@suite/workspace` (`Documents`, `orderBetween`, `createTestWorkspace`, `createReplicas`), `@suite/ui` (`useWorkspace`, `palette`) and `@suite/contracts` (`documentId`, `ai.selection`). No permissions are needed.

## Known limitations

- **iPhone input.** React Native's controlled `TextInput` has no composition events. A remote change that arrives while Japanese or Chinese marked text is active may disturb it. The caret is restored through a one-shot `selection` prop after remote changes.
- **Deletion race.** The SDK offers only position-based `textInsert`/`textDelete`, so read-then-write is never atomic against incoming merges. A deletion whose read and write are split by a peer's merge can remove the wrong adjacent characters. It is detected and the view refreshes, but it is not repaired. Insertions are repaired. Conditional or cursor-anchored edits in the SDK would remove the race.
- **Split edge cases.** A peer's unflushed edit (under 450 ms old) to a tail being moved lands at the split point instead of in the new section. Nothing is lost. A peer can briefly see duplicated or missing tail text until both section documents and the order map arrive. Old section history is not compacted away after a split.
- **Document budget.** Each document uses 1 + N SDK documents, at about 4 KiB of text per section, toward the SDK's 1024-document peer ceiling per space.
- **Not built:** formatting, remote cursors, search and export.

## Tests

```sh
npx tsx --test apps/docs/tests/*.test.ts
node apps/docs/tests/browser.mjs  # needs npm run dev; real SDK in Chromium
npm run typecheck
```

| Suite | Kind | Covers |
| --- | --- | --- |
| `tests/text.test.ts` | Pure logic | Code point and UTF-16 units, surrogate pairs, ZWJ, flags, combining marks, caret-aware diffing, Myers diff fuzz (3000 cases), caret mapping, rebase, section resolution and splitting, schema, AI revision, restructure policy |
| `tests/session.test.ts` | In-memory fixture | Create, list, rename and edit. Autosave flushes once per burst and again on close. Reopen restores text and title. A remote store change moves the open editor's selection. A keystroke rebases over unread store text. Changes are held during composition. Trash and restore. AI selection. Sections stay under budget, including an edit across a boundary |
| `tests/convergence.test.ts` | Real SDK in Node (two linked replicas) | Type together, separate, edit different parts of one paragraph (with 🌊 and 👨‍👩‍👧), reconnect to identical text with both edits and the caret after its own word. Same-word concurrent keystrokes. Offline ZWJ deletion against backspacing near a flag. Durable restart keeps merged text and title. Sections split and an offline edit on each side merges. Stress: 24 words typed at random places from both sides while connected all survive intact |
| `tests/browser.mjs` | Real SDK in Chromium (two linked profiles) | Typing in both directions with emoji, the caret kept at the end, simultaneous typing into two parts of one paragraph merging on both, and a reload restoring merged text, with no page errors |

**MacBook and iPhone 16** (Mac app and an iPhone Release build linked over Bonjour/TCP, 2026-12-18):

- **Live typing:** a title and paragraph typed on the Mac appeared on the iPhone. Text typed on the iPhone with 🍪 appeared on the Mac within 3 s.
- **Offline merge:** with the iPhone app's Local Network permission turned off, the Mac showed "Offline". The Mac inserted "early" near the start of a paragraph while the iPhone appended a sentence ending in 👨‍👩‍👧, and neither edit crossed. After reconnecting, both devices held the same 105-byte text containing both edits, compared byte for byte.
- **Restart:** quitting and relaunching both apps restored the identical title and text, and they reconnected automatically.

**MacBook and Android phone** (Mac app and the Android release build on a Samsung Galaxy M17, Android 17, linked over shared Wi-Fi with DNS-SD/TCP, SDK `11afca84`, 2026-12-18). The router kept its internet uplink. Separations turned the phone's Wi-Fi off:

- **Sync:** text typed on the phone reached the Mac, and emoji, including a joined family emoji, arrived intact.
- **Offline merge:** with the phone's Wi-Fi off, the Mac inserted at the start and the phone typed at the end twice. After reconnecting, both devices held identical text with all three edits. The phone's caret stayed in place after the remote insert.

### UI verification

With `npm run dev` running, use `node tests/ui.mjs` from the repository root. The Chromium check passed with a fresh browser SDK profile at 320, 375, 768, 1024 and 1280 px. It checks the opening screen for horizontal overflow. The visual review covered the document list and writing surface.

The app suite passed 28 tests on the final run. Typecheck passed. The UI uses the existing Lucide packages. Verify the updated native screens on iPhone and Android and in the packaged Mac client before release.

## Open work

This section tracks checks still to run. It will be removed once they are done.

- [ ] Repeat the offline merge on the MacBook and iPhone with the router's internet uplink cut.
- [ ] Check where the iPhone caret lands after a remote edit, and typing with composing keyboards (Japanese or Chinese) on the iPhone.
