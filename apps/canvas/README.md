# Offline Canvas

A shared whiteboard with freehand strokes, rectangles, ellipses, lines, arrows and sticky notes, plus pan and zoom, an eraser, undo, colors and widths. Boards live in the personal space. While you draw, linked devices see the stroke live over ephemeral messages. The finished stroke is saved once, in small batch documents, and that durable record replaces the preview.

For example, a sketch drawn on the phone appears on the Mac while it is being drawn, then loads from durable data on the Mac, even if some of the preview packets were lost.

## Features

- Pen, rectangle, ellipse, line, arrow, sticky note and eraser tools, with colors and widths.
- Live previews of strokes being drawn on another device.
- Sticky notes with text that merges character by character, which can be moved, resized, recolored and deleted.
- Pan and zoom from 10% to 800%, with the same board fitted to a phone or a large window.
- Several boards, opened at the most recently used one on every device.
- Undo of your own last stroke, and **Clear** to erase every stroke.

## Try it

```sh
npm run dev            # then open http://localhost:5173/?profile=canvas-a and ?profile=canvas-b
```

Link the two profiles through **Devices**, then open Canvas on both. The second profile opens the most recently edited board by itself. Draw on one and watch the stroke appear on the other.

**Web and macOS.** Tools: H move, P pen, R rectangle, O ellipse, L line, A arrow, N sticky note, E eraser. Scroll to pan; pinch or ⌘/Ctrl+scroll to zoom at the cursor; hold Space or use the middle button to pan with any tool; two fingers on a touch screen pan and zoom. ⌘Z undoes your own last stroke. Esc cancels a stroke. Delete removes the selected note. Notes are moved by their top bar and resized from the corner.

**iPhone.** One finger draws with the selected tool. Two fingers pan and zoom (a second finger cancels a stroke in progress). With **Move**, tap a note to edit it or drag it. Long-press a board chip to rename or delete the board.

## Code layout

| Path | Contents |
| --- | --- |
| `shared/geometry.ts` | Views (pan and zoom), screen/world transforms, pinch, fit, shape paths (SVG path data for both screens), eraser hit-testing |
| `shared/points.ts` | Input sampling, Ramer-Douglas-Peucker simplification, quantization, compact point encoding, `packPoints` (fits a stroke under a size cap) |
| `shared/schema.ts` | Document names, stroke records, notes, boards, parsing, composing visible state from batches |
| `shared/board.ts` | Portable durable operations: boards, batch selection and rollover, `commitStroke` (once per ID), `eraseStrokes`, notes, collaborative text with rebase |
| `shared/preview.ts` | Preview message format, `parsePreview` validation, `PreviewSender` (throttled packets), `PreviewStore` (reassembly and expiry) |
| `shared/session.ts` | `BoardSession`: one open board (durable state, the local stroke being drawn, remote previews, events, serialized writes). Framework free, used by both screens and the Node tests |
| `shared/useCanvas.ts` | React hooks (React only): board list, session lifecycle, shared text field, sync label |
| `web/index.tsx`, `web/canvas.css` | macOS and web screen: SVG with pointer events, HTML sticky notes. CSS is scoped under `.canvas-app` |
| `ios/index.tsx` | React Native screen: `react-native-svg` with `PanResponder`, native note tiles and an editor panel |
| `tests/canvas.test.ts` | Pure logic and in-memory fixture tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |
| `tests/browser.mjs` | Two linked browser profiles in Chromium against the dev server |

## Coordinates

Everything stored uses board ("world") coordinates. At zoom 1, one world unit is one CSS pixel or one iOS point. A view `{x, y, zoom}` maps a world point to the screen as `(w - origin) * zoom`, so the same board renders on a phone and a large window, and a fit view is computed per screen. A pen width is picked in screen pixels and stored in world units (`px / zoom`), so it looks the chosen width when drawn.

Points are stored as integers in steps of `q = 2^e` world units, with `e` from −3 to 3 picked from the zoom while drawing (about one screen pixel per step). Drawing zoomed in keeps detail, and drawing zoomed out costs fewer bytes.

## Data model (schema version 1)

All names come from `documentId('canvas', kind, id)`. `<tag>` is a stable 7-character FNV-1a hash of the device address and `<n>` counts up from 1. IDs are millisecond time plus random base 36 (Hermes has no `crypto.randomUUID`). The time part is monotonic per process, so strokes sort in drawing order.

