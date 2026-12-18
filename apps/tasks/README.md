# Offline Tasks

Lists of tasks with due dates, subtasks, details and completion. Each task is its own replicated document in the personal space, so the Mac and iPhone can edit offline and merge after reconnecting. Tasks is the producer for Calendar: it publishes the task ID, title, due date, time zone and completion through the `tasks.due` contract. Each device schedules its own reminders.

**First demo.** A task created on the Mac is completed on the iPhone and stays complete after both apps restart. This passes against the real SDK engine in Node (see [Test results](#test-results)). It has **not** been run on a physical Mac, iPhone, simulator or browser.

## Layout

| Path | Contents |
| --- | --- |
| `shared/calendar.ts` | **Tasks → Calendar interface.** Due date encoding, zone conversion, the `tasks.due` event, read-only readers for Calendar and a consumer reducer. Imports only `@suite/workspace` and `@suite/contracts`, so Calendar can import it directly |
| `shared/schema.ts` | Document layout, task and list parsing, list and subtask view rules, ordering, due labels |
| `shared/tasks.ts` | Portable operations: lists (create, rename, delete, restore), tasks (create, title/notes edits with rebase, complete, due date, move, move to list, indent, outdent, delete, restore, clear completed) |
| `shared/reminders.ts` | Device-local reminder planning and a timer that reschedules when due dates change |
| `shared/useTasks.ts` | React hooks for both screens (React only): task and list state, event subscription, throttled flush, `tasks.due` publishing, reminders, merged text fields |
| `web/index.tsx`, `web/tasks.css` | macOS and web screen. All CSS is scoped under `.tasks` |
| `ios/index.tsx` | React Native iPhone screen |
| `tests/tasks.test.ts` | In-memory fixture tests |
| `tests/calendar.test.ts` | Calendar interface tests: pure functions and the in-memory fixture |
| `tests/sync.test.ts` | Real SDK replica tests in Node |

## Run

```sh
npm run dev            # then open http://localhost:5173/?profile=tasks-mac
npx tsx --test apps/tasks/tests/*.test.ts
npm run typecheck
```

For a two-peer browser check, use profiles `?profile=tasks-mac` and `?profile=tasks-phone`. Link them through **Devices** first. The Mac app picks up the screen on the next `npm run mac:ui`. The iPhone picks it up on the next `npm run ios:registry`. The integration session runs both.

**Demo steps.** On the Mac, type a task in **Add a task** and press Enter. On the iPhone, open Tasks and tap the circle next to the task. The task moves to **Completed** on both devices. Quit and relaunch both apps. It is still complete.

## Document schema (version 1)

Every task and list has its own document. IDs are time plus random base36, because Hermes has no `crypto.randomUUID`. Records are found with `listDocsByPrefix`. No index document exists, so concurrent creates never conflict.

**`tasks.task.<taskId>`** (`documentId('tasks', 'task', id)`)

| Collection | Type | Contents | Concurrent behavior |
| --- | --- | --- | --- |
| `meta` | map | `v` (int 1), `list` (text), `parent` (text, `''` for top level), `order` (text, `orderBetween` key), `due` (text, see below), `deleted` (bool), `created`, `edited` (int ms) | Last writer wins per key. A move and a reschedule merge |
| `title` | text | Title | Character-level merge |
| `notes` | text | Details | Character-level merge |
| `status` | map | `done` (bool), `completed` (int ms) | **Completion is separate from position and due date** |

**`tasks.list.<listId>`**: map `meta` with `v`, `title` (text, last writer wins), `deleted` (bool), `created`.

- **Due date.** `meta.due` is one JSON text value, `{"date":"2026-12-20","time":"09:00","zone":"Europe/London"}`, with `time: null` for an all-day date. Date, time and zone are written together, so two devices rescheduling offline never end up with one device's date and the other's zone (tested). A new due date takes the device's zone. Editing an existing one keeps its zone. The detail view offers **Use this device's zone** when they differ.
- **Built-in list.** "My Tasks" (`default`) needs no document. Renaming it creates `tasks.list.default`. The title is a map value rather than text, so two devices that rename it offline settle on one title rather than concatenating both (tested).
- **Subtasks** are one level deep. A subtask of a subtask attaches to the top-level parent. A subtask appears under its parent only while the parent is open, top-level, not deleted and in the same list. Otherwise it shows at the top level, so a subtask added offline under a parent that another device deleted is never hidden (tested). Completing a parent also completes its open subtasks, each in its own document. Reopening does not cascade.
- **Order.** New tasks go to the top, new subtasks to the end. A move writes only the moved task's key, and its siblings' keys only to repair a missing key or an offline tie. Ties sort by ID on every device.
- **Deletion** is the `deleted` field, never `removeDoc`, so a concurrent edit cannot silently revive a task and the user can **Undo**. Deleting a list marks the list and its tasks. A task another device adds to that list meanwhile appears in My Tasks. A list named by a task whose document has not arrived yet shows as "Untitled list".
- **Reads** check `hasDoc` first, because reading a missing name creates an empty local copy.
- **Flushing.** Discrete actions flush before returning. Title and details typing is applied per keystroke and flushed on a 500 ms throttle. Pending edits also flush when the details close, on unmount, on web `visibilitychange`/`pagehide`, and when the iPhone app leaves `active`. `workspace.onEvent` is unsubscribed on unmount.
- **No personal space.** The web screen explains the situation and offers **Create workspace** with a warning that two spaces cannot be merged later. The iPhone screen asks the user to link from Devices and never creates a space.

## Tasks → Calendar

Tasks owns the source records. Calendar should never write `tasks.*` documents.

The `tasks.due` event from `@suite/contracts` (unchanged) is filled as follows.

| Field | Value |
| --- | --- |
| `id` | Task ID (document `tasks.task.<id>`; `taskDoc(id)` builds it) |
| `title` | Current title |
| `due` | `'YYYY-MM-DD'` for an all-day date, `'YYYY-MM-DDTHH:MM'` for a wall-clock time in `zone` (like iCalendar TZID), or `null` when the task has no due date or was deleted |
| `zone` | IANA zone name of the due date |
| `complete` | Completion |

How Calendar should consume it, all from `apps/tasks/shared/calendar.ts`:

1. When the screen opens, rebuild from documents with `listTaskDue(data, space)`. It returns every non-deleted task with a due date, completed ones included, sorted by date.
2. Keep entries in a map keyed by task ID and update them with `applyDueEvent(entries, event)`. A moved date replaces the one entry, `due: null` drops it, and a replayed event changes nothing.
3. Listen to `workspace.onIntegration` for `tasks.due`. Tasks publishes one whenever a task's title, due date, zone, completion or deletion changes while the Tasks screen is open, from this device or another. The first load only records state. Events are transient, so step 1 remains the source of truth.
4. For changes while Tasks is closed, watch `data_changed` for doc IDs starting with `TASK_PREFIX` and call `readTaskDue(data, space, taskIdOf(docId))`. This returns `null` only when the device does not hold the task.
5. `dueInstant(due)`, `dueEnd(due)` and `zonedTimeToUtc(date, time, zone)` convert to UTC milliseconds, including daylight-saving gaps and repeats. `fromDueString(event.due, event.zone)` turns an event back into a `Due`.

**Independent test** ("move the due date and expect one updated calendar entry"): `tests/sync.test.ts` runs a Calendar-style consumer on the Mac replica. It is built with `listTaskDue` and kept current from `data_changed` with `readTaskDue` and `applyDueEvent`. The iPhone replica moves the due date offline and reconnects. The Mac then holds exactly one entry with the new date, equal to a fresh rebuild.

## Reminders

Reminders are local to each device and never written to the workspace, so one reminder never fires twice because two devices both recorded it. A timed task reminds at its due instant. An all-day task reminds at 09:00 local device time on that date. `ReminderClock` keeps one timer per task and reschedules when a due date moved on either device arrives. It cancels on completion, deletion or a cleared date (tested on both replicas). It only schedules future reminders within 20 days and re-plans hourly. A reminder whose time passed while the app was closed is shown as overdue, not fired late.

- **Web/macOS:** an in-app "Due now" banner, plus a system notification after **Enable reminders** if the host supports the Notification API. WKWebView in the Mac app may not, and the banner still works.
- **iPhone:** `ReminderClock` also hands its plan to iOS through `@suite/notifications` (Notifee), so reminders arrive while Tasks or the whole app is closed. The notification ID is `tasks.<taskId>@<at>`, so a moved, completed or deleted task cancels the old one the next time Tasks plans. While Tasks is open, the OS notification is quiet in the foreground (Notification Center only) and the in-app banner shows. When Tasks closes, the same plan is rescheduled with foreground banners. An in-app timer that fires late after the app was suspended, or while the app is in the background, is dropped when iOS already showed that reminder. Permission is asked the first time there is a reminder to schedule. Limits: a move made on another device while this phone's app is closed reaches iOS only when Tasks next opens on the phone, and only the 24 soonest reminders within 20 days are handed to iOS.

## Dependencies

The screens use packages the clients install: `react`, `react-native`, `lucide-react` (web), `lucide-react-native` with `react-native-svg` (iPhone), plus `@suite/workspace`, `@suite/ui`, `@suite/contracts` and `@suite/notifications`. The integration session added `@notifee/react-native` 9.1.8 (background reminders) and `@react-native-community/datetimepicker` 9.3.1 (`ios/WallPicker.tsx`) to `clients/ios`. iPhone reminders use the notification permission, asked once. The optional web reminder uses the browser's Notification permission.

## Test results

Run on 2026-12-18 with suite commit `811f130` (plus uncommitted work from parallel sessions), SDK checkout `11afca84` and Node 24.18.1. `npx tsx --test apps/tasks/tests/*.test.ts`: **27/27 pass**.

**In-memory fixture** (`createTestWorkspace`, no networking, merging or persistence): 11/11 pass in `tests/tasks.test.ts`.
- Each task has its own versioned document. Completion leaves position and due date untouched.
- Reading an unknown task creates no document.
- New tasks go to the top. Moves change only position and skip completed siblings. 60 moves keep keys short.
- An offline order tie is separated by the next insert.
- Subtasks can be added, indented and outdented. A nested add attaches to the top-level parent. Completing a parent cascades. A reopened subtask of a completed parent shows at the top level.
- Delete and undo, including subtasks. Clear completed. Nothing uses `removeDoc`.
- Lists can be created, the built-in list renamed and tasks moved with their subtasks. Deleting a list removes its tasks, a late task falls back to My Tasks and an unseen list shows as "Untitled list".
- Title and notes edits use character offsets with emoji, and rebase over a concurrent change.
- Malformed fields are parsed defensively.
- Due labels and overdue state.
- Reminder planning, including all-day tasks in the device zone, rescheduling on a due move, firing and cancelling on completion with a fake clock.

**Calendar interface** (pure functions and the fixture): 7/7 pass in `tests/calendar.test.ts`.
- Due dates round-trip, with date, time and zone validation.
- Zone conversion covers London, New York, Kolkata and Auckland, plus the New York spring gap and the repeated hour in New York and London.
- The exact `tasks.due` event shape. A deleted task sends `due: null`.
- The consumer keeps one entry per task, ignores replays and drops a cleared date.
- The producer publishes only real changes.
- `listTaskDue` and `readTaskDue` rebuild the view without creating documents.
- Publish and `onIntegration` work through a real `Workspace`.

**Real SDK in Node** (`createReplicas` from `@suite/workspace/replicas`: the engine's WebAssembly build behind real `Workspace`s, linked into one personal space over in-memory links): 9/9 pass in `tests/sync.test.ts`.
- **First demo:** the Mac creates "Book flights" and "Pack", and the phone completes "Book flights". After a durable restart of both replicas, both keep the same space and show `Pack, [x] Book flights`. A later change still crosses after the restart.
- The phone completes a task offline and retitles it. Meanwhile the Mac retitles it, adds details, reschedules and moves it. After reconnecting, every change survives: `Please call the plumber today`, done, details and due date.
- **Calendar test:** a due date moved on the offline phone gives the Mac's consumer exactly one updated entry.
- Two offline reschedules settle on one entry everywhere, never mixing one device's date with the other's zone.
- Tasks added offline on both devices are all kept, in the same order on both.
- A subtask added offline under a parent deleted on the other device shows at the top level on both.
- Lists and the renamed built-in list sync. Concurrent renames settle on one title.
- The phone reschedules its own reminder when the Mac's due date move arrives and cancels it on completion. Nothing about reminders is written to the workspace.
- Reading an unknown task creates no empty copy.

**Typecheck:** `npm run typecheck` passes for the whole project, including `apps/tasks`, with no errors.

**Integration session D (2026-12-18).** `npx tsx --test apps/tasks/tests/*.test.ts`: 27/27 pass. `tests/notifications.test.ts` (in-memory, fake background notifier, 4/4) covers Tasks' hand-off. The OS schedule follows a due move with a new ID, and completion clears it. It is quiet in the foreground while Tasks is open and loud after `stop()`. A late in-app reminder is dropped when iOS delivered it and shown when it did not, and a background on-time fire is dropped. Stopping before the first plan leaves the OS schedule alone. **iPhone 17 simulator (iOS 26.5), `npm run ios:check`:** Hermes for RN 0.82.1 has `Intl.DateTimeFormat` with `timeZone` and `formatToParts`. `zonedTimeToUtc` gave the same instants as Node for London, New York (including the spring gap and the repeated hour), Kolkata and Auckland, and `isZone` rejects an unknown zone. Notifee scheduled, listed and cancelled real trigger notifications through `@suite/notifications` (under provisional permission in the separate test app). The compact date picker rendered. The full client bundle launched with Tasks in the launcher.

**Not run:** the Tasks screens were not opened in the simulator (no UI automation), so the iPhone due editor with its new pickers has not been seen. No physical device runs, and no OS notification was observed firing.

## Remaining integration work

- [x] Integration session: `npm run ios:registry` and an iOS simulator build include Tasks (session D).
- [ ] Integration session: `npm run mac:ui` once the running Mac app is quit.
- [ ] Run the first demo on the MacBook and physical iPhone, including an offline separation and a restart of both apps. Record the result. Repeat with two linked browser profiles.
- [ ] Render-check both screens. The iPhone screen has not run, so check the keyboard, scroll, the typed date and time fields and the compact pickers beside them closely.
- [ ] On a physical iPhone: set a due time two minutes ahead, background the app and see one notification. Repeat with Tasks open (in-app banner only) and with Tasks closed but the app open (a banner from iOS).
- [ ] Calendar session: consume `tasks.due` as described in [Tasks → Calendar](#tasks--calendar) and run the "move the due date" test end to end with both apps.
- [ ] Release checks: background and resume the iPhone, and test a fresh device joining after many tasks.
- [ ] Document budget: one document per task and list counts against the SDK's limit of 1024 names a peer may create in one space. This budget is shared by every app, and deleted tasks keep their documents. Heavy use needs archiving or per-list partitioning before it approaches the limit.
- [ ] Optional: drag-to-reorder (step moves exist today), recurring tasks, starred tasks, and a "delete forever" for old deleted tasks.

## Integration needs and contract requests

- **Calendar layout mismatch (action for the Calendar session).** Calendar's in-progress `apps/calendar/shared/sources.ts` reads a layout it proposed before Tasks existed: map `task` with `{ v, title, due, zone, complete }`. Its `parseTaskDoc` returns null without `json.task`, so as written it sees **no** real Tasks documents. Tasks keeps its own layout. Title is collaborative text, completion and deletion are separate keys, and date, time and zone are one value. A duplicate `task` map would go stale when titles merge and cannot express deletion. The fix is in Calendar: replace `parseTaskDoc` and `loadTasks` with `dueFields(doc, json)` and `toDueEvent`, or with `readTaskDue` and `listTaskDue`, from `apps/tasks/shared/calendar.ts`. Each event then maps directly onto Calendar's `TaskEntry`. Treat `due: null` as "drop the entry", because deleted tasks report it. The event's `due` strings already match Calendar's `parseDue` (date only, or wall time in `zone`), so `onIntegration` works today. Calendar's test helper `seedTask` should switch to `createTask` and `setDue` from `apps/tasks/shared/tasks.ts`, or write the pinned layout above.
- **No blocking shared changes.** Tasks uses `createTestWorkspace`, `createReplicas`, `textEdit`, `orderBetween`, `hasDoc`, `listDocsByPrefix`, `documentId`, `publish` and `onIntegration` as documented. The `tasks.due` contract is used unchanged.
- ~~**Requested (contracts, optional):** add a comment on `tasks.due` pinning the `due` format.~~ **Done** (integration session C): `packages/contracts/index.ts` documents `due` as `'YYYY-MM-DD'` all-day, `'YYYY-MM-DDTHH:MM'` wall time in `zone`, `null` for no date or deleted. No type change.
- ~~**Requested (iPhone, for background reminders).**~~ **Done** (integration session D): `@notifee/react-native` behind `@suite/notifications`, driven by `ReminderClock` (see [Reminders](#reminders)).
- ~~**Optional (iPhone): a native date and time picker.**~~ **Done** (integration session D): `@react-native-community/datetimepicker` in `ios/WallPicker.tsx`, a compact date picker, and a time picker or **Add time** once a task has a due date. It edits the wall date and time in the task's own zone (pinned to UTC internally, so no device-zone conversion). Typing and the quick chips still work.
- ~~**Hermes.**~~ **Verified** in the iPhone 17 simulator (integration session D): `Intl.DateTimeFormat` with `timeZone` and `formatToParts` works and matches Node. A physical device runs the same Hermes build.
