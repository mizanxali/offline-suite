# Offline AI

Summaries, action items and questions about your own notes, answered by a model that runs on your Mac with no internet. Any linked device can ask. The Mac answers, and the answer syncs back with a label saying where it ran.

For example, the phone requests a summary of a selected note while the Mac is out of reach. The request waits. When the Mac is back, it generates the summary with the internet disabled, and the phone receives the result. The note itself stays readable without any model.

## Features

- **Summarize**, **Action items** and **Ask a question** about a selected note or passage.
- Notes from Keep and Docs chosen inside AI, pasted text, or a selection sent from Keep's **Send to AI** and Docs' **Ask AI about selection**.
- Requests from any linked device queue while the Mac is away and are answered when it returns, even with the Mac's window closed.
- Every answer says where it ran and which model answered it, and warns if the note changed after the request.
- Cancel and remove requests from any device.

## Design

| Question | Choice | Why |
| --- | --- | --- |
| Model | **Apple's on-device model** (Foundation Models framework), called from the Swift host | Nothing to download or bundle, since it is already on the Mac. It needs macOS 26 or later with Apple Intelligence turned on. |
| Where requests are processed | **The Mac host, always on.** `clients/macos/runtime.ts` starts the worker when the app launches | The phone gets answers while the Mac window is closed or another app is open. The WKWebView is told not to throttle while hidden (`inactiveSchedulingPolicy = .none`). |
| Scope | **Summarize, Action items, Ask a question** about the selected text. Each is a one-shot request | All three use the same pipeline. Multi-turn chat is not built. |
| Sources | **Keep and Docs picker inside AI** (read-only), pasted text, and the `ai.selection` hand-off | AI never edits other apps' documents. Keep and Docs publish `ai.selection`, and the shell opens AI with it. |

Every device other than the Mac only makes requests. Running a model on the phone itself would need its own compatible model and runtime.

## Try it

```sh
npm run dev   # then open http://localhost:5173/?profile=ai-mac&ai=echo
```

A browser has no model. With `?ai=echo` the open AI screen answers with the first lines of the text, labelled "Echo test worker (not AI)". This exercises the protocol and the screens. Don't use it in a profile linked to a Mac, because it competes with the Mac for requests. The real model runs only in the native Mac app.

## Code layout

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

The model is reached through the Mac host:

| File | Role |
| --- | --- |
| `clients/macos/Host.swift` | The `Assistant` bridge. `aiStatus` and `aiGenerate` are handled in Swift before the Python engine. `FoundationModels` is imported under `canImport` with `#available(macOS 26)`. Model errors map to `context`, `guardrail`, `unavailable` or `other`. App Nap is held off during generation |
| `clients/macos/build.sh` | Weak-links `FoundationModels`, so the app still launches on older macOS, where AI reports the model as unavailable |
| `clients/macos/runtime.ts` | Wraps the bridge as a `Model` and calls `startWorker` after the workspace opens |

## Data model (schema version 1)