| Document | Collection | Type | Contents |
| --- | --- | --- | --- |
| `canvas.board.<board>` | `meta` | map | `v` (1), `created`, `edited` (int ms), `deleted` (bool) |
| | `title` | text | Collaborative title |
| `canvas.strokes.<board>.<tag>-<n>` | `meta` | map | `v` |
| | `s` | map | `<strokeId>` → stroke record (text) |
| | `del` | map | `<strokeId>` → erased at (int ms): tombstones this device wrote |
| `canvas.notes.<board>.<tag>-<n>` | `meta` | map | `v` |
| | `pos` | map | `<noteId>` → `"x,y,w,h"` (one value, so a move is atomic) |
| | `color` | map | `<noteId>` → note color key |
| | `made` | map | `<noteId>` → created at |
| | `del` | map | `<noteId>` → deleted at: tombstone |
| | `t.<noteId>` | text | Collaborative note text, at most 500 characters |

**Stroke record:** `1|<tool>|<color>|<width×10>|<e>|<points>`, for example `1|p|1d2b2a|40|0|AAGE…`. Tools are `p` pen, `r` rect, `e` ellipse, `l` line, `a` arrow. Shapes store exactly two points (corners or ends). Points are delta encoded (first absolute), zigzag mapped and written as base-32 digits in a 64-character URL-safe alphabet: 32 characters end a number and 32 continue it, so a step under 16 units is one character. Pen strokes are simplified to half a step (RDP) and quantized. `packPoints` doubles the tolerance, then coarsens the step, until a record fits 3 KiB, so no stroke can outgrow a batch. Unknown versions and malformed records are skipped, not fatal.

**Partitioning and the 32 KiB limit.** A device appends strokes only to its own newest batch. Before a write would take the batch past **12 KiB** (the larger of `docSize` and the `docJson` length), it starts `n+1`. No other device appends to that batch, so the check cannot race. Notes are grouped six per document, with text capped at 500 characters (500 characters of per-keystroke edits cost about 400 bytes on the real engine). Grouping keeps the document count low, since a peer may name at most 1024 documents per space and every app shares that budget. A typical stroke record is 100–600 bytes, so a batch holds about 20–100 strokes.

**Exactly once.** `commitStroke` writes `s[strokeId]` once, after checking that no batch already holds the ID. Writes are serialized so rollover never races itself. A retry finds the record and writes nothing.

**Deletion.** Erasing writes a tombstone `del[strokeId]` into the eraser's own batch, which hides the stroke on every replica, then drops the record from its home batch to reclaim space. Visible strokes = all records − all tombstones. Since strokes are write-once and IDs unique, nothing can revive an erased stroke. Notes use a `del` tombstone and their text is emptied, so a concurrent text edit on another device cannot bring a note back. Boards use a `deleted` field rather than `removeDoc`, so a concurrent edit cannot revive them and no removal records are spent. **Undo** erases this device's latest visible stroke from the current session. **Clear** erases all strokes and keeps notes.

**Other merges.** A note's position is LWW as one value. Color is LWW. Text merges by character, and stale typing is rebased past remote edits. Board `edited` is LWW and is bumped on each stroke, note or erase, so every device opens the most recently used board.

**Flushing.** Each stroke, erase, note add/move/color/delete and rename flushes before returning. Note typing flushes on a 500 ms throttle, on blur and editor close, on web `visibilitychange`/`pagehide`, when the iPhone app leaves `active`, and when the board closes. Reads check `hasDoc` first, so nothing creates empty local copies.

## Preview messages

Sent with `workspace.send(peer, JSON.stringify(packet), true)` to every linked device except this one. A send to a device without a live link is refused at once. That is ignored, because the durable stroke follows.

```ts
{ v: 1, app: 'canvas', type: 'stroke.preview',
  board, stroke,            // IDs
  seq,                      // per stroke, from 0
  phase,                    // 'draw' | 'end' | 'cancel'
  tool, color, width, q,    // as in the stroke record (width in world units)
  from,                     // index of the first point in pts
  pts,                      // encoded points, first one absolute, in steps of 2^q
  total? }                  // 'end' only: points in the stroke
```

- **Sender** (`PreviewSender`): pointer samples closer than 1.5 screen pixels are dropped. The first point goes out at once, then at most one packet per 50 ms, each carrying the points since the last (max 96 per packet, well under 1 KiB). Shapes send both corners and replace the previous packet. `end` flushes and announces the total. `cancel` (Esc, a second finger, app backgrounded) tells peers to drop it.
- **Receiver** (`PreviewStore`): `parsePreview` accepts only valid version-1 canvas packets under 8 KiB with valid IDs, tool, color, width, step, indices and encoding. Sessions also require the sender to be a linked device that owns the stroke. Pen chunks are placed by `from`, so duplicates and reordering are harmless. A lost chunk leaves a straight jump in the preview. Older shape packets (`seq`) are ignored.
- **Expiry and replacement.** A stroke still being drawn expires 3 s after its last packet. An ended one waits up to 10 s for its durable record. The preview is dropped as soon as the durable record (or a tombstone) for its ID loads. IDs that were cancelled, expired or durable are refused afterwards, so a late packet cannot bring a preview back. Limits: 32 strokes, 8 per sender, 20,000 points.

