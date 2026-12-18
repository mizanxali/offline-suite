# Offline Sheets

A grid of editable cells with formulas, a bar or line chart over a range, and a read-only table of Offline Forms responses. Each cell is its own map key in a small region document, so two devices can edit different cells while apart and both edits survive. Two writes to the same cell resolve to one value everywhere. Formulas are calculated locally by a bounded, hand-written parser, so equal cells give equal results on every device.

**First demo.** Open **Sample budget**: a total (`=SUM(B2:B5)`) and a bar chart over `A1:B5`. Edit costs on two devices while they are apart, then reconnect. Both devices show both edits, the same total and the same chart. This passes against the real SDK engine in Node and in two linked Chromium profiles. It has not been run on the Mac app or an iPhone (see [Test results](#test-results)).

## Layout

| Path | Contents |
| --- | --- |
| `shared/grid.ts` | Sheet size (A1:Z100), A1 addresses and ranges, the region partition, document names, IDs |
| `shared/formula.ts` | Tokenizer, recursive-descent parser, evaluator, whole-sheet calculation (iterative Tarjan SCC), limits, number display, range stats |
| `shared/chart.ts` | Range → series (header row and label column detection) and chart geometry shared by both screens |
| `shared/store.ts` | Sheet and region document reads and writes, sample sheet |
| `shared/forms.ts` | Read-only Forms reader: parsing, dedupe by submission ID, table derivation |
| `shared/useSheets.ts` | React hooks for both screens (React only): sheet list, one sheet with live recalculation, the Forms table |
| `web/index.tsx`, `web/sheets.css` | macOS and web screen. Every CSS rule is scoped under `.sheets` |
| `ios/index.tsx` | React Native iPhone screen (Grid, Chart and Forms tabs; chart via `react-native-svg`) |
| `tests/formula.test.ts`, `tests/model.test.ts`, `tests/forms.test.ts` | Pure and in-memory fixture tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |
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

## Document schema (version 1)

```text
sheets.sheet.<sheetId>                 one per sheet
  map  meta    v: int 1, title: text, created: int ms, form: text formId (optional link)
  map  chart   range: text "A1:B5", kind: text "bar" | "line"
sheets.region.<sheetId>.<rb>-<cb>      one per 10-row × 5-column block that ever held a value
  map  meta    v: int 1, sheet: text sheetId
  map  cells   "B7" → text, the raw input ("120", "Hotel", "=SUM(B2:B5)")
```

- **Regions.** Row block `rb = floor(row / 10)` and column block `cb = floor(col / 5)`, so `G23` is in `…2-1`. A full sheet is 10 × 6 = 60 region documents, but only regions with content are created. That counts toward the 1024-document space budget. A cell input is at most **256 UTF-8 bytes**, so the live values of a full region are at most 12.5 KiB.
- **Cells.** One map key per cell, keyed by its canonical address. Concurrent writes to one cell are last-writer-wins, and different cells merge. Clearing a cell deletes its key. Clearing a cell in a region this device never held writes nothing. Reads ignore keys that are not canonical, are outside the region, or are not text, so a malformed write cannot move a cell.
- **Only inputs are stored.** Values are never stored. Every device recalculates from the same converged inputs, so totals agree without a second source of truth.
- **Chart.** `range` and `kind` are separate keys, so one device's range change and another's kind change both survive (tested).
- **Sheet IDs** are time plus random base36 with no dots (Hermes has no `crypto.randomUUID`). Sheets are listed with `listDocsByPrefix('sheets.sheet.')`. There is no index document. A region that arrives before its sheet's `meta` waits until the sheet is listed.
- **Reads** check `listDocs`/`hasDoc` first, because reading a missing document creates an empty local copy (tested for sheets and forms).
- **Flushing.** Each committed cell, chart change, rename or link flushes before returning, so there is no pending buffer. An uncommitted edit is committed on blur or cell change on the web, and when the iPhone app leaves `active`. A ref guard stops a blur and a click from writing the same cell twice, because every write adds history (see below). `workspace.onEvent` and `onIntegration` are unsubscribed on unmount.
- **No personal space.** The web screen offers **Create workspace** with a warning that two spaces cannot merge later. The iPhone screen asks the user to link from Devices.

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

Run on 2026-12-18 on macOS (Apple Silicon), Node 24.18.1, suite commit `1ab0754` plus uncommitted work from parallel sessions, SDK checkout `11afca84`. `npx tsx --test apps/sheets/tests/*.test.ts` gives **32/32 pass**. Before the column-order test was added, 31/31 passed three runs in a row.

**Pure and in-memory fixture** (`createTestWorkspace`: one device, no networking, merging or persistence). 24 tests pass.
- `formula.test.ts` (10): precedence, associativity, unary signs and parentheses. References with case and `$`, blanks and text. Ranges and the five functions. Error propagation, with `COUNT` ignoring errors. 18 parse, `#REF!` and `#NAME?` cases with their messages. Cycles (three-cell, self, a range containing its own cell, a dependent, unrelated cells). A 2,000-cell chain. Every limit, including deterministic `#LIMIT!` under the work budget. Input parsing. Number display.
- `model.test.ts` (7): address round-trips. Every cell maps to exactly one of 60 regions. Cells land in their own region documents with one key each. Clearing deletes the key. Bad addresses and over-limit inputs are refused. Foreign keys in a region are ignored. Sheet metadata, chart, rename, form link and listing. No empty copy of a missing sheet. Chart data (header, labels, gaps, limits) and layout (bars on zero, line gaps, ticks, an edited value redraws its bar).
- `forms.test.ts` (7): the table from seeded documents (headers, ID fallback, checkbox answers, ordering, forms known only from responses). Column order from `questionOrder`. Replays dedupe, and a document wins over an event. An event row is replaced by its document. Malformed input is skipped. No empty copies. In-process `forms.response` delivery.

**Real SDK in Node** (`createReplicas`: the web binding's WebAssembly engine behind real `Workspace`s, linked into one personal space over in-memory links). `sync.test.ts`: 8/8 pass.
- **First demo:** the phone goes offline. The Mac edits B2 while the phone edits B3 (same region) and G20 (another region). After reconnecting, both devices hold both edits, calculate the same total (575) and the same dependent formula, and produce identical chart geometry.
- Same-cell writes, both offline and simultaneously online, converge to one of the two values on both devices.
- A chart range set on one device and a chart kind on the other both survive.
- **Forms:** the phone submits offline, then retries the same ID. After reconnecting, the Mac's table, kept the way the screen keeps it, has one row. Publishing the event twice, rewriting the document on the Mac and redelivering from the phone still gives one row on both devices. Sheets created no `forms.*` documents of its own.
- Durable restart of both replicas keeps the sheet, its title and total. An edit made while one is restarted and offline merges afterwards.
- A full region (50 cells × 256 B of incompressible content) plus 30 rewrites of 256 B reaches a third device that was away the whole time.
- **Known gap, tested:** see "Edit history" below.
- A device away for the whole session catches up on 443 cells across many regions and calculates the same `=SUM(A1:Y99)`.

**Real SDK in Chromium** (`tests/browser.mjs`: Vite dev server, profiles `sheets-a`/`sheets-b` linked through Devices over the BroadcastChannel tab transport). Passed 2 of 2 runs.
- The sample sheet appears on B with total 585 and the same four bars.
- Typing 400 into B2 on A updates both totals to 865 and redraws both charts.
- A formula entered through B's formula bar appears on A.
- A self-reference shows `#CYCLE! E1 refers to itself.`
- B's switch to a line chart redraws A's chart.
- B reloads with the merged sheet.
- There were no page or console errors.

A separate single-profile run produced screenshots of the grid, the line chart and the empty Form responses tab. The Form responses tab with real Forms data was **not** exercised in a browser, because it needs the Forms app or seeded documents.

**Not run:** the macOS app, iPhone simulator, physical iPhone, WebRTC Direct and a network break in the browser (tabs on one origin cannot be separated). The iPhone screen has only been type-checked. The React hooks (`useSheet`, `useFormTable`) are exercised only through the browser run. No React test renderer is installed. The Node Forms test reproduces the hook's update logic by hand.

**Typecheck:** `npm run typecheck` passes for the whole project (exit 0, no errors in any app at the time of the run). The Sheets tests, which the root config does not include, also type-check under the root compiler options.

## Edit history and the 32 KiB group limit (measured)

Catch-up after a separation sends either the changes since the peer's version or a whole snapshot. In a personal space (a group), both are capped at 32 KiB (`MAX_SYNC_BLOB_BYTES`), and a snapshot carries the document's **history**, including overwritten cell values. `docSize` reports the compacted size, which drops that history, so it cannot predict the problem. Measured with the real engine for one region:

| Region history | `docSize` | Reaches a device that was away |
| --- | --- | --- |
| 50 cells × 256 B, no rewrites | 13.8 KB | yes |
| 50 cells × 256 B + 30 × 256 B rewrites | 13.8 KB | yes |
| 50 small + 2,000 rewrites of short numbers | 1.0 KB | yes |
| 50 small + 5,000 rewrites of 12-byte numbers | 1.0 KB | **no**, `data_doc_unsyncable` (66.7 KB) |
| 50 small + 140 × 256 B rewrites | 1.5 KB | **no**, `data_doc_unsyncable` (about 37 KB) |

Devices that stay connected receive every change incrementally and are unaffected. A region's history is about 13 bytes per short write, so trouble starts at roughly 2,400 small edits or about 125 maximum-size edits to **one** 50-cell region. A device that was away then never receives that region, though other regions still sync. The screens show a banner naming the affected cells (e.g. `A1:E10`) when `data_doc_unsyncable` arrives. Ordinary demo use stays far below this. A long-lived sheet would not.

## Integration needs

- **Integration session:** run `npm run mac:ui` and `npm run ios:registry`, and build iOS to include Sheets. Run the first demo on the MacBook and a physical iPhone, separating them offline, and record the result. Check the iPhone grid's scrolling (a horizontal `ScrollView` around a virtualized `FlatList`), keyboard avoidance and the `react-native-svg` chart on a device.
- **SDK or Workspace (blocking for long-lived sheets):** history-free catch-up. If group catch-up could send a shallow snapshot (Loro supports shallow snapshots), every LWW-map app would stay under 32 KiB regardless of edit count. An API to read a document's exported snapshot size would let apps warn before the limit. Without either, Sheets would need a coordinated region "generation" rollover (copy live cells into a fresh document while every linked device is connected, like Docs' leader-only restructure). That is not built.
- **Forms contract:** Sheets consumes the pinned schema above, and the Forms session's README matches it. Please also pin `questionOrder` (Sheets uses it only as an optional column-order hint) and keep `questionTitles` entries for removed questions (old responses rely on them). Sheets could use `questionKinds` to tell a short-text answer that looks like `["A"]` apart from a checkbox answer. Today any string that parses as a JSON string array is shown as a checkbox list. Sheets does not import `apps/forms/shared/export.ts`. It keeps its own reader so it never depends on Forms' private modules.
- **No shared-package changes requested.** Sheets uses `createTestWorkspace`, `createReplicas`, `listDocsByPrefix`, `hasDoc`, `readMap`, `documentId` and `onIntegration` as documented.

## Remaining gaps

- Edit-history growth per region (above). There is no rollover or compaction.
- Fixed A1:Z100 grid. There is no row or column insert, delete, resize, copy/paste, fill, undo, number formats or multiple tabs per sheet.
- Cell edits are LWW per cell. Concurrent typing into the same cell keeps one device's whole value, not a character merge.
- Only the five functions in the grammar. There are no comparison operators, `IF`, strings in formulas or cross-sheet references.
- The Forms table is read-only. Copying responses into cells, or charting answer counts, is not built.
- Rendering 2,600 cells as table cells on the web is fine at this size. Larger sheets would need virtualization.
