# Offline Docs

A plain-text collaborative editor with a document list, titles, autosave and a connection indicator. Typing becomes minimal SDK text insert and delete operations. Two devices can type together, separate, edit the same paragraph and reconnect to identical text. Formatting is not built yet: text convergence comes first.

| Entry | Platform |
| --- | --- |
| `web/index.tsx` | macOS app and browser (React). Document list plus an editor |
| `ios/index.tsx` | iPhone (React Native). A list screen and an editor screen |
| `shared/` | Schema, store helpers, diff-to-ops, selection mapping, sections, the `DocSession` controller and React hooks (React only, no DOM or RN imports) |
| `tests/` | Unit tests, fixture scenarios, real SDK replica scenarios and a Chromium script |

No new dependencies. Uses `@suite/workspace` (`Documents`, `orderBetween`, `createTestWorkspace`, `createReplicas`), `@suite/ui` (`useWorkspace`, `palette`) and `@suite/contracts` (`documentId`, `ai.selection`).

## Run

```sh
npm run dev                     # then open http://localhost:5173/?profile=docs-a and ?profile=docs-b
npx tsx --test apps/docs/tests/*.test.ts
npm run typecheck
node apps/docs/tests/browser.mjs  # needs the dev server running; real SDK in Chromium
```

To try sync in a browser, link the two profiles from **Devices** (create a link code in one, join in the other), then open **Docs** in both. The Mac app picks the module up with `npm run mac:ui`. The iPhone picks it up at the next registry generation. Both are integration steps (see below).

## Document schema (version 1)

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
- **Trash** is a replicated `trashed` flag, not `removeDoc`. A removal can be revived by a concurrent edit, and a removed name cannot be reopened. Section documents are never removed.
- **Cursor and selection** are never stored or sent.
- The list reads `listDocs` and `docJson`. The editor checks `listDocs` before reading so it does not create empty local copies. A section that is listed in `order` but has not arrived yet reads as empty, and the editor shows "Waiting for N sections".

## How text operations work

**Units.** The SDK's text collection is Loro text. `textInsert(position)` and `textDelete(position, count)` count **Unicode scalar values (code points)**, which is `len_unicode` in `crates/offline-protocol-data/src/doc.rs`. They do not count UTF-16 units or bytes. Text fields on the web and in React Native report **UTF-16** offsets. Every position in `shared/` is a code point index. Views convert only at the edge with `toUtf16` and `fromUtf16`, and an offset inside a surrogate pair rounds down. A ZWJ family 👨‍👩‍👧 is 5 code points and 8 UTF-16 units. A flag 🇯🇵 is 2 code points and 4 units. Tests cover both, and also cover a base letter plus a combining accent.

**Field change to operations.** `localEdit(before, after, caret)` strips the common prefix and suffix over code point arrays, so a surrogate pair is never split. The result is one `{start, remove, insert}` edit. Within a run of equal characters, the caret places the edit where it was typed. For example, typing `a` at the start of `aa` is an insert at 0, not at 2. The whole body is never rewritten. `resolve()` turns a document edit into per-section operations. A deletion across a boundary becomes one deletion per section. An insertion exactly on a boundary goes to the earlier section, unless that section ends a paragraph.

**Queue and rebase (`DocSession`).** All store calls run on one serial queue. The queue keeps a `base` model of the sections, and it always matches the text the editor showed when the next queued keystroke was typed. Before an operation is applied, the session reads the section. If the store has merged text the view has not seen yet, the operation is rebased through a Myers diff, so it lands next to the same characters. **After** the write it reads the section back. The engine can merge a peer's frame *between* the read and the write, because these are separate calls in the browser worker and in the Node harness. If that pushed an insertion to the wrong place, the insertion is moved (`repairInsert`). Without this, live concurrent typing produced `aMAC🍎EPHON📱b`. That was found by the real SDK test and is fixed. A deletion that hits the same window is detected and triggers a refresh, but it is not moved (see gaps).

**Remote changes and selection.** `data_changed` for the document or any of its sections schedules a refresh. A refresh replaces the editor text only when no local keystroke is in flight. Otherwise it retries after the keystroke is applied. The caret and selection are mapped through every hunk of the remote change, not just the outer range. A remote insertion exactly at the caret goes after it. A caret inside deleted text moves to the deletion point. A mapped caret is snapped out of a grapheme cluster with `Intl.Segmenter` where it exists, which Hermes lacks. On the web the session reads the live textarea selection just before applying a change. While an IME is composing (`compositionstart`), remote changes are held back.

**Autosave.** Edits are flushed on a 450 ms throttle (about twice a second), and on blur, `visibilitychange`/`pagehide`, iPhone backgrounding, leaving the document and unmount. "Saved on this device" means flushed locally. Peer receipt is not tracked.

**Sections.** A group snapshot over **32 KiB** does not replicate (`MAX_SYNC_BLOB_BYTES` in `crates/offline-protocol/src/protocol/data_sync.rs`), and a snapshot carries history too. After a flush, a section over **4 KiB of UTF-8** or **16 KiB compacted** (`docSize`) is split. The cut goes after the paragraph break nearest its middle, then after the nearest space, then at a grapheme boundary. Text is copied into the new section before it is cut from the old one, so an interruption duplicates text and never loses it. Splitting moves text, so two devices splitting the same section while apart would duplicate it. Only one device restructures (`mayRestructure`): a device with no other linked devices, or the device with the lowest address among itself and the linked devices that are nearby. Devices out of contact never split. A warning appears above 24 KiB, and on `data_doc_size_warning` and `data_doc_unsyncable`.