```text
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

- **Per-device slots.** `<device>` is the first 8 hex digits of SHA-256 of the device address. `<slot>` is `00`–`19`. A device writes only its own slots, so two devices queueing offline never choose the same document.
- **Bounded document budget.** Removed names count against the space's 1024-document ceiling for good, so finished jobs are overwritten, oldest first, rather than removed. Each device uses at most 20 job documents, plus one worker document per Mac. Overwriting a map value does not grow the snapshot: six 12,000-character rewrites on real replicas stayed at the same `docSize`. A twenty-first waiting request is refused with "Twenty requests are already waiting for your Mac".
- **Request and answer never share a writer.** The requester writes `request` and the worker writes `result`. A result is shown only while `result.job` equals `request.job`, so a reused slot never shows the previous answer. `request.job` is written last, after the other request keys.
- **Size limits.** Selections are capped at 8 KiB of UTF-8 (about 1,300 words), answers at 4 KiB and questions at 300 characters. The worst case measured 17,040 bytes (random ASCII at every limit) and 10,477 bytes (random emoji), about half the 32 KiB group snapshot limit.
- **Revision kept.** `request.revision` is the source's revision when it was captured, using the same functions as Keep's and Docs' `ai.selection`. The worker copies it to `result.revision`. If the note changes later, the card says "The note changed after this request. The answer is about the earlier version."
- **Where it ran.** Every answer stores `worker` (device address) and `model` ("Apple on-device model"). The screens show, for example, "ran on Mac abc…xyz · Apple on-device model · 5.7 s", and a live badge: "Runs on your Mac · connected", "The Mac is out of reach, so requests wait here", "The Mac's model is unavailable: Apple Intelligence is turned off" or "Runs on this device".
- **Reads.** Every read lists first, because reading a missing name creates an empty local copy. AI never writes Keep or Docs documents.

## Worker behavior

- **Claiming and processing.** The worker claims the oldest queued job by writing `result.status = running` with its address, and flushes. It then calls the model and writes `done` or `failed`. It processes one job at a time and rescans on every `data_changed` for `ai.job.*` and when the personal space appears.
- **Cancel.** The requester sets `request.cancelled`. A running answer is discarded and the job becomes `cancelled`. The model call itself is not interrupted.
- **Restart.** A job this worker left `running` (a crash or quit mid-run) is run again on the next start. Another worker's run is taken over after 10 minutes.
- **Model unavailable**, for example when Apple Intelligence is turned off. The worker publishes `available: false` with the reason, leaves jobs queued and checks again every 60 s.
- **Errors.** Guardrail refusals and other failures become `failed` with a readable reason. They are not retried in the same run.
- **Context overflow.** The text is split at the paragraph nearest the middle, each half is answered, and the halves are combined, up to two levels deep. Action items are merged and deduplicated without another model call. Apple's model on macOS 27 accepted a 30 KB prompt without overflowing, so in practice this is a safety net.
- **Remove.** Clears the request text and answer on every device and frees the slot. Any linked device may remove a finished job.

## Hand-off from Keep and Docs

Keep's **Send to AI** and Docs' **Ask AI about selection** publish `ai.selection`. The web, Mac and iPhone shells listen with `onIntegration` and call `routeIntegration` from `clients/shared/handoffs.ts`, which holds the selection with `holdSelection` and opens AI. AI takes the selection when it opens and shows "Selection shared from Keep" (or Docs). While AI is open, the shell does nothing and AI listens directly, so a selection is never held twice. An empty selection, or a client without AI, leaves the open app alone.

## Dependencies and permissions

No extra packages. The screens use `react`, `react-native`, `lucide-react` and `lucide-react-native` with `react-native-svg`, plus `@suite/workspace`, `@suite/ui` and `@suite/contracts`. The Mac needs macOS 26 or later with Apple Intelligence enabled to answer. On older macOS the app still runs, and AI reports the model as unavailable. No entitlements or permissions are needed.

## Known limitations

- Only the Mac runs a model. Other devices queue requests until a Mac is reachable.
- One-shot requests only. There is no multi-turn chat.
- Cancelling discards a running answer but does not stop the model call.
- On the iPhone, sending part of a note relies on selecting text in a read-only field. Without a selection it sends the whole note.

## Tests

```sh
npx tsx --test apps/ai/tests/*.test.ts
npm run typecheck
```

**In-memory fixture and pure logic** (`tests/schema.test.ts`): slot names, choice and reuse, the 20-slot refusal, stale results ignored after a slot is reused, job scheduling (resuming an interrupted run, taking over stale runs, skipping failed jobs), UTF-8 clipping and validation, prompts, the split point, bridge error codes, the "where it runs" label and the hand-off holder.

**Real SDK in Node** (`tests/worker.test.ts`, linked replicas with a scripted model):

- The Mac creates a Keep note. The phone picks it, goes offline and queues a summary, and the Mac sees nothing. On reconnect the Mac answers, and the phone receives `done` with the Mac's address, model label and original revision. The note is unchanged.
- A note edited during inference: the result keeps the original revision, the model saw the original text, and the card flags the change.
- Cancel while running discards the answer, and a worker stopped mid-run resumes the job after a restart.
- Context overflow is answered in halves and combined. A guardrail failure gives a readable reason and is not retried.
- While the model is unavailable, the phone sees the reason and the job waits, then runs once the model is back.
- Two devices queue offline at once into different documents, the worst-case document is under 32 KiB, and 25 more requests reuse the same 20 documents.

**Shell hand-off** (`tests/shell.test.ts` and `tests/handoffs.mjs` at the root): routing opens AI with the selection held, but not when AI is already open, not installed or the text is empty. In Chromium, Keep's **Send to AI** opens AI with "Selection shared from Keep".

**Apple's model through the Swift bridge** (the `Assistant` code from `Host.swift` run against the real on-device model on an M3 Pro with macOS 27.2.1): `aiStatus` reported the model available, `aiGenerate` turned a trip note into four correct action items, bad arguments returned a readable error, a 30 KB prompt did not overflow, and a plain summary took 5.7 s cold. `Host.swift` compiles without warnings with `FoundationModels` weak-linked.

**Browser** (one profile with `?ai=echo`): a Keep note picked in AI was summarized, a question about one selected line sent only that line, and both answers showed the "ran on this device" label, with no console errors.

**MacBook and Android phone** (Mac app and the Android release build on a Samsung Galaxy M17, Android 17, linked over shared Wi-Fi with DNS-SD/TCP, SDK `11afca84`, 2026-12-18). The router kept its internet uplink. Separations turned the phone's Wi-Fi off:

- **Mac answers:** a summary of a Keep note requested on the phone was answered by the Mac's on-device model in 1.0 s.

### UI verification

With `npm run dev` running, use `node tests/ui.mjs` from the repository root. The Chromium check passed with a fresh browser SDK profile at 320, 375, 768, 1024 and 1280 px. It checks the opening screen for horizontal overflow. The visual review covered Paste text and source search.

The app suite passed 21 tests on the final run. Typecheck passed. The UI uses the existing Lucide packages. Verify the updated native screens on iPhone and Android and in the packaged Mac client before release.

## Open work

This section tracks checks still to run. It will be removed once they are done.

- [ ] Run the example above on devices: internet uplink and cellular off, the Mac window closed, the phone queueing while the Mac is out of reach and then reconnecting. Record the time to answer.
- [ ] Use AI in the packaged Mac app, and open the iPhone screen on a device, including sending part of a note.
