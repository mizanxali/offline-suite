# Offline Forms

Surveys with short text, multiple-choice and checkbox questions. Each question has a stable ID, and each submission is stored as its own document with the form version it answered, so editing a form never makes old answers unreadable. Counts and charts are derived from the submissions alone. The Mac (and web) builds forms, fills them in and shows results. The iPhone fills them in and shows results. [Offline Sheets](../sheets/README.md) reads submissions by ID.

For example, a phone submits a survey while disconnected. After reconnecting, the Mac shows exactly one new response and an updated chart, and replaying the same submission never adds a second one.

## Features

- A form builder with short text, multiple-choice and checkbox questions, required questions, reordering and a description.
- Versioned publishing: edits are held in a draft until **Publish version N**, and each response keeps the version it answered.
- A fill-in view on every client, with validation and a submission ID that makes retries and double taps safe.
- Results with bar charts per question and individual responses, each shown with the wording of its own version.
- A sample survey to try things quickly.

## Try it

```sh
npm run dev            # then open http://localhost:5173/?profile=forms-a and ?profile=forms-b
```

Link the two profiles through **Devices**. In Forms choose **Add sample survey** (or **New form**, then **Publish form**). Fill it in on the other profile and watch **Responses** update.

## Code layout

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

## Data model (schema version 1)

### Contract shared with Sheets

Sheets reads these fields directly, so they change only together with Sheets.

| Document | Collection | Contents |
| --- | --- | --- |
| `forms.form.<formId>` (`documentId('forms','form',formId)`) | map `meta` | `v` int 1, `title` text, `version` int |
| | map `questionTitles` | `questionId` → title text. **Entries for removed questions are kept** |
| `forms.response.<submissionId>` (`documentId('forms','response',id)`) | map `response` | `v` int 1, `formId` text, `version` int, `submittedAt` text (ISO 8601 from `toISOString()`) |
| | map `answers` | `questionId` → text. Short text and multiple choice store the plain string. Checkboxes store a JSON-encoded string array in the form's option order, such as `["A","C"]`. Unanswered optional questions have no key |

On submit, the app also calls `workspace.publish({ v: 1, type: 'forms.response', formId, version, submissionId, answers })` with checkbox answers as `string[]`. It does this only for submissions made on this device. A retried submit publishes the same `submissionId` again, so consumers dedupe by ID. Responses from other devices reach consumers through `data_changed` on `forms.response.*`.

**Reader for other apps** (`apps/forms/shared/export.ts`):

- `listFormResponses(data, space, formId)` returns `forms.response` Integration objects sorted by `submittedAt`, then `submissionId`, one per response document. It skips incomplete or unreadable documents and decodes checkbox answers using the form's `questionKinds`. When this device does not yet hold the form, it decodes any value that parses as a JSON string array.
- `readFormSchema(data, space, formId)` returns `{ title, version, questionTitles }`. When this device does not hold the form, it returns `version: 0` with empty fields. It never returns null.
- `listFormSubmissions` returns the same events plus `submittedAt`. `listFormIds` lists the forms on this device.
- Every reader calls `hasDoc` or `listDocsByPrefix` before reading, so it never creates an empty local copy.

Sheets keeps its own reader of this layout (`apps/sheets/shared/forms.ts`) rather than importing `export.ts`.

### Forms' own collections in the form document

| Collection | Type | Contents | Concurrent behavior |
| --- | --- | --- | --- |
| `meta` | map | Contract fields plus `description` (text) and `created`/`edited` (int ms) | LWW per key |
| `questionKinds` | map | `qid` → `short` / `choice` / `checkbox`. Fixed once published | Never rewritten, so answer decoding is stable |
| `questionOptions` | map | `qid` → JSON string array of option labels | LWW per question |
| `questionRequired` | map | `qid` → bool | LWW per question |
| `questionOrder` | map | `qid` → `orderBetween` key. Sorted by (key, qid) | Only new questions get keys unless the order changed |
| `questionRemoved` | map | `qid` → `true` tombstone. The title stays in `questionTitles` | Per question |
| `versions` | map | `"<n>"` → JSON snapshot `[{id,title,kind,options}]` of the questions in version n | Used to render old responses with their original wording |