**Docs → AI.** `session.selectionForAI()` returns `{ v: 1, type: 'ai.selection', sourceId: 'docs.doc.<id>', revision, text }` for an explicit, non-empty selection. `revision` is a deterministic content hash (`fnv1a-…-<length>`), so equal text gives an equal revision on every device. The web view's **Ask AI about selection** button publishes it with `workspace.publish`. AI itself is not built.

## Test results

Run on 2026-12-18 on macOS (Apple Silicon), Node 24.18.1, SDK checkout `11afca84`.

| Suite | Kind | Result |
| --- | --- | --- |
| `tests/text.test.ts` (13) | Pure logic | Pass. Code point and UTF-16 units, surrogate pairs, ZWJ, flags, combining marks, caret-aware diffing, Myers diff fuzz (3000 cases), caret mapping, rebase, section resolution and splitting, schema, AI revision, restructure policy |
| `tests/session.test.ts` (9) | **In-memory fixture** (`createTestWorkspace`, one device, no merge or persistence) | Pass. Create, list, rename and edit. Autosave flushes once per burst and again on close. Reopen restores text and title and starts the caret at 0. A remote store change moves the open editor's selection. A keystroke rebases over unread store text. Changes are held during composition. Trash and restore. AI selection. Sections stay under budget, including an edit across a boundary |
| `tests/convergence.test.ts` (6) | **Real SDK in Node** (`createReplicas`: the web binding's WASM engine and Loro, two linked replicas over in-memory links) | Pass in all 18 runs after the repair fix (the stress case was added for the last 10). First demo: type together, phone goes offline, Mac and phone edit different parts of one paragraph (with 🌊 and 👨‍👩‍👧), reconnect, identical text with both edits in both editors and both stores, and the phone's caret stays after its own word. Same-word concurrent keystrokes. Offline ZWJ deletion against backspacing near a flag. Durable restart of both replicas keeps merged text and title. Leader splits into sections and an offline edit on each side merges. Stress: 24 words typed at random places from both sides while connected all survive intact |
| `tests/browser.mjs` | **Real SDK in Chromium** (Vite dev server, durable profiles `docs-a`/`docs-b` linked through Devices over the BroadcastChannel tab transport) | Pass, 5 of 5 runs. A→B typing with emoji, B→A typing with A's caret kept at the end, simultaneous typing into two parts of one paragraph merges on both, B reload restores merged text, no page errors. Tabs on one origin cannot be separated, so the network break is covered by the Node replicas |
| `npm run typecheck` | Whole project | Pass (exit 0). Docs tests also type-check under the root config |

**Physical devices, 2026-12-18:** the native Mac app (`npm run mac:build`) and a Release build on a physical iPhone 16, linked over Bonjour/TCP. Driven by macOS accessibility and WebDriverAgent.
- **Live typing: pass.** A title and paragraph typed on the Mac appeared on the iPhone. Text typed on the iPhone with 🍪 appeared on the Mac within 3 s.
- **First demo: pass.** The devices were separated by turning off the iPhone app's Local Network permission. The Mac then showed "Offline". The Mac inserted "early" near the start of the paragraph while the iPhone appended a sentence ending in 👨‍👩‍👧, and neither edit crossed. After reconnecting, both devices held the same 105-byte text containing both edits (compared byte for byte).
- **Restart: pass.** Quitting and relaunching both apps restored the identical title and text, and they reconnected automatically.
- **Not checked on the device:** where the iPhone caret lands after a remote edit, and input with composing keyboards (Japanese or Chinese).
- **Internet:** the router uplink stayed connected during this run.

**Not run:** iPhone simulator, WebRTC Direct transport.

## Remaining integration work and gaps

- **Integration session:** done for the Mac app and physical iPhone (see above). Still to do: repeat the demo with the router uplink cut, and check caret placement on the iPhone.
- **iPhone input:** React Native's controlled `TextInput` has no composition events. A remote change that arrives while Japanese or Chinese marked text is active may disturb it. The caret is restored through a one-shot `selection` prop after remote changes, and needs a device check.
- **Deletion race:** a deletion whose read and write are split by a peer's merge can remove the wrong adjacent characters. It is detected (and the view refreshes) but not repaired. Insertions are repaired.
- **Split edge cases:** a peer's unflushed edit (under 450 ms old) to a tail being moved lands at the split point instead of in the new section. Nothing is lost. A peer can briefly see duplicated or missing tail text until both section documents and the order map arrive. Old section history is not compacted away, so a section with heavy edit history stays near its compacted size after a split. Rolling it over to a fresh document is not implemented.
- **1024 documents:** each document uses 1 + N SDK documents, at about 4 KiB of text per section. That counts toward the SDK's 1024-document peer ceiling per space.
- **Not built:** formatting, remote cursors (they would go over ephemeral messages), search, export and highlighting merged edits for the launch video.

### Requests for the Workspace session and SDK

1. **Atomic or anchored text edits.** The SDK only offers position-based `textInsert`/`textDelete`, so read-then-write is never atomic against incoming merges. Docs works around this with a read-back repair. A conditional edit (apply only if the text version matches) or Loro cursor-anchored insert and delete in `Documents` would remove the race, including for deletions.
2. **Map key listing.** There is no `mapKeys`, so `order` is read through `docJson`. That is fine now, but a typed accessor would avoid parsing the whole document on each refresh.
3. **Composition-safe RN input** guidance, or a shared text field wrapper, if other apps (Keep, Mail drafts) hit the same IME issue.
