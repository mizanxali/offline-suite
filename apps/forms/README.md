# Offline Forms

Surveys with short text, multiple-choice and checkbox questions. Each question has a stable ID. Each submission is stored as its own document with the form version it answered. Counts and charts come from the submissions alone. The Mac (and web) builds forms, fills them in and shows results. The iPhone is the main place to fill them in and can show results. Sheets reads submissions by ID through `shared/export.ts`.

**First demo.** A phone submits a survey while disconnected. After reconnecting, the Mac adds exactly one response and updates the chart. The phone then disconnects again, replays the same submission and reconnects, and the Mac still shows one. This passes against the real SDK engine in Node (see [Test results](#test-results)). It has not been run on a physical iPhone.

## Layout

| Path | Contents |
| --- | --- |
| `shared/export.ts` | Pinned-schema reader for other apps: `listFormResponses`, `readFormSchema`, plus `listFormSubmissions`, `listFormIds`, `readQuestionKinds`, `encodeAnswer`/`decodeAnswer`. Imports only `@suite/workspace` and `@suite/contracts` |
| `shared/schema.ts` | Form document layout, form parsing, IDs, limits |
| `shared/forms.ts` | Portable operations: create, publish edits with a version bump, answer validation, idempotent submit, submit with `forms.response` publish, summaries, per-version response layout, sample survey |
| `shared/useForms.ts` | React hooks for both screens (React only): forms and responses kept fresh from `data_changed`, fill-in state with a stable submission ID |
| `web/index.tsx`, `web/forms.css` | macOS and web screen: form list, builder, fill-in view, responses with bar charts and individual responses. All CSS is scoped under `.forms` |
| `ios/index.tsx` | React Native iPhone screen: form list, fill-in view, results with bar charts |
| `tests/forms.test.ts` | In-memory fixture tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |
| `tests/browser.mjs` | Two linked Chromium profiles against the dev server |

## Run

```sh
npm run dev            # already running in this checkout; open http://localhost:5173/?profile=forms-a
npx tsx --test apps/forms/tests/*.test.ts
node apps/forms/tests/browser.mjs            # needs the dev server; SHOT=/tmp/forms saves screenshots
npm run typecheck
```

For a two-peer browser check, open `?profile=forms-a` and `?profile=forms-b`, then link them through **Devices**. In Forms choose **Add sample survey** (or **New form**, then **Publish form**). Fill it in on the other profile and watch **Responses** update. The Mac app picks up the screen on the next `npm run mac:ui`. The iPhone picks it up on the next `npm run ios:registry`. The integration session runs both.

## Document schema (version 1)

### Pinned contract shared with Sheets

Do not change these fields without coordinating with Sheets.

| Document | Collection | Contents |
| --- | --- | --- |
| `forms.form.<formId>` (`documentId('forms','form',formId)`) | map `meta` | `v` int 1, `title` text, `version` int |
| | map `questionTitles` | `questionId` → title text. **Entries for removed questions are kept** |
| `forms.response.<submissionId>` (`documentId('forms','response',id)`) | map `response` | `v` int 1, `formId` text, `version` int, `submittedAt` text (ISO 8601 from `toISOString()`) |
| | map `answers` | `questionId` → text. Short text and multiple choice store the plain string. Checkboxes store a JSON-encoded string array in the form's option order, such as `["A","C"]`. Unanswered optional questions have no key |

On submit, the app also calls `workspace.publish({ v: 1, type: 'forms.response', formId, version, submissionId, answers })` with checkbox answers as `string[]`. A retried submit publishes the same `submissionId` again, so consumers dedupe by ID.

**Reader for other apps** (`apps/forms/shared/export.ts`):
- `listFormResponses(data, space, formId)` returns `forms.response` Integration objects sorted by `submittedAt`, then `submissionId`. It returns one per response document. It skips incomplete or unreadable documents and decodes checkbox answers using the form's `questionKinds`. When this device does not yet hold the form, it decodes any value that parses as a JSON string array.
- `readFormSchema(data, space, formId)` returns `{ title, version, questionTitles }`. When this device does not hold the form, it returns `version: 0` with empty fields. It never returns null.
- `listFormSubmissions` returns the same events plus `submittedAt`. `listFormIds` lists the forms on this device.
- Every reader calls `hasDoc` or `listDocsByPrefix` before reading, so it never creates an empty local copy (tested).

### Forms' own collections in the form document

| Collection | Type | Contents | Concurrent behavior |
| --- | --- | --- | --- |
| `meta` | map | Pinned fields plus `description` (text) and `created`/`edited` (int ms) | LWW per key |
| `questionKinds` | map | `qid` → `short` / `choice` / `checkbox`. Fixed once published | Never rewritten, so answer decoding is stable |
| `questionOptions` | map | `qid` → JSON string array of option labels | LWW per question |
| `questionRequired` | map | `qid` → bool | LWW per question |
| `questionOrder` | map | `qid` → `orderBetween` key. Sorted by (key, qid) | Only new questions get keys unless the order changed |
| `questionRemoved` | map | `qid` → `true` tombstone. The title stays in `questionTitles` | Per question |
| `versions` | map | `"<n>"` → JSON snapshot `[{id,title,kind,options}]` of the questions in version n | Used to render old responses with their original wording |

- **Versioning.** Adding, removing, retitling or reordering questions, or changing options or required, raises `meta.version` by one. Each publish raises it once, however many edits it contains. Changing only the form title or description leaves the version alone. The builder holds edits in a local draft until **Publish version N**. Publishing writes only the fields that differ from the form as it was when editing began, so another device's concurrent edits to other questions survive (tested).
- **Concurrent publishes.** If two devices each publish offline from version 1, both write version 2. The questions merge per field, and one device's `versions["2"]` snapshot wins. Responses keyed by question ID stay readable either way, because titles come from the snapshot or from `questionTitles`. The next publish moves to 3.
- **Old submissions.** A response keeps the version it answered. The responses view lays it out with that version's snapshot. A removed question is marked "(removed later)". Options that are no longer offered still count, marked "(no longer offered)" (tested).
- **One response per submission.** The fill-in view picks a submission ID once and reuses it for retries, double taps and failed saves. A new ID comes only from **Submit another response**. `submitResponse` writes `answers` and then the `response` map, and flushes once. If the device already holds a complete response with that ID, it returns the stored one without writing. A replay after reconnecting or restarting, or the same submission written on two devices, therefore converges to one document (tested).
- **Validation.** Required questions must be answered. A choice or checkbox answer must be a current option. Short text is trimmed and capped at 2000 characters. Answers to questions that are no longer in the form are dropped.
- **No personal space.** The web screen offers **Create workspace** with a warning that two workspaces cannot be merged later. The iPhone screen asks the user to link from Devices.
- **Flushing.** Every write flushes before returning (publish and submit). Typing in the builder stays in local React state until publish, so nothing needs to be flushed on page hide.

## Dependencies

No new packages. The screens use packages the clients already install: `react`, `react-native`, `lucide-react` (web), `lucide-react-native` (iPhone), `@suite/workspace`, `@suite/ui` and `@suite/contracts`. No permissions are needed.

## Test results

Run on 2026-12-18 with suite commit `1ab0754` (plus uncommitted work from parallel sessions) and SDK checkout `11afca84`.

**In-memory fixture** (`createTestWorkspace`, no networking or merging): 8/8 pass in `tests/forms.test.ts`.
- A new form is version 1 with stable question IDs. `meta.v` and `meta.version` are stored as ints.
- One publish that adds, removes and changes questions bumps the version once and keeps the removed title. Title-only edits do not bump it. A reorder bumps it. An unchanged draft writes nothing. A published question cannot change type.
- Draft validation.
- Answer encoding and decoding: the exact stored layout of a response, checkbox JSON in option order, and the `listFormResponses` contract object.
- Invalid answers are refused with per-question errors and nothing is stored.
- A retried submit keeps the first answers and time, and both publishes carry the same submission ID.
- Counts derived from submissions across versions 1 and 2. These include removed questions, options that are no longer offered and another form's responses (excluded). An old response renders with its version's titles.
- Readers create no empty copies, incomplete responses are skipped and odd form data parses safely.

**Real SDK in Node** (`createReplicas` from `@suite/workspace/replicas`: the engine's WebAssembly build behind real `Workspace`s, linked into one personal space over in-memory links): 7/7 pass in `tests/sync.test.ts`.
- **First demo:** the phone submits offline and the Mac shows 0. After the first reconnect the Mac has exactly 1 response, the chart shows Saturday 1 and `data_changed` fired. The phone disconnects again and replays the same submission ID with different answers, which returns the stored one. After the second reconnect both devices still show exactly 1 response with the original answers.
- The same submission written on both devices while they were apart converges to one response.
- The Mac publishes v2 (removing a question and an option, renaming one and adding one) while the offline phone submits v1. After reconnecting, both devices list both responses with their versions. The v1 response shows its v1 wording, including the removed question. The summary and `readFormSchema` agree on both devices.
- Concurrent offline edits to different questions on both devices all survive.
- Two offline submissions, one from each device, are both kept.
- **Durable restart:** the phone submits offline, restarts while still offline and keeps the response. A replay after the restart adds nothing. After reconnecting, the Mac restarts and still has exactly one response and the form.
- Reading a missing form or its responses creates no empty copy.

**Browser, web client only** (`tests/browser.mjs`): Playwright Chromium against the running `npm run dev`. It used two fresh profiles, `forms-a` and `forms-b`, linked through Devices over the SDK's BroadcastChannel tab transport. **Pass:**
1. A built "Lunch poll" from scratch and published v1.
2. B filled it in and double-clicked Submit.
3. A showed exactly 1 response with correct bar charts.
4. A removed a question and published v2. B saw v2. The v1 response showed the removed question as "(removed later)".
5. B reloaded and still showed v2 and 1 response.

There were no page or console errors. Two tabs on one origin cannot be separated, so the offline part of the demo is covered only by the Node replica tests.

**Not run:** the native Mac app, the iPhone screen (on a simulator or a device), and the physical-device first demo. The iPhone screen is type-checked only. `npm run typecheck` passes for the whole project, including the other apps' work in progress at the time.

## Integration needs

- [ ] Integration session: `npm run mac:ui` and `npm run ios:registry` with an iOS build to include Forms. No shared files changed.
- [ ] Run the first demo on the MacBook and a physical iPhone. Separate them, as the Keep README describes (turn off Local Network permission or unplug USB). Submit on the iPhone, reconnect twice and record the result.
- [ ] Check the iPhone screen on a device: keyboard avoidance with long forms, radio and checkbox hit areas, and the results bars.
- [ ] **Sheets:** consume `apps/forms/shared/export.ts`, or keep its own reader. The Sheets session's `apps/sheets/shared/forms.ts` reads the same pinned layout, and its test helper writes identical documents. Forms publishes `forms.response` only for local submits. Responses that arrive from another device reach Sheets through `data_changed` on `forms.response.*`.
- No shared API or contract changes requested.

## Remaining gaps

- **Document budget.** Every submission is its own document, as pinned. The SDK lets a peer name at most 1024 documents in one space, and documents a device creates itself do not count (`../offline-protocol-sdk/docs/data.md`). That limit covers every app and the removal records. If one phone submitted about 1000 responses, plus its other documents, the rest would stop reaching the Mac. A larger deployment would need batching or a per-device response log. That would change the Sheets contract.
- `listFormResponses` reads every response document in the space and filters by `formId`. This is fine for demo sizes but linear in all responses.
- Forms cannot be deleted or closed to new responses yet. A removal would need tombstone handling for responses that arrive later.
- The `versions` snapshots grow with each publish. A form with many questions and dozens of versions could approach the 32 KiB group snapshot limit. Data size warnings appear in the shell's error banner.
- Option labels are the stored answer values. Renaming an option counts earlier answers under the old label as "(no longer offered)". They are not merged into the new label.
- No builder on the iPhone, by design for this brief. There is no response export, editing or deletion.
