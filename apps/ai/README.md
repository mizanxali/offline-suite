# Offline AI

Summaries, action items and questions about your own notes, answered by a model that runs on your Mac with no internet. Any linked device can ask. The Mac answers, and the answer syncs back with a label saying where it ran.

**First demo.** The phone requests a summary of a selected note. The Mac generates it with internet disabled, and the phone receives the result. The note remains readable without a model. This scenario passes in Node with the real SDK engine and a scripted model. Apple's model passed separately through the real Swift bridge code on this Mac. It has **not** yet run on the packaged Mac app or a physical iPhone (see [Test results](#test-results)).

## Decisions

These were agreed before building (2026-12-18).

| Question | Decision | Why |
| --- | --- | --- |
| Model | **Apple's on-device model** (Foundation Models framework), called from the Swift host | Nothing to download or bundle, and it is already on the Mac. The development Mac had 2.2 GB free disk, so a 1–2 GB GGUF would barely fit. Verified available on macOS 27.2.1 (M3 Pro). It needs Apple Intelligence turned on. |
| Where the Mac processes requests | **The Mac host, always on.** `clients/macos/runtime.ts` starts the worker when the app launches. | The phone gets answers while the Mac window is closed or another app is open. The WKWebView is told not to throttle while hidden (`inactiveSchedulingPolicy = .none`). |
| Scope | **Summarize, Action items, Ask a question** about the selected text. Each is a one-shot request. | All three use the same pipeline as the brief's summary. Multi-turn chat is a later milestone. |
| Sources | **Keep and Docs picker inside AI** (read-only), plus pasted text, plus the existing `ai.selection` hand-off | No edits to other apps. Keep and Docs publish `ai.selection`, and the shell opens AI with it (see [Integration needs](#integration-needs)). |

Running inference on the phone itself is out of scope. Every device other than the Mac only makes requests.

## Layout

| Path | Contents |
| --- | --- |
| `shared/schema.ts` | Document layout, per-device slots, parsing, limits, prompts, job scheduling (`chooseSlot`, `nextJob`) |
| `shared/jobs.ts` | Requester operations: `request`, `cancel`, `forget`, `listJobs`, `listWorkers`, validation |
| `shared/worker.ts` | `startWorker(workspace, model)`: claims queued jobs, runs the model, writes answers. `Model` interface, error mapping, split-in-halves fallback |
| `shared/sources.ts` | Read-only Keep and Docs readers for the picker and revisions. Re-exports the hand-off holder |
| `shared/handoff.ts` | `ai.selection` hand-off holder (`holdSelection`, `takeSelection`). No imports, so the shells can use it without Keep's and Docs' readers |
| `shared/useAI.ts` | React hook for both screens, the "where inference runs" label, job status text |
| `web/index.tsx`, `web/ai.css` | macOS and web screen. CSS is scoped under `.ai`. `?ai=echo` runs a test worker in the browser |
| `ios/index.tsx` | React Native iPhone screen |
| `tests/schema.test.ts` | Pure logic and in-memory fixture tests |
| `tests/worker.test.ts` | Real SDK replica tests with a scripted model |

Changes outside `apps/ai/` (Mac host, agreed as part of the "native host" decision):

| File | Change |
| --- | --- |
| `clients/macos/Host.swift` | `Assistant` enum. The bridge methods `aiStatus` and `aiGenerate` are handled in Swift before the Python engine. `FoundationModels` imported under `canImport`, with `#available(macOS 26)`. Maps both `LanguageModelError` (macOS 27) and `GenerationError` (macOS 26) to `context` / `guardrail` / `unavailable` / `other`. App Nap held off during generation. `inactiveSchedulingPolicy = .none` |
| `clients/macos/build.sh` | Weak-links `FoundationModels` so the app still launches on macOS 14–15, where AI reports the model as unavailable |
| `clients/macos/runtime.ts` | Wraps the bridge as a `Model` and calls `startWorker` after the workspace opens |

## Run

```sh
npm run dev   # then http://localhost:5173/?profile=ai-mac&ai=echo
npx tsx --test apps/ai/tests/*.test.ts
npm run typecheck
```

In a browser there is no model. With `?ai=echo` the open AI screen answers with the first lines of the text, labelled "Echo test worker (not AI)". This exercises the protocol and UI. Don't use it in a profile linked to a Mac, because it competes with the Mac for requests. The real model runs only in the native Mac app, which picks up these changes on the next `npm run mac:ui` (Swift and UI). The iPhone picks up its screen on the next `npm run ios:registry`. The integration session runs both.

## Document schema (version 1)

```
ai.job.<device>.<slot>   one request and its answer
  map request   v, job (ID, '' when free), kind (summarize | actions | ask), question,
                source (keep | docs | text), sourceId, title, revision, text,
                from (device address), created (ms), cancelled
  map result    job (the request it answers), status (running | done | failed | cancelled),
                output, error, worker (device address), model (label), revision,
                started, finished (ms)
ai.worker.<device>       one per device that runs a model
  map meta      v, address, model, available, reason, updated
```

- **Per-device slots.** `<device>` is the first 8 hex digits of SHA-256 of the device address. `<slot>` is `00`–`19`. A device writes only its own slots, so two devices queueing offline never choose the same document (tested with three replicas).
- **Bounded document budget.** Removed names count against the space's 1024-document ceiling for good. Finished jobs are therefore overwritten, oldest first, rather than removed. Each device uses at most 20 job documents, plus one worker document per Mac. Overwriting a map value does not grow the snapshot. This was measured on real replicas: six 12,000-character rewrites stayed at the same `docSize`. A twenty-first waiting request is refused with "Twenty requests are already waiting for your Mac".
- **Request and answer never share a key writer.** The requester writes `request` and the worker writes `result`. A result is shown only while `result.job` equals `request.job`, so a reused slot never shows the previous answer. `request.job` is written last, after the other request keys.
- **Size limits.** Selections are capped at 8 KiB of UTF-8 (about 1,300 words), answers at 4 KiB and questions at 300 characters. The worst case measured 17,040 bytes (random ASCII at every limit) and 10,477 bytes (random emoji). That is about half the 32 KiB group-snapshot limit in the README. Live and offline catch-up replication worked up to 40 KB on the WebAssembly replicas, but the limit is kept for the Python and React Native bindings.
- **Revision kept.** `request.revision` is the source's revision when it was captured: Keep's `revision(note)` or Docs' `revisionOf(text)`, the same functions their `ai.selection` uses. The worker copies it to `result.revision`. If the note changes later, the card says "The note changed after this request. The answer is about the earlier version." (tested by editing during inference).
- **Where it ran.** Every answer stores `worker` (device address) and `model` ("Apple on-device model"). The screens show "ran on Mac abc…xyz · Apple on-device model · 5.7 s". They also show a live badge: "Runs on your Mac · connected", "The Mac is out of reach, so requests wait here", "The Mac's model is unavailable: Apple Intelligence is turned off" or "Runs on this device".
- **Reads.** Every read lists first, because reading a missing name creates an empty local copy. AI never writes Keep or Docs documents.

## Worker behavior

- **Claiming and processing.** The worker claims the oldest queued job by writing `result.status = running` with its address, and flushes. It then calls the model and writes `done` or `failed`. It processes one job at a time and rescans on every `data_changed` for `ai.job.*` and when the personal space appears.
- **Cancel.** The requester sets `request.cancelled`. A running answer is discarded and the job becomes `cancelled`. The Apple call itself is not interrupted.
- **Restart.** A job this worker left `running` (a crash or quit mid-run) is run again on the next start. Another worker's run is taken over after 10 minutes.
- **Model unavailable.** For example, when Apple Intelligence is turned off. The worker publishes `available: false` with the reason, leaves jobs queued and checks again every 60 s.
- **Errors.** Guardrail refusals and other failures become `failed` with a readable reason. They are not retried in the same run.
- **Context overflow.** The text is split at the paragraph nearest the middle, each half is answered, and the halves are combined, up to two levels deep. Action items are merged and deduplicated without another model call. The macOS 27 model accepted a 30 KB prompt without overflowing, so in practice this is a safety net. It is covered with a scripted model only.
- **Remove.** Clears the request text and answer on every device and frees the slot. Any linked device may remove a finished job.

## Integration needs

1. [x] **Hand-off from Keep and Docs: done.** Keep's "Send to AI" and Docs' "Ask AI about selection" publish `ai.selection`. The web and Mac shell (`clients/web/main.tsx`) and the iPhone shell (`clients/ios/App.tsx`) listen with `onIntegration` and call `routeIntegration` from `clients/shared/handoffs.ts`. It calls `holdSelection(event)` and opens AI, which takes the selection on mount and shows "Selection shared from Keep" (or Docs). While AI is open, the shell does nothing and AI listens directly, so a selection is never held twice. An empty selection, or a client without AI installed, leaves the open app alone. Verified: routing in `tests/shell.test.ts` (pure logic). In Chromium, `tests/handoffs.mjs` passes against `npm run dev`: Keep → Send to AI opens AI with the note and the label. Docs' button and the iPhone shell are type-checked only (the iPhone app needs a rebuild by the integration session).
2. **Rebuild the Mac app** (`npm run mac:ui`) to include `Host.swift`, `build.sh` and the worker. Then run `npm run mac:smoke`. The smoke test does not cover AI.
3. **Regenerate the iOS registry** (`npm run ios:registry`) so the iPhone includes `apps/ai/ios`.
4. **Physical run of the done-when scenario.** The internet uplink and cellular should be off, the Mac window closed, and the phone queueing while the Mac is out of reach and then reconnecting. Record the time.

## Dependencies and permissions

No new packages. The screens use `react`, `react-native`, `lucide-react` and `lucide-react-native` with `react-native-svg`, plus `@suite/workspace`, `@suite/ui` and `@suite/contracts`. The Mac needs macOS 26 or later with Apple Intelligence enabled to answer. Older macOS builds and launches, and AI reports the model as unavailable. No new entitlements or permissions.

## Test results

Run on 2026-12-18 with suite commit `2775bdc` (plus this uncommitted work) on a MacBook with an M3 Pro and macOS 27.2.1.

**In-memory fixture and pure logic** (`createTestWorkspace`, no networking): 13/13 pass in `tests/schema.test.ts`.
- slot names, slot choice and reuse, the 20-slot refusal and slot reuse after Remove
- stale results ignored after a slot is reused
- job scheduling, including resuming its own interrupted run, taking over stale runs and skipping failed jobs
- UTF-8 clipping and validation
- prompts, the split point and bridge error codes
- the "where it runs" label
- the hand-off holder

**Real SDK in Node** (`createReplicas`: the engine's WebAssembly build behind real Workspaces, linked over in-memory links, with a scripted model): 8/8 pass in `tests/worker.test.ts`.
- **First demo:** the Mac creates a Keep note, the phone picks it, goes offline and queues a summary. The job stays queued and the Mac sees nothing. On reconnect the Mac answers, and the phone receives `done` with the Mac's address, model label and original revision. The note is unchanged.
- A note edited during inference: the result keeps the original revision, the model saw the original text, and the card flags the change.
- Cancel while running discards the answer.
- A worker stopped mid-run resumes the job after a restart.
- Context overflow is answered in halves and combined.
- A guardrail failure gives a readable reason and is not retried.
- While the model is unavailable, the phone sees the reason and the job waits. It runs once the model is back.
- Two devices queue offline at once into different documents. The worst-case document is under 32 KiB. 25 more requests reuse the same 20 documents.

**Swift bridge on this Mac** (the `Assistant` enum extracted from `Host.swift` into a Swift script, against Apple's real on-device model, outside the app):
- `aiStatus` returned available.
- `aiGenerate` turned the trip note into four correct action items.
- Bad arguments return `other: Invalid request`.
- A 30 KB prompt did not overflow on macOS 27.
- A plain summary took 5.7 s cold.
- `Host.swift` compiles without warnings with `FoundationModels` weak-linked (checked with `otool -L`).

**Browser** (Chromium through Playwright against `npm run dev`, one profile, `?ai=echo`), no console errors:
- create a workspace, write a Keep note, pick it in AI
- summarize the whole note
- select one line and ask a question: only that line was sent
- both answers rendered with the "ran on this device" label

**Mac UI bundle:** `vite build --mode macos` succeeds with the worker included (built to a temporary folder, not the shared app).

**Not run yet:**
- the packaged Mac app with the new `Host.swift`
- the iPhone screen in a simulator or on a device. It is type-checked only. Selecting part of a read-only `TextInput` to send a passage on iPhone is unverified. Without a selection it sends the whole note.
- the physical done-when scenario
- browser-to-browser sync with two profiles. Sync between devices is covered by the replica tests.

**Shell hand-off** (added later on 2026-12-18, suite commit `0fe4a8b` plus uncommitted work): `tests/shell.test.ts` covers `routeIntegration` (opens AI with the selection held, not when AI is open, not installed or the text is empty) as pure logic. `tests/handoffs.mjs` (Chromium, two linked profiles, real SDK over the browser transport, against the shared dev server) checks that Keep's Send to AI opens AI with "Selection shared from Keep". The Mac app renders the same shell but was not rebuilt. The iPhone shell is type-checked only.
