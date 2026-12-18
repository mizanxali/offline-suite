# Offline Canvas

A shared whiteboard: freehand strokes, rectangles, ellipses, lines, arrows and sticky notes, with pan and zoom, eraser, undo, colors and widths. Boards live in the personal space. While you draw, linked devices see the stroke live over ephemeral messages. The finished stroke is saved once, in small batch documents, and that durable record replaces the preview.

**First demo.** Sketch on the phone and the Mac shows the stroke while you draw, then loads it durably, even when preview packets are lost. This passes against the real SDK engine in Node, and between two real browser SDK profiles in Chromium. It has **not** been run on the Mac app or an iPhone (see [Test results](#test-results)).

## Layout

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

## Run

```sh
npm run dev            # shared server; open http://localhost:5173/?profile=canvas-a and ?profile=canvas-b
npx tsx --test apps/canvas/tests/*.test.ts
node apps/canvas/tests/browser.mjs            # needs the dev server; SHOTS=/tmp/canvas saves screenshots
npm run typecheck
```

For a two-peer browser check, link `?profile=canvas-a` and `?profile=canvas-b` through **Devices**, then open Canvas on both. The second profile opens the most recently edited board by itself.

**Web controls.** Tools: H move, P pen, R rectangle, O ellipse, L line, A arrow, N sticky note, E eraser. Scroll to pan; pinch or ⌘/Ctrl+scroll to zoom at the cursor; hold Space or use the middle button to pan with any tool; two fingers on a touch screen pan and zoom. ⌘Z undoes your own last stroke. Esc cancels a stroke. Delete removes the selected note. Notes are moved by their top bar and resized from the corner.

**iPhone controls.** One finger draws with the selected tool. Two fingers pan and zoom (a second finger cancels a stroke in progress). With **Move**, tap a note to edit it or drag it. Long-press a board chip to rename or delete the board.

## Coordinates

Everything stored uses board ("world") coordinates. At zoom 1 one world unit is one CSS pixel or one iOS point. A view `{x, y, zoom}` maps a world point to the screen as `(w - origin) * zoom`, so the same board renders on a phone and a large window, and a fit view is computed per screen. Zoom is 10% to 800%. A pen width is picked in screen pixels and stored in world units (`px / zoom`), so it looks the chosen width when drawn.

Points are stored as integers in steps of `q = 2^e` world units, with `e` from −3 to 3 picked from the zoom while drawing (`qForZoom`: about one screen pixel per step). Drawing zoomed in keeps detail, and drawing zoomed out costs fewer bytes.

## Document schema (version 1)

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

**Partitioning and the 32 KiB limit.** A device appends strokes only to its own newest batch. Before a write would take the batch past **12 KiB** (the larger of `docSize` and the `docJson` length), it starts `n+1`. No other device appends to that batch, so the check cannot race. On the real SDK, `docSize` tracked the JSON length within a few percent for this incompressible payload. Notes are grouped six per document, with text capped at 500 characters. Measured on the real engine, 500 characters of per-keystroke edits cost about 400 bytes. Grouping keeps the document count low, since a peer may name at most 1024 documents per space and every app shares that budget. A typical stroke record is 100–600 bytes, so a batch holds about 20–100 strokes.

**Exactly once.** `commitStroke` writes `s[strokeId]` once, after checking that no batch already holds the ID. The session passes its loaded index to skip the scan, and writes are serialized so rollover never races itself. A retry finds the record and writes nothing (tested).

**Deletion.** Erasing writes a tombstone `del[strokeId]` into the eraser's own batch, which hides the stroke on every replica, then drops the record from its home batch to reclaim space. Visible strokes = all records − all tombstones. Since strokes are write-once and IDs unique, nothing can revive an erased stroke. Notes use a `del` tombstone and their text is emptied. A concurrent text edit on another device cannot bring a note back (tested). Boards use a `deleted` field rather than `removeDoc`, so a concurrent edit cannot revive them and no removal records are spent. **Undo** erases this device's latest visible stroke from the current session. **Clear** erases all strokes and keeps notes.

**Other merges.** A note's position is LWW as one value. Color is LWW. Text merges by character. Stale typing is rebased past remote edits, as in Keep. Board `edited` is LWW and is bumped on each stroke, note or erase, so every device opens the most recently used board.

**Flushing.** Each stroke, erase, note add/move/color/delete and rename flushes before returning. Note typing flushes on a 500 ms throttle, on blur and editor close, on web `visibilitychange`/`pagehide`, when the iPhone app leaves `active`, and when the board closes. Reads check `hasDoc` first, so nothing creates empty local copies.

## Preview messages

Sent with `workspace.send(peer, JSON.stringify(packet), true)` to every linked device except this one. A send to a device without a live link is refused at once ("an ephemeral send needs a live direct link"). That is ignored, because the durable stroke follows.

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
- **Receiver** (`PreviewStore`): `parsePreview` accepts only valid version-1 canvas packets under 8 KiB with valid IDs, tool, color, width, step, indices and encoding. Sessions also require the sender to be in the linked-device roster and to own the stroke. Pen chunks are placed by `from`, so duplicates and reordering are harmless. A lost chunk leaves a straight jump in the preview. Older shape packets (`seq`) are ignored.
- **Expiry and replacement.** A stroke still being drawn expires 3 s after its last packet. An ended one waits up to 10 s for its durable record. The preview is dropped as soon as the durable record (or a tombstone) for its ID loads. IDs that were cancelled, expired or durable are refused afterwards, so a late packet cannot bring a preview back. Limits: 32 strokes, 8 per sender, 20,000 points.

## Dependencies

No new packages. Web uses `react` and `lucide-react`. iPhone uses `react-native`, `react-native-svg` (already in `clients/ios`) and `lucide-react-native`, plus `@suite/workspace`, `@suite/ui` and `@suite/contracts`. No permissions are needed.

## Test results

Run on 2026-12-18 with suite commit `1ab0754` (plus uncommitted work from parallel sessions) and SDK checkout `11afca84`.

**Pure logic and in-memory fixture** (`createTestWorkspace`, no networking or merging): **12/12 pass** in `tests/canvas.test.ts`.
- Screen/world round-trip, zoom at cursor, pan, pinch, clamping. Fitting one board to a phone and a Mac window.
- Sampling, RDP within tolerance (a 100k-point line without stack overflow), quantization and step choice from zoom.
- Point encoding round-trip, compactness and rejection of malformed text. `packPoints` keeps a 20,000-point stroke under 3 KiB.
- Stroke records round-trip, and bad records (version, tool, color, width, step, shape point count) are skipped.
- Tombstones hide a stroke from another device's batch.
- Preview reassembly: shuffled and duplicated packets rebuild the full stroke. Losing every third packet and the end packet still draws in order, then expires. A late packet after expiry is refused. Throttling: ≤ 1 packet per 50 ms, each < 1 KiB.
- The durable record replaces a preview, older shape packets are ignored, a stranger cannot write into another sender's stroke, cancel drops at once, and per-sender limits apply.
- `parsePreview` rejects twelve kinds of malformed packets, non-JSON and oversized messages.
- 160 strokes roll over into several batches, each ≤ 12 KiB, and a repeated commit writes nothing. Erasing 150 strokes spreads tombstones across batches within budget.
- Notes roll over at 6 per document, the text cap holds, and note deletion, board rename and board deletion work.

**Real SDK in Node** (`createReplicas`: the engine's WebAssembly build behind real `Workspace`s, linked into one personal space over in-memory links): **6/6 pass** in `tests/sync.test.ts`. `createReplicas` carries real ephemeral messages between engines, so previews are tested end to end. An ephemeral send to an offline replica is refused, as on a device.
- **First demo:** the phone draws a pen stroke. While it is still drawing, the Mac's session shows the preview (≥ 50 points, not ended, nothing durable). On finish, the durable stroke loads on the Mac with identical points and the preview is gone. A fresh Mac session reloads it from durable data.
- **Lost previews:** two of every three preview packets and the end packet are dropped. The Mac shows a partial preview (< half the points), then the full durable stroke, with no preview left.
- **Offline and reconnect:** with the phone offline, no preview crosses and sends fail harmlessly. Concurrent pen strokes on both and a rectangle on the Mac all appear on both after reconnect, in one order. Offline edits to one sticky note on both devices merge to `Big Launch plan`, and the phone's move survives.
- **Deletes survive:** the phone erases (hit-tested) a Mac stroke offline. The Mac deletes a note that the phone edits offline. After reconnect and a **durable restart of both replicas**, the stroke and note stay deleted and the Mac's new stroke is kept.
- **Durable restart:** strokes, an arrow quantized at half units (drawn at zoom > 1), an emoji note and its color persist. Undo erased the arrow and that also persists.
- **Many strokes:** 150 strokes from one device fill 3+ batches, each ≤ 12.5 KiB by both `docSize` and JSON length (limit 32 KiB). A replica that was offline for all of it catches up with every stroke in order.

**Browser, web client** (`tests/browser.mjs`): **pass.** Headless Chromium (Playwright) against the shared `npm run dev` server, with two real browser SDK profiles (`canvas-a`, `canvas-b`) linked through Devices with a link code over the BroadcastChannel tab transport.
- B opens the board A created.
- While A's mouse is still down, B shows one preview path and "Another device is drawing" with nothing durable. After release, B holds the identical durable path and the preview is gone.
- Rectangle and arrow arrive.
- B's sticky note text reaches A.
- A's eraser removes the stroke on B.
- B reloads from its durable store with the strokes and note text intact.
- No page or console errors.

Screenshots were checked by eye. This cannot separate the two tabs offline, which the replica tests cover.

**Typecheck:** `npm run typecheck` passes for the whole project at the time of writing.

**Not run (unverified):** the native Mac app (`npm run mac:ui` was not run), the iPhone screen on a simulator or device (`ios:registry` was not run, so the iOS screen is only type-checked), Bonjour/TCP between Mac and iPhone, and the internet-disconnected setup.

## Integration needs

- [ ] **Integration session:** run `npm run mac:ui` and `npm run ios:registry` plus an iOS build, so Canvas is included. Then run the first demo on the MacBook and a physical iPhone and record the result: sketch on the phone, watch it live on the Mac, then reload the Mac.
- [ ] **Dev server note:** the shared Vite server did not list `apps/canvas/web/index.tsx` in its `import.meta.glob` until the file was re-added (moved out and back). The glob's add event seems to be missed sometimes. If a new app shows "This app is planned", re-adding its entry file or restarting `npm run dev` fixes it.
- [ ] **iPhone gestures:** built with `PanResponder` only, since `react-native-gesture-handler` and `react-native-reanimated` are not installed. Preferred later: `react-native-gesture-handler` (simultaneous pinch/pan, plus pencil and palm handling) and `@shopify/react-native-skia` for faster rendering of large boards. Neither is needed for the first demo. Check pinch feel and the drawing frame rate with many strokes on a device.
- [ ] **Message routing:** Canvas previews arrive as `message_received` events like every app's messages. Canvas ignores anything that is not a valid `{ app: 'canvas', type: 'stroke.preview' }` packet. Other apps that listen to `message_received`, especially Chat, must likewise ignore messages without their own app tag, or Canvas previews could show up as chat text. A shared routing helper in `@suite/workspace` (an app tag in front of the content) would make this explicit.
- [ ] **Ephemeral fan-out:** previews go to every linked device, and those without a live link refuse at once. If the workspace later exposes which devices have a live link (`nearby` is discovery, not a session), send only to those.

## Remaining gaps

- No selection or move for strokes (only notes move), no text tool, and no redo. Undo covers only this device's strokes from the current session.
- Deleting a board hides it everywhere but keeps its batches. There is no restore UI and no purge.
- Erased records are removed from their home batch (measured: the batch shrinks), but tombstones accumulate in the erasers' batches for the life of the board. Each tombstone is about 30 bytes and the per-device budget still bounds every document. A compaction that rewrites old batches is not built.
- An erase or note deletion that fails to write leaves the item hidden locally until the board is reopened.
- Remote previews show no author name, only "Another device is drawing".
- Large boards render every visible stroke as its own SVG path. Viewport culling exists, but there is no tiling or level of detail.
