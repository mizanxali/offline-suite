# Offline Sheets

A grid of editable cells with formulas, a bar or line chart over a range, and a read-only table of Offline Forms responses. Each cell is a stamped entry in a small region document, so two devices can edit different cells while apart and both edits survive. Two writes to the same cell resolve to one value everywhere, the later stamp winning. A region whose edit history grows toward the SDK's 32 KiB catch-up limit is rolled over into a fresh document (see [Region generations](#region-generations-rollover)). Formulas are calculated locally by a bounded, hand-written parser, so equal cells give equal results on every device.

**First demo.** Open **Sample budget**: a total (`=SUM(B2:B5)`) and a bar chart over `A1:B5`. Edit costs on two devices while they are apart, then reconnect. Both devices show both edits, the same total and the same chart. This passes against the real SDK engine in Node and in two linked Chromium profiles. It has not been run on the Mac app or an iPhone (see [Test results](#test-results)).

## Layout

| Path | Contents |
| --- | --- |
| `shared/grid.ts` | Sheet size (A1:Z100), A1 addresses and ranges, the region partition, document names, IDs |
| `shared/formula.ts` | Tokenizer, recursive-descent parser, evaluator, whole-sheet calculation (iterative Tarjan SCC), limits, number display, range stats |
| `shared/chart.ts` | Range → series (header row and label column detection) and chart geometry shared by both screens |
| `shared/store.ts` | Sheet documents, cell reads and writes, sample sheet |
| `shared/region.ts` | Stamped cell entries, region generations: re-homing late edits, acknowledgements, removal, size measurement and rollover |
| `shared/forms.ts` | Read-only Forms reader: parsing, dedupe by submission ID, table derivation |
| `shared/useSheets.ts` | React hooks for both screens (React only): sheet list, one sheet with live recalculation, the Forms table |
| `web/index.tsx`, `web/sheets.css` | macOS and web screen. Every CSS rule is scoped under `.sheets` |
| `ios/index.tsx` | React Native iPhone screen (Grid, Chart and Forms tabs; chart via `react-native-svg`) |
| `tests/formula.test.ts`, `tests/model.test.ts`, `tests/forms.test.ts`, `tests/region.test.ts` | Pure and in-memory fixture tests |
| `tests/sync.test.ts`, `tests/rollover.test.ts` | Real SDK replica tests in Node |
| `tests/helpers.ts` | Writes Forms documents in the pinned schema to simulate the producer (tests only) |
| `tests/browser.mjs` | Two linked Chromium profiles against the dev server |

## Run

```sh
npm run dev                                   # then open http://localhost:5173/?profile=sheets-a and ?profile=sheets-b
npx tsx --test apps/sheets/tests/*.test.ts
npm run typecheck
node apps/sheets/tests/browser.mjs            # needs the dev server; SHOT=/tmp/sheets saves screenshots
```

Link the two profiles from **Devices** before opening Sheets in both. The Mac app picks up the screen on the next `npm run mac:ui`. The iPhone picks it up on the next `npm run ios:registry`. The integration session runs both.

**Using it (web).** Click a cell, then type to replace it or press Enter/F2 to edit it. You can also double-click a cell or use the formula bar. Enter commits and moves down, Tab moves right, and Escape cancels. Arrow keys move the selection and Shift extends it. Delete clears the selection. The status line shows the selection's sum, average and count. In the chart panel, **Use selection** charts the selected range, or you can type a range. The iPhone screen edits the tapped cell in the formula bar. **Select range** extends the selection.

## Document schema (version 2)

```text
sheets.sheet.<sheetId>                     one per sheet
  map  meta    v: int 1, title: text, created: int ms, form: text formId (optional link)
  map  chart   range: text "A1:B5", kind: text "bar" | "line"
  map  gens    "<rb>-<cb>.<slot>" → int generation of that slot (absent: slot a is 0, slot b unused)
  map  acks    "<rb>-<cb>@<deviceTag>" → text "<slot><gen>", the generation a device switched to
sheets.region.<sheetId>.<rb>-<cb>          slot a of one 10-row × 5-column block
sheets.region.<sheetId>.<rb>-<cb>.b        slot b of the same block
  map  meta        v: int 2, sheet: text sheetId
  map  w_<deviceTag>   "B7" → text "<stamp><total>:<raw>", the raw input ("120", "=SUM(B2:B5)", "" = cleared)
  map  cells       "B7" → text raw (schema 1; read, never written)
```

- **Regions.** Row block `rb = floor(row / 10)` and column block `cb = floor(col / 5)`, so `G23` is in `…2-1`. A full sheet is 10 × 6 = 60 regions, but only regions with content are created, and each uses at most **two document names** (its two slots), whatever the number of edits. That counts toward the 1024-document space budget. A cell input is at most **256 UTF-8 bytes**, so the live values of a full region are at most 12.5 KiB.
- **Cells.** A write puts one entry in the writing device's own map (`w_` plus a 7-character FNV-1a tag of its address). The stamp is 9 base36 digits of milliseconds and 4 random ones, and is always after the stamp of the value it replaces, even when the clock is behind. A region's cell is, per key, the entry with the greatest stamp across every map of both slots (ties go to the greater raw string). Clearing writes an empty entry, which hides older values everywhere. `total` is the writer's running byte count for the document, used to estimate its history (below). Only the owner writes or deletes in its map, so no device's write can overwrite a newer entry of another, and copying or merging entries between documents never changes what a region shows.
- **Old documents.** Schema 1 regions (map `cells`, no stamps) are read as entries with the zero stamp, so any stamped write replaces them. They are copied into stamped entries on the region's first rollover. Devices still running schema 1 code would write `cells`, which loses to every stamped entry. Update all devices together.
- **Only inputs are stored.** Values are never stored. Every device recalculates from the same converged inputs, so totals agree without a second source of truth.
- **Chart.** `range` and `kind` are separate keys, so one device's range change and another's kind change both survive (tested).
- **Sheet IDs** are time plus random base36 with no dots (Hermes has no `crypto.randomUUID`). Sheets are listed with `listDocsByPrefix('sheets.sheet.')`. There is no index document. A region that arrives before its sheet's `meta` waits until the sheet is listed.
- **Reads** check `listDocs`/`hasDoc` first, because reading a missing document creates an empty local copy (tested for sheets and forms). Reads of a region merge both slots by stamp, so they do not depend on which slot is current.
- **Flushing.** Each committed cell, chart change, rename or link flushes before returning, so there is no pending buffer. An uncommitted edit is committed on blur or cell change on the web, and when the iPhone app leaves `active`. A ref guard stops a blur and a click from writing the same cell twice, because every write adds history. `workspace.onEvent` and `onIntegration` are unsubscribed on unmount.
- **No personal space.** The web screen offers **Create workspace** with a warning that two spaces cannot merge later. The iPhone screen asks the user to link from Devices.

## Region generations (rollover)

Group catch-up sends a document's whole history, and the SDK refuses more than 32 KiB (see the measurements below). **SDK check:** the engine already has a history-free export (`DataDoc::export_compacted`, a Loro shallow snapshot, used for storage), but catch-up sends `export_raw`, the full history (`send_snapshot` in `crates/offline-protocol/src/protocol/data_sync.rs`), and no binding can change that. The bindings expose `exportRaw` (that same full-history export) on the web and React Native `DataStore` and in Python, but the suite's `Documents` type omits it and the Mac host does not forward it. So the size is measurable, but nothing that avoids it is available without SDK changes. Sheets rolls regions over instead (`shared/region.ts`):

1. **Measure.** After each committed write and each maintenance pass, the current slot's export size is read with `exportRaw` when the host's data store has it (web, iPhone: exact). Otherwise (Mac) it is estimated from the owners' `total`s plus the current entries, which reads 1.2–1.3× the real size for mixed edits and more for short numbers (tested against the engine), so the Mac rolls over early, never late. `docSize` is the compacted size and is not used.
2. **Roll over** when the size reaches **16 KiB**, or a fresh copy's size plus 2 KiB if that is larger (a fresh copy exports at about twice its live bytes; a region full of 256-byte cells is about 28 KB fresh). The device copies every winning entry, cleared cells included, into the other slot in its own map, sets `gens[<region>.<other>] = current + 1` and acknowledges it. The slot with the higher generation is current, so the pointer only moves forward even when two devices roll over at once.
3. **Late edits.** A device that has not heard of the rollover keeps writing the old slot. Whoever holds such an entry re-homes it: maintenance copies every winner the current slot lacks into this device's map there, with its original stamp. Then it acknowledges the current generation. An older late edit loses to a newer one by stamp; a newer one wins (tested).
4. **Removal.** The old slot is removed (`removeDoc`) only when every linked device (`Workspace.snapshot().devices`) has acknowledged a newer generation. Each device acknowledges only after re-homing its own copy, so by then every entry in the old slot exists in a newer one, put there by the device that wrote it. A device that never acknowledged counts as `a0`. A roster that does not list this device counts as not loaded: nothing is removed or rolled over.
5. **Reuse.** A rollover needs the other slot released, and reuses its name (`createDoc` again after the removal; the SDK keeps the removal floor, so the old contents cannot come back from a replica that missed the removal). A region therefore never has more than two names, and removed-name records do not accumulate against the 1024-name ceiling.
6. **Maintenance runs** after every committed write (inside the write's per-region lock), and while Sheets is open for every sheet, 400 ms after any `sheets.` change, removal or `data_doc_unsyncable` (`useMaintenance` in `useSheetList`).

**Why not leader-only, as Docs restructures?** Docs restructures only while every nearby device is connected. The failure here happens exactly when a device is away while another edits heavily, so a leader-only rollover would not run in the case that needs it. Two devices that both cannot see each other could each roll over, so the design must survive concurrent rollovers and late edits anyway. Stamped per-device entries make every copy and merge safe, and acknowledgements make removal safe. The two rollovers on either side of a partition merge (tested).

**Bounds.** While a linked device has not acknowledged, a region rolls over only once (its other slot is held for that device), so heavy editing then can grow the current slot past 32 KiB. When the device returns, it receives the sheet document and the old slot, re-homes into the current slot (creating it locally if the large one cannot reach it), and acknowledges. The other device then releases and rolls over, and the fresh document reaches everyone (tested: 65.8 KB slot b while the tablet was away, then every document under 32 KiB on all three replicas). That needs Sheets to be open on both devices.

## Formulas

```text
formula := '=' expr
expr    := term (('+' | '-') term)*
term    := unary (('*' | '/') unary)*
unary   := ('+' | '-') unary | primary
primary := NUMBER | REF | FUNC '(' arg (',' arg)* ')' | '(' expr ')'
arg     := REF ':' REF | expr
FUNC    := SUM | AVERAGE | MIN | MAX | COUNT        (case-insensitive)
REF     := [$]COL[$]ROW inside A1:Z100              ($ is accepted and ignored)
NUMBER  := 12 | 1.5 | .5 | 1e3
```

- **Inputs.** A blank input clears the cell. `=` starts a formula. Anything that parses as a number is a number, and everything else is text. A leading apostrophe forces text (`'007`).
- **Semantics.** A blank cell is 0 in arithmetic. `=A1` shows text when A1 holds text, but text in arithmetic is `#VALUE!`. Functions skip text and blanks in referenced cells and ranges. Ranges work only as function arguments. `AVERAGE` of no numbers is `#DIV/0!`. `MIN` and `MAX` of no numbers are 0. Errors propagate, and the left operand's error wins. `COUNT` ignores errors. Values show up to 10 significant digits, so `=0.1+0.2` shows `0.3`.
- **Errors** carry a code and a message, shown in the cell tooltip and under the formula bar.

| Code | When |
| --- | --- |
| `#PARSE!` | Syntax, with the position: `Unexpected “)” at position 5.`, `The formula ends too early.`, `Ranges like A1:B5 only work inside SUM, …` |
| `#REF!` | A reference outside A1:Z100: `A101 is outside the sheet (A1:Z100).` |
| `#NAME?` | An unknown function or name: `Unknown function FOO.` |
| `#CYCLE!` | Every cell in a reference cycle, with its members: `Circular reference between A1, B1, C1.` or `D1 refers to itself.` Cells that depend on a cycle see the error. Unrelated cells still calculate |
| `#DIV/0!` | Division by zero |
| `#VALUE!` | Text used as a number |
| `#NUM!` | A number or result that is not finite |
| `#LIMIT!` | A limit below was exceeded |

**Limits.** Formula length is at most 256 bytes and 128 tokens. Parentheses, unary signs and function calls can nest at most 32 deep. A function takes at most 30 arguments. Whole-sheet recalculation reads at most **500,000 cells** (dependency scan plus evaluation). Formulas past that budget become `#LIMIT!` in a deterministic order, so both devices limit the same cells. Recalculation orders formulas with an iterative Tarjan SCC over their dependencies, so a 2,000-cell reference chain neither recurses nor overflows the stack (tested). Evaluation recursion is bounded by the nesting and token limits.

## Chart

The chart reads the saved range from the evaluated values. The first row is a header when it holds only text. The first column holds the category labels when it holds only text and another column exists. Every other column with at least one number is a series. Text, blanks and errors are gaps (a gap breaks a line). The chart shows up to 100 points and 5 series, with a note when it cuts any. Bars stand on zero. The axis uses 1/2/5 steps. Both screens draw from the same `layoutChart` geometry: plain SVG on the web and `react-native-svg` on the iPhone. No new dependencies.

## Forms → Sheets (consumer)

Sheets never writes `forms.*` documents. It reads the pinned schema version 1:

```text
forms.form.<formId>             map meta { v, title, version }    map questionTitles  qid → text
forms.response.<submissionId>   map response { v: 1, formId, version, submittedAt }    map answers  qid → text
                                (checkbox answers are a JSON-encoded string array, e.g. ["A","C"])
```

- **Rebuilt on open.** The **Form responses** tab lists `forms.form.*` and `forms.response.*` and reads only listed documents. Then it updates one document at a time on `data_changed` (and `data_doc_removed`) and on `forms.response` integration events.
- **One row per submission ID.** Rows live in a map keyed by submission ID. An identical replay returns the same map. A durable document always replaces an event row, and a replayed event never replaces a document. Delivering the same submission twice, from an event, a rewrite or a second device, gives one row (tested in the fixture and against the real SDK).
- **Columns** use `questionTitles`, falling back to the question ID. They are ordered by Forms' `questionOrder` keys when present, then by question ID in natural order (`q2` before `q10`). Answered questions the form document does not name come after them. Checkbox arrays show as `Salad, Pie`. Rows run oldest first by `submittedAt`. An event row without a time shows "Arriving…" until its document lands.
- A form known only from its responses (the form document has not arrived yet) is still listed, with question IDs as headers.
- The sheet's `meta.form` key links the tab to one form, so linked devices show the same form. When exactly one form exists, it is linked automatically.
- Malformed documents (wrong `v`, missing or invalid `formId`, non-string answers) are skipped.

The producer in `apps/forms` (read, not imported) matches this layout. Its README says it publishes `forms.response` only for local submits. Responses from another device reach Sheets through `data_changed`, which Sheets handles.

## Dependencies

No new packages. The screens use what the clients already install: `react`, `react-native`, `lucide-react` (web), `lucide-react-native` and `react-native-svg` (iPhone), plus `@suite/workspace`, `@suite/ui` and `@suite/contracts`. No permissions are needed.

## Test results

Run on 2026-12-18 on macOS (Apple Silicon), Node 24.18.1, suite commit `0fe4a8b` plus uncommitted work from parallel sessions, SDK checkout `11afca84`. `npx tsx --test apps/sheets/tests/*.test.ts` gives **47/47 pass**, in three runs in a row (about 14 s each).

**Pure and in-memory fixture** (`createTestWorkspace`: one device, no networking, merging or persistence). 33 tests pass.
- `formula.test.ts` (10): precedence, associativity, unary signs and parentheses. References with case and `$`, blanks and text. Ranges and the five functions. Error propagation, with `COUNT` ignoring errors. 18 parse, `#REF!` and `#NAME?` cases with their messages. Cycles (three-cell, self, a range containing its own cell, a dependent, unrelated cells). A 2,000-cell chain. Every limit, including deterministic `#LIMIT!` under the work budget. Input parsing. Number display.
- `model.test.ts` (7): address and slot-name round-trips. Every cell maps to exactly one of 60 regions. Cells land in their own region documents as one stamped entry each in the writer's map. Clearing hides the cell. Bad addresses and over-limit inputs are refused. Foreign keys in a region are ignored. Sheet metadata, chart, rename, form link and listing. No empty copy of a missing sheet. Chart data (header, labels, gaps, limits) and layout (bars on zero, line gaps, ticks, an edited value redraws its bar).
- `forms.test.ts` (7): the table from seeded documents (headers, ID fallback, checkbox answers, ordering, forms known only from responses). Column order from `questionOrder`. Replays dedupe, and a document wins over an event. An event row is replaced by its document. Malformed input is skipped. No empty copies. In-process `forms.response` delivery.
- `region.test.ts` (9): stamps (fixed width, time order, after the replaced stamp with a clock behind). Entry encoding, including colons, clears and the size limit. Winners across owners and slots, clears hiding older values, legacy cells losing, order independence. Generation and acknowledgement rules. One device: 300 rewrites roll a region over repeatedly with bounded estimated size, one document left, every cell and total kept. A late edit in the old slot (two device identities on one store) is re-homed, an older one loses, a clear survives, and the old slot is removed only after both acknowledge. Only one rollover while another device has not acknowledged, then slot `a` is reused for generation 2. No roster: nothing rolls over or is removed. A roster without this device: no rollover.

**Real SDK in Node** (`createReplicas`: the web binding's WebAssembly engine behind real `Workspace`s, linked into one personal space over in-memory links). 14 tests pass.
- `sync.test.ts` (8), unchanged scenarios on the new schema: the first demo (phone offline, both edit, reconnect, same cells, total 575, dependent formula and chart geometry). Same-cell writes offline and simultaneous converge to one value. Chart range and kind from different devices both survive. Forms delivered twice give one row. Durable restart keeps the sheet and merges an offline edit. A full region of 50 × 256-byte cells plus 30 rewrites reaches a device that was away. 443 cells across many regions reach a device that was away. **Control:** without maintenance (no device roster), 140 × 256-byte rewrites still make a region unsyncable to an away device (38.4 KB), which pins the SDK limit the rollover works around.
- `rollover.test.ts` (6). Sizes are the engine's own full-history export (`dataExportRaw`, read through the harness's internals). The Mac replica gets `exportRaw` (exact sizes), the others estimate.
  - **Many edits:** 750 writes from both devices to one region (600 short, 150 of 256 bytes, about 47 KB of history in total) reach generation 5. The largest export of any `sheets.` document on either device, measured after every write, is 12.7 KB. No `data_doc_unsyncable`, one region document left on each device, identical cells.
  - **Peer offline during a rollover:** the Mac rolls region 0-0 over to slot b and edits there (B2, clears A8, D4). The phone, unaware, writes slot a (B3, E10, G20 in another region, then D4 later). After reconnecting and maintenance on both: every edit is present on both, D4 is the phone's later value, the clear holds, the total is 575 and `=B7*2` is 1150. Slot a is gone on both and slot b alone holds the region.
  - **Rollovers on both sides of a partition:** each device rolls over to `b1` alone with its own edits and a clear. After reconnecting, both hold the same cells with both sides' edits, and one document for the region.
  - **Formulas and charts read the current generation:** three rollovers, with B2 edited on the Mac and B5 on the phone after each. Both devices compute the expected total, draw identical bars with the new values, and only the current slot exists. Reading it alone gives the same total.
  - **Away for the whole session:** the tablet is offline while the Mac makes 300 × 256-byte rewrites (the control scenario twice over). Only one rollover happens, and slot b grows to 65.8 KB. When the tablet returns, maintenance on all three re-homes, acknowledges, releases and rolls over. The tablet ends with every cell, every device holds one document for the region at generation 2 or later, and every `sheets.` export on all three is under 32 KiB.
  - **Estimate:** without `exportRaw`, the estimate reads 1.18–1.28× the engine's export over 400 mixed writes. It is never below 0.9×.

**Real SDK in Chromium** (`tests/browser.mjs` against the already running dev server, profiles `sheets-a`/`sheets-b` linked through Devices over the BroadcastChannel tab transport). Passed 2 of 2 runs after this change. The steps are unchanged: the sample sheet appears on B with total 585 and the same four bars. Typing 400 into B2 on A updates both totals to 865 and redraws both charts. A formula entered through B's formula bar appears on A. A self-reference shows `#CYCLE! E1 refers to itself.` B's switch to a line chart redraws A's chart. B reloads with the merged sheet. There were no page or console errors. This runs the new schema and the per-write maintenance with the web `DataStore`'s real `exportRaw`. No rollover is reached in the browser: it would need hundreds of edits.

**Not run:** the macOS app (whose host has no `exportRaw`, so it uses the estimate, which is tested only in Node), the iPhone simulator, physical iPhone, WebRTC Direct and a network break in the browser (tabs on one origin cannot be separated). The iPhone screen has only been type-checked. The React hooks (`useSheet`, `useSheetList` with its maintenance scheduler, `useFormTable`) are exercised only through the browser run. No React test renderer is installed. The Node tests call `maintainSheet` the way the scheduler does.

**Typecheck:** `npm run typecheck` passes for the whole project (exit 0). The Sheets tests and shared code, which the root config does not include, also type-check under the root compiler options.

## Edit history and the 32 KiB group limit (measured)

Catch-up after a separation sends either the changes since the peer's version or a whole snapshot. In a personal space (a group), both are capped at 32 KiB (`MAX_SYNC_BLOB_BYTES`), and a snapshot carries the document's **history**, including overwritten cell values. `docSize` reports the compacted size, which drops that history, so it cannot predict the problem. Measured with the real engine for one region, **without** rollover (schema 1 numbers, plus the control test):

| Region history | `docSize` | Reaches a device that was away |
| --- | --- | --- |
| 50 cells × 256 B, no rewrites | 13.8 KB | yes |
| 50 cells × 256 B + 30 × 256 B rewrites | 13.8 KB | yes |
| 50 small + 2,000 rewrites of short numbers | 1.0 KB | yes |
| 50 small + 5,000 rewrites of 12-byte numbers | 1.0 KB | **no**, `data_doc_unsyncable` (66.7 KB) |
| 50 small + 140 × 256 B rewrites | 1.0 KB | **no**, `data_doc_unsyncable` (38.4 KB) |

Engine export sizes (`exportRaw`) used to set the rollover thresholds: a fresh region of 50 × 256-byte values exports at 26.9 KB (history plus state, against 13.9 KB `docSize`). Each 256-byte rewrite adds about 265 bytes, and each short stamped number about 12 bytes. Stamps make a short write's entry about 17 bytes longer, but the engine compresses them. With rollover, the rewrite counts in the table no longer matter: the current slot is kept near 16 KiB, about 28–30 KB for a region full of maximum-size cells. Devices that stay connected receive every change incrementally either way. The screens still show a banner naming the cells (e.g. `A1:E10`) when `data_doc_unsyncable` arrives for a region's **current** slot. That happens only in the bounded case above, until the away device returns, or for a full region of 256-byte cells edited from several devices at once.

## Integration needs

- **Integration session:** run `npm run mac:ui` and `npm run ios:registry`, and build iOS to include Sheets. Run the first demo on the MacBook and a physical iPhone, separating them offline, and record the result. Check the iPhone grid's scrolling (a horizontal `ScrollView` around a virtualized `FlatList`), keyboard avoidance and the `react-native-svg` chart on a device.
- **SDK or Workspace (no longer blocking):** long-lived sheets now stay under the limit through region rollover (above). Two changes would simplify it. First, group catch-up could send a shallow snapshot (`export_compacted`, which the engine already has) to a peer with no version, which would make every LWW-map app history-free. Second, adding `exportRaw` (or a byte-size-only variant) to the shared `Documents` type and the Mac host's method table would give the Mac exact sizes instead of the estimate. Sheets feature-detects `exportRaw`, so it needs no change when that lands.
- **Forms contract:** Sheets consumes the pinned schema above, and the Forms session's README matches it. Please also pin `questionOrder` (Sheets uses it only as an optional column-order hint) and keep `questionTitles` entries for removed questions (old responses rely on them). Sheets could use `questionKinds` to tell a short-text answer that looks like `["A"]` apart from a checkbox answer. Today any string that parses as a JSON string array is shown as a checkbox list. Sheets does not import `apps/forms/shared/export.ts`. It keeps its own reader so it never depends on Forms' private modules.
- **No shared-package changes requested.** Sheets uses `createTestWorkspace`, `createReplicas`, `listDocsByPrefix`, `hasDoc`, `readMap`, `documentId`, `onIntegration`, `removeDoc`, `createDoc` and `snapshot().devices` as documented. `rollover.test.ts` reads engine export sizes through the replica harness's internal `list` for measurement only. A public `exportSize(i, space, doc)` on `Replicas` would remove that.
- **Integration session:** run the rollover on devices. On the Mac, edit one region a few hundred times while the iPhone is away with Sheets closed, then open Sheets on the iPhone and confirm that its edits survive and the region rolls over again.

## Remaining gaps

- **Rollover needs Sheets open.** Acknowledgements, removal and further rollovers happen only while Sheets is open on a device. Without background handlers, a linked device that never opens Sheets, or is lost but still linked, holds each region at one rollover, and heavy editing can then grow the current slot past 32 KiB again until it acknowledges or is unlinked.
- **Full regions of maximum-size cells** export at about 28 KB fresh, so they roll over at about 30 KB with little headroom. Concurrent heavy edits from several devices to such a region can still pass 32 KiB briefly.
- **Rare bloat, no loss.** A device that held an old slot with late edits when the slot was removed elsewhere hands it back (the SDK's "an edit beats a removal"). It may merge into a reused slot, adding history until the next rollover. It never changes the cells, because entries merge by stamp.
- **The Mac estimate** over-reads short-number edits (about 2.5×), so Mac-only use rolls over more often than needed. This is harmless.
- **Mixed versions.** Devices running the schema 1 build would write unstamped `cells` that lose to stamped entries. Update all devices together.
- Fixed A1:Z100 grid. There is no row or column insert, delete, resize, copy/paste, fill, undo, number formats or multiple tabs per sheet.
- Cell edits are LWW per cell by stamp. Concurrent typing into the same cell keeps one device's whole value, not a character merge.
- Only the five functions in the grammar. There are no comparison operators, `IF`, strings in formulas or cross-sheet references.
- The Forms table is read-only. Copying responses into cells, or charting answer counts, is not built.
- Rendering 2,600 cells as table cells on the web is fine at this size. Larger sheets would need virtualization.
