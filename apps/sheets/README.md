# Offline Sheets

A grid of editable cells with formulas, a bar or line chart over a range, and a read-only table of [Offline Forms](../forms/README.md) responses. Each cell is a stamped entry in a small region document, so two devices can edit different cells while apart and both edits survive. Two writes to the same cell resolve to one value everywhere, the later stamp winning. A region whose edit history grows toward the SDK's 32 KiB catch-up limit is rolled over into a fresh document. Formulas are calculated locally by a bounded, hand-written parser, so equal cells give equal results on every device.

For example, open **Sample budget**, with a total (`=SUM(B2:B5)`) and a bar chart over `A1:B5`. Edit costs on two devices while they are apart, then reconnect. Both devices show both edits, the same total and the same chart.

## Features

- An A1:Z100 grid with keyboard editing, a formula bar, range selection and a status line with sum, average and count.
- Formulas with `+ - * /`, parentheses, references, ranges and `SUM`, `AVERAGE`, `MIN`, `MAX` and `COUNT`, with clear error messages and cycle detection.
- A bar or line chart over any range, redrawn as cells change on any device.
- A **Form responses** tab with one row per submission, even when a submission arrives twice.
- Sheets keep syncing however long they are edited, because regions roll over before their history passes the SDK's limit.

## Try it

```sh
npm run dev            # then open http://localhost:5173/?profile=sheets-a and ?profile=sheets-b
```

Link the two profiles from **Devices** before opening Sheets in both, then choose **Sample budget**.

**Web and macOS.** Click a cell, then type to replace it or press Enter/F2 to edit it. You can also double-click a cell or use the formula bar. Enter commits and moves down, Tab moves right, and Escape cancels. Arrow keys move the selection and Shift extends it. Delete clears the selection. In the chart panel, **Use selection** charts the selected range, or you can type a range.

**iPhone.** Grid, Chart and Forms tabs. The tapped cell is edited in the formula bar, and **Select range** extends the selection.

## Code layout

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
| `tests/helpers.ts` | Writes Forms documents in the shared schema to simulate the producer (tests only) |
| `tests/browser.mjs` | Two linked Chromium profiles against the dev server |

## Data model (schema version 2)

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

- **Regions.** Row block `rb = floor(row / 10)` and column block `cb = floor(col / 5)`, so `G23` is in `…2-1`. A full sheet is 10 × 6 = 60 regions, but only regions with content are created, and each uses at most **two document names** (its two slots), whatever the number of edits. A cell input is at most **256 UTF-8 bytes**, so the live values of a full region are at most 12.5 KiB.
- **Cells.** A write puts one entry in the writing device's own map (`w_` plus a 7-character FNV-1a tag of its address). The stamp is 9 base36 digits of milliseconds and 4 random ones, and is always after the stamp of the value it replaces, even when the clock is behind. A region's cell is, per key, the entry with the greatest stamp across every map of both slots (ties go to the greater raw string). Clearing writes an empty entry, which hides older values everywhere. `total` is the writer's running byte count for the document, used to estimate its history. Only the owner writes or deletes in its map, so copying or merging entries between documents never changes what a region shows.
- **Old documents.** Schema 1 regions (map `cells`, no stamps) are read as entries with the zero stamp, so any stamped write replaces them. They are copied into stamped entries on the region's first rollover.
- **Only inputs are stored.** Values are never stored. Every device recalculates from the same converged inputs, so totals agree without a second source of truth.
- **Chart.** `range` and `kind` are separate keys, so one device's range change and another's kind change both survive.
- **Sheet IDs** are time plus random base36 with no dots (Hermes has no `crypto.randomUUID`). Sheets are listed with `listDocsByPrefix('sheets.sheet.')`. There is no index document. A region that arrives before its sheet's `meta` waits until the sheet is listed.
- **Reads** check `listDocs`/`hasDoc` first, because reading a missing document creates an empty local copy. Reads of a region merge both slots by stamp, so they do not depend on which slot is current.
- **Flushing.** Each committed cell, chart change, rename or link flushes before returning. An uncommitted edit is committed on blur or cell change on the web, and when the iPhone app leaves `active`. A guard stops a blur and a click from writing the same cell twice, because every write adds history.
- **No personal space.** The web screen offers **Create workspace**, with a warning that two spaces cannot merge later. The iPhone screen asks the user to link from Devices.