## Dependencies and permissions

No extra packages. Web uses `react` and `lucide-react`. iPhone uses `react-native`, `react-native-svg` and `lucide-react-native`. Both use `@suite/workspace`, `@suite/ui` and `@suite/contracts`. No permissions are needed.

## Known limitations

- No selection or move for strokes (only notes move), no text tool and no redo. Undo covers only this device's strokes from the current session.
- Deleting a board hides it everywhere but keeps its batches. There is no restore screen and no purge.
- Erased records are removed from their home batch, but tombstones (about 30 bytes each) accumulate in the erasers' batches for the life of the board. A compaction that rewrites old batches is not built.
- An erase or note deletion that fails to write leaves the item hidden locally until the board is reopened.
- Remote previews show no author name, only "Another device is drawing".
- Previews go to every linked device, because the SDK has no reliable "live session" signal to narrow them to devices in reach. Those without a live link refuse at once.
- iPhone gestures use `PanResponder`. Simultaneous pinch and pan, pencil and palm handling, and faster rendering of very large boards would need `react-native-gesture-handler` and a GPU renderer such as Skia.
- Large boards render every visible stroke as its own SVG path. Viewport culling exists, but there is no tiling or level of detail.

## Tests

```sh
npx tsx --test apps/canvas/tests/*.test.ts
node apps/canvas/tests/browser.mjs            # needs npm run dev; SHOTS=/tmp/canvas saves screenshots
npm run typecheck
```

**Pure logic and in-memory fixture** (`tests/canvas.test.ts`): view transforms, pinch and fit, sampling, RDP on a 100k-point line without stack overflow, point encoding, `packPoints` keeping a 20,000-point stroke under 3 KiB, stroke records and bad-record skipping, tombstones across batches, preview reassembly from shuffled, duplicated and lost packets, throttling, a durable record replacing a preview, twelve kinds of malformed packet rejected, 160 strokes rolling over into batches of at most 12 KiB, and notes, rename and board deletion.

**Real SDK in Node** (`tests/sync.test.ts`, with real ephemeral messages between engines):

- The phone draws a pen stroke. While it is still drawing, the Mac shows the preview with nothing durable. On finish, the durable stroke loads on the Mac with identical points, the preview is gone, and a fresh Mac session reloads it.
- With two of every three preview packets and the end packet dropped, the Mac shows a partial preview, then the full durable stroke.
- With the phone offline, no preview crosses and sends fail harmlessly. Strokes from both devices and a rectangle all appear on both after reconnect, in one order. Offline edits to one sticky note on both devices merge, and the phone's move survives.
- A stroke erased offline and a note deleted while the other device edited it stay deleted after reconnecting and a durable restart.
- Strokes, an arrow at half-unit precision, an emoji note and its color persist across a durable restart, and so does an undo.
- 150 strokes from one device fill several batches of at most 12.5 KiB, and a replica that was offline for all of it catches up with every stroke in order.

**Browser** (`tests/browser.mjs`, two linked Chromium profiles): while A's mouse is still down, B shows one preview path and "Another device is drawing". After release, B holds the identical durable path. A rectangle and arrow arrive, B's sticky note text reaches A, A's eraser removes a stroke on B, and B reloads with everything intact, with no page or console errors.

**MacBook and Android phone** (Mac app and the Android release build on a Samsung Galaxy M17, Android 17, linked over shared Wi-Fi with DNS-SD/TCP, SDK `11afca84`, 2026-12-18). The router kept its internet uplink. Separations turned the phone's Wi-Fi off:

- **Live:** red strokes drawn on the phone appeared on the Mac, and a blue stroke dragged on the Mac appeared on the phone.

### UI verification

With `npm run dev` running, use `node tests/ui.mjs` from the repository root. The Chromium check passed with a fresh browser SDK profile at 320, 375, 768, 1024 and 1280 px. It checks the opening screen for horizontal overflow. The visual review covered the board toolbar and drawing area.

The app suite passed 18 tests on the final run. Typecheck passed. The UI uses the existing Lucide packages. Verify the updated native screens on iPhone and Android and in the packaged Mac client before release.

## Open work

This section tracks checks still to run. It will be removed once they are done.

- [ ] Run the example above on the MacBook and a physical iPhone: sketch on the phone, watch it live on the Mac, then reload the Mac.
- [ ] Check pinch feel and the drawing frame rate with many strokes on the iPhone.