- **Versioning.** Adding, removing, retitling or reordering questions, or changing options or required, raises `meta.version` by one. Each publish raises it once, however many edits it contains. Changing only the form title or description leaves the version alone. Publishing writes only the fields that differ from the form as it was when editing began, so another device's concurrent edits to other questions survive.
- **Concurrent publishes.** If two devices each publish offline from version 1, both write version 2. The questions merge per field, and one device's `versions["2"]` snapshot wins. Responses keyed by question ID stay readable either way, because titles come from the snapshot or from `questionTitles`. The next publish moves to 3.
- **Old submissions.** A response keeps the version it answered, and the responses view lays it out with that version's snapshot. A removed question is marked "(removed later)". Options that are no longer offered still count, marked "(no longer offered)".
- **One response per submission.** The fill-in view picks a submission ID once and reuses it for retries, double taps and failed saves. A new ID comes only from **Submit another response**. `submitResponse` writes `answers` and then the `response` map, and flushes once. If the device already holds a complete response with that ID, it returns the stored one without writing. A replay after reconnecting or restarting, or the same submission written on two devices, therefore converges to one document.
- **Validation.** Required questions must be answered. A choice or checkbox answer must be a current option. Short text is trimmed and capped at 2000 characters. Answers to questions that are no longer in the form are dropped.
- **No personal space.** The web screen offers **Create workspace**, with a warning that two workspaces cannot be merged later. The iPhone screen asks the user to link from Devices.
- **Flushing.** Publish and submit flush before returning. Typing in the builder stays in local React state until publish.

## Dependencies and permissions

No extra packages. The screens use `react`, `react-native`, `lucide-react` (web), `lucide-react-native` (iPhone), `@suite/workspace`, `@suite/ui` and `@suite/contracts`. No permissions are needed.

## Known limitations

- **Document budget.** Every submission is its own document. A peer accepts at most 1024 document names in one space from other devices, shared by every app and including removal records. If one phone submitted about 1000 responses, the rest would stop reaching the Mac. A larger deployment would need batching or a per-device response log, which would change the Sheets contract.
- `listFormResponses` reads every response document in the space and filters by `formId`, which is linear in all responses.
- Forms cannot be deleted or closed to new responses.
- The `versions` snapshots grow with each publish. A form with many questions and dozens of versions could approach the 32 KiB group snapshot limit. Data size warnings appear in the shell's error banner.
- Option labels are the stored answer values. Renaming an option counts earlier answers under the old label as "(no longer offered)".
- No builder on the iPhone, and no response export, editing or deletion.

## Tests

```sh
npx tsx --test apps/forms/tests/*.test.ts
node apps/forms/tests/browser.mjs            # needs npm run dev; SHOT=/tmp/forms saves screenshots
npm run typecheck
```

**In-memory fixture** (`tests/forms.test.ts`): stable question IDs and int version fields, one version bump per publish (title-only edits do not bump it, a reorder does, an unchanged draft writes nothing, a published question cannot change type), draft validation, the exact stored layout of a response and the `listFormResponses` object, invalid answers refused per question, retried submits keeping the first answers, counts across versions including removed questions and retired options, and readers creating no empty copies.

**Real SDK in Node** (`tests/sync.test.ts`):

- The phone submits offline and the Mac shows 0. After the first reconnect the Mac has exactly 1 response and the chart updates. The phone disconnects again and replays the same submission ID with different answers. After the second reconnect both devices still show exactly 1 response with the original answers.
- The same submission written on both devices while they were apart converges to one response.
- The Mac publishes v2 (removing a question and an option, renaming one and adding one) while the offline phone submits v1. Both devices list both responses with their versions, and the v1 response shows its v1 wording.
- Concurrent offline edits to different questions on both devices all survive, and two offline submissions, one from each device, are both kept.
- A response submitted offline survives a restart of the phone, a replay after the restart adds nothing, and the Mac still has exactly one after its own restart.

**Browser** (`tests/browser.mjs`, two linked Chromium profiles): A built and published a poll, B filled it in and double-clicked Submit, and A showed exactly 1 response with correct charts. A removed a question and published v2, and the v1 response showed it as "(removed later)". Everything survived a reload, with no page or console errors.

**MacBook and Android phone** (Mac app and the Android release build on a Samsung Galaxy M17, Android 17, linked over shared Wi-Fi with DNS-SD/TCP, SDK `11afca84`, 2026-12-18). The router kept its internet uplink. Separations turned the phone's Wi-Fi off:

- **Offline submission:** the Mac's sample survey appeared on the phone. The phone submitted it with Wi-Fi off and showed *Saved on this phone*. After reconnecting, then disconnecting and reconnecting again, the Mac had exactly one response with the right choices and text. Keyboard avoidance kept the text field above the keyboard.

### UI verification

With `npm run dev` running, use `node tests/ui.mjs` from the repository root. The Chromium check passed with a fresh browser SDK profile at 320, 375, 768, 1024 and 1280 px. It checks the opening screen for horizontal overflow. The visual review covered the form list and sample survey.

The app suite passed 15 tests on the final run. Typecheck passed. The UI uses the existing Lucide packages. Verify the updated native screens on iPhone and Android and in the packaged Mac client before release.

## Open work

This section tracks checks still to run. It will be removed once they are done.

- [ ] Run the example above on the MacBook and a physical iPhone. Separate them (turn off Local Network permission for the iPhone app, or unplug USB), submit on the iPhone, reconnect twice and check for exactly one response.
- [ ] Open the iPhone screen on a device: keyboard avoidance with long forms, radio and checkbox hit areas, and the results bars.