## Region generations (rollover)

Group catch-up sends a document's whole history, and the SDK refuses more than 32 KiB (see the measurements below). The engine has a history-free export, but catch-up does not use it, and no binding can change that. Sheets therefore rolls regions over (`shared/region.ts`):

1. **Measure.** After each committed write and each maintenance pass, the current slot's export size is read with `exportRaw` when the host's data store has it (web and iPhone: exact). Otherwise (the Mac app) it is estimated from the owners' `total`s plus the current entries, which reads 1.2–1.3× the real size for mixed edits and more for short numbers, so the Mac rolls over early, never late.
2. **Roll over** when the size reaches **16 KiB**, or a fresh copy's size plus 2 KiB if that is larger (a fresh copy exports at about twice its live bytes; a region full of 256-byte cells is about 28 KB fresh). The device copies every winning entry, cleared cells included, into the other slot in its own map, sets `gens[<region>.<other>] = current + 1` and acknowledges it. The slot with the higher generation is current, so the pointer only moves forward even when two devices roll over at once.
3. **Late edits.** A device that has not heard of the rollover keeps writing the old slot. Whoever holds such an entry re-homes it: maintenance copies every winner the current slot lacks into this device's map there, with its original stamp, then acknowledges the current generation. An older late edit loses to a newer one by stamp, and a newer one wins.
4. **Removal.** The old slot is removed (`removeDoc`) only when every linked device has acknowledged a newer generation. Each device acknowledges only after re-homing its own copy, so by then every entry in the old slot exists in a newer one. A device that never acknowledged counts as `a0`. If the device roster has not loaded, nothing is removed or rolled over.
5. **Reuse.** A rollover needs the other slot released, and reuses its name (`createDoc` again after the removal; the SDK keeps the removal floor, so the old contents cannot come back from a replica that missed the removal). A region therefore never has more than two names, and removed-name records do not accumulate against the 1024-name ceiling.
6. **Maintenance runs** after every committed write (inside the write's per-region lock), and, while Sheets is open, for every sheet 400 ms after any `sheets.` change, removal or `data_doc_unsyncable`.

**Why every device may roll over.** The failure happens exactly when a device is away while another edits heavily, so a rollover limited to one leader device while everyone is connected would not run in the case that needs it. Two devices that cannot see each other could each roll over, so the design must survive concurrent rollovers and late edits anyway. Stamped per-device entries make every copy and merge safe, and acknowledgements make removal safe.

**Bounds.** While a linked device has not acknowledged, a region rolls over only once (its other slot is held for that device), so heavy editing then can grow the current slot past 32 KiB. When the device returns, it receives the sheet document and the old slot, re-homes into the current slot and acknowledges. The other device then releases and rolls over, and the fresh document reaches everyone. That needs Sheets to be open on both devices.

### Edit history and the 32 KiB limit (measured)

Catch-up after a separation sends either the changes since the peer's version or a whole snapshot. In a personal space, both are capped at 32 KiB, and a snapshot carries the document's **history**, including overwritten cell values. `docSize` reports the compacted size, which drops that history, so it cannot predict the problem. Measured with the real engine for one region **without** rollover:

| Region history | `docSize` | Reaches a device that was away |
| --- | --- | --- |
| 50 cells × 256 B, no rewrites | 13.8 KB | yes |
| 50 cells × 256 B + 30 × 256 B rewrites | 13.8 KB | yes |
| 50 small + 2,000 rewrites of short numbers | 1.0 KB | yes |
| 50 small + 5,000 rewrites of 12-byte numbers | 1.0 KB | **no**, `data_doc_unsyncable` (66.7 KB) |
| 50 small + 140 × 256 B rewrites | 1.0 KB | **no**, `data_doc_unsyncable` (38.4 KB) |

A fresh region of 50 × 256-byte values exports at 26.9 KB (history plus state, against 13.9 KB `docSize`). Each 256-byte rewrite adds about 265 bytes, and each short stamped number about 12 bytes. With rollover, the rewrite counts in the table no longer matter: the current slot is kept near 16 KiB, about 28–30 KB for a region full of maximum-size cells. Devices that stay connected receive every change incrementally either way. The screens show a banner naming the cells (for example `A1:E10`) if `data_doc_unsyncable` arrives for a region's current slot.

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

**Limits.** Formula length is at most 256 bytes and 128 tokens. Parentheses, unary signs and function calls can nest at most 32 deep. A function takes at most 30 arguments. Whole-sheet recalculation reads at most **500,000 cells** (dependency scan plus evaluation). Formulas past that budget become `#LIMIT!` in a deterministic order, so both devices limit the same cells. Recalculation orders formulas with an iterative Tarjan SCC over their dependencies, so a 2,000-cell reference chain neither recurses nor overflows the stack.

## Chart

The chart reads the saved range from the evaluated values. The first row is a header when it holds only text. The first column holds the category labels when it holds only text and another column exists. Every other column with at least one number is a series. Text, blanks and errors are gaps (a gap breaks a line). The chart shows up to 100 points and 5 series, with a note when it cuts any. Bars stand on zero. The axis uses 1/2/5 steps. Both screens draw from the same `layoutChart` geometry: plain SVG on the web and `react-native-svg` on the iPhone.

## Forms → Sheets (consumer)

Sheets never writes `forms.*` documents. It reads the layout Forms shares (schema version 1) with its own reader:

```text
forms.form.<formId>             map meta { v, title, version }    map questionTitles  qid → text
forms.response.<submissionId>   map response { v: 1, formId, version, submittedAt }    map answers  qid → text
                                (checkbox answers are a JSON-encoded string array, e.g. ["A","C"])
```

- **Rebuilt on open.** The **Form responses** tab lists `forms.form.*` and `forms.response.*` and reads only listed documents. Then it updates one document at a time on `data_changed` (and `data_doc_removed`) and on `forms.response` integration events.
- **One row per submission ID.** Rows live in a map keyed by submission ID. A durable document always replaces an event row, and a replayed event never replaces a document. Delivering the same submission twice, from an event, a rewrite or a second device, gives one row.
- **Columns** use `questionTitles`, falling back to the question ID. They are ordered by Forms' `questionOrder` keys when present, then by question ID in natural order (`q2` before `q10`). Answered questions the form document does not name come after them. Checkbox arrays show as `Salad, Pie`. Rows run oldest first by `submittedAt`. An event row without a time shows "Arriving…" until its document lands.
- A form known only from its responses (the form document has not arrived yet) is still listed, with question IDs as headers.
- The sheet's `meta.form` key links the tab to one form, so linked devices show the same form. When exactly one form exists, it is linked automatically.
- Malformed documents (wrong `v`, missing or invalid `formId`, non-string answers) are skipped.

## Dependencies and permissions

No extra packages. The screens use `react`, `react-native`, `lucide-react` (web), `lucide-react-native` and `react-native-svg` (iPhone), plus `@suite/workspace`, `@suite/ui` and `@suite/contracts`. No permissions are needed.

## Known limitations

- **Rollover needs Sheets open.** Acknowledgements, removal and further rollovers happen only while Sheets is open on a device. A linked device that never opens Sheets, or is lost but still linked, holds each region at one rollover, and heavy editing can then grow the current slot past 32 KiB until it acknowledges or is unlinked.
- **Full regions of maximum-size cells** export at about 28 KB fresh, so they roll over at about 30 KB with little headroom. Concurrent heavy edits from several devices to such a region can still pass 32 KiB briefly.
- **Rare bloat, no loss.** A device that held an old slot with late edits when the slot was removed elsewhere hands it back (the SDK lets an edit beat a removal). It may merge into a reused slot, adding history until the next rollover. It never changes the cells, because entries merge by stamp.
- **The Mac estimate** over-reads short-number edits (about 2.5×), so Mac-only use rolls over more often than needed.
- Fixed A1:Z100 grid. No row or column insert, delete or resize, copy and paste, fill, undo, number formats or multiple tabs per sheet.
- Concurrent typing into the same cell keeps one device's whole value, not a character merge.
- Only the five functions in the grammar. No comparison operators, `IF`, strings in formulas or cross-sheet references.
- The Forms table is read-only. Copying responses into cells, or charting answer counts, is not built. Any answer that parses as a JSON string array is shown as a checkbox list.
- Cells render as table cells on the web, which suits this size. Larger sheets would need virtualization.

## Tests

```sh
npx tsx --test apps/sheets/tests/*.test.ts
node apps/sheets/tests/browser.mjs            # needs npm run dev; SHOT=/tmp/sheets saves screenshots
npm run typecheck
```

**Pure logic and in-memory fixture:**

- `formula.test.ts`: precedence, associativity, unary signs, references with case and `$`, ranges and the five functions, error propagation, 18 parse, `#REF!` and `#NAME?` cases with their messages, cycles, a 2,000-cell chain, every limit including deterministic `#LIMIT!`, input parsing and number display.
- `model.test.ts`: address and slot-name round-trips, every cell mapping to exactly one of 60 regions, stamped entries, clearing, refused bad input, sheet metadata, chart, rename, form link and listing, chart data and layout.
- `forms.test.ts`: the table from seeded documents, column order, replays deduped with a document winning over an event, malformed input skipped, no empty copies.
- `region.test.ts`: stamps, entry encoding, winners across owners and slots, generation and acknowledgement rules, 300 rewrites rolling a region over repeatedly with every cell kept, late edits re-homed, and nothing rolled over or removed without a device roster.

**Real SDK in Node:**

- `sync.test.ts`: the example above (phone offline, both edit, reconnect, same cells, the same total, dependent formula and chart). Same-cell writes converge to one value. Chart range and kind from different devices both survive. Forms delivered twice give one row. A durable restart keeps the sheet and merges an offline edit. A full region and 443 cells across many regions reach a device that was away. A control test shows that without maintenance, 140 × 256-byte rewrites make a region unsyncable (38.4 KB).
- `rollover.test.ts`, with sizes from the engine's own full-history export:
  - 750 writes from both devices to one region reach generation 5, the largest export of any document stays at 12.7 KB, and one region document is left on each device with identical cells.
  - A peer that writes the old slot during a rollover has every edit kept after reconnecting, with the later value and a clear both holding, and the old slot removed on both.
  - Rollovers on both sides of a partition merge to the same cells and one document.
  - Formulas and charts read the current generation through three rollovers.
  - A tablet away for 300 × 256-byte rewrites ends with every cell, and every export on all three replicas is under 32 KiB after it returns.
  - The size estimate reads 1.18–1.28× the engine's export and never below 0.9×.

**Browser** (`tests/browser.mjs`, two linked Chromium profiles): the sample sheet appears on B with the same total and bars. Typing in B2 on A updates both totals and redraws both charts. A formula entered on B appears on A, a self-reference shows `#CYCLE!`, a switch to a line chart reaches the other profile, and B reloads with the merged sheet, with no page or console errors.

**MacBook and Android phone** (Mac app and the Android release build on a Samsung Galaxy M17, Android 17, linked over shared Wi-Fi with DNS-SD/TCP, SDK `11afca84`, 2026-12-18). The router kept its internet uplink. Separations turned the phone's Wi-Fi off:

- **Sync:** a value typed in B1 on the phone reached the Mac, and the Mac's `=B1*2` in C1 showed its result on the phone. The grid scrolled sideways to column J.

### UI verification

With `npm run dev` running, use `node tests/ui.mjs` from the repository root. The Chromium check passed with a fresh browser SDK profile at 320, 375, 768, 1024 and 1280 px. It checks the opening screen for horizontal overflow. The visual review covered the sheet selector and sample budget.

The app suite passed 47 tests on the final run. The partition rollover test failed twice before passing. Both peers had the expected cells, but the old region document was still listed. Track cleanup timing separately. Typecheck passed. The UI uses the existing Lucide packages. Verify the updated native screens on iPhone and Android and in the packaged Mac client before release.

## Open work

This section tracks checks still to run. It will be removed once they are done.

- [ ] Run the example above on the MacBook and a physical iPhone, separating them offline.
- [ ] Check the iPhone grid's scrolling (a horizontal `ScrollView` around a virtualized `FlatList`), keyboard avoidance and the chart on a device.
- [ ] Run a rollover on devices: on the Mac, edit one region a few hundred times while the iPhone is away with Sheets closed, then open Sheets on the iPhone and confirm that its edits survive and the region rolls over again.
