# Offline Tasks

Lists of tasks with due dates, subtasks, details and completion. Each task is its own replicated document in the personal space, so the Mac and iPhone can edit offline and merge when they reconnect. Tasks also feeds [Offline Calendar](../calendar/README.md): it publishes each task's ID, title, due date, time zone and completion through the `tasks.due` contract. Each device schedules its own reminders.

For example, a task created on the Mac can be completed on the iPhone, and it stays complete after both apps restart.

## Features

- Several lists, including a built-in "My Tasks" that can be renamed.
- Tasks with a title and details that merge character by character, a due date with an optional time and its own time zone, and completion.
- One level of subtasks. Completing a parent also completes its open subtasks.
- Move tasks within and between lists, indent and outdent, delete with **Undo**, and clear completed tasks.
- Reminders on each device: an in-app banner, a system notification on the web where allowed, and iOS notifications on the iPhone even while the app is closed.

## Try it

```sh
npm run dev            # then open http://localhost:5173/?profile=tasks-mac
```

To watch two devices sync in one browser, open `?profile=tasks-mac` and `?profile=tasks-phone` and link them through **Devices**.

On the Mac, type a task in **Add a task** and press Enter. On the iPhone, open Tasks and tap the circle next to the task. The task moves to **Completed** on both devices, and stays there after both apps are relaunched.

## Code layout

| Path | Contents |
| --- | --- |
| `shared/calendar.ts` | **Tasks → Calendar interface.** Due date encoding, zone conversion, the `tasks.due` event, read-only readers for Calendar and a consumer reducer. Imports only `@suite/workspace` and `@suite/contracts`, so Calendar can import it directly |
| `shared/schema.ts` | Document layout, task and list parsing, list and subtask view rules, ordering, due labels |
| `shared/tasks.ts` | Portable operations: lists (create, rename, delete, restore), tasks (create, title/notes edits with rebase, complete, due date, move, move to list, indent, outdent, delete, restore, clear completed) |
| `shared/reminders.ts` | Device-local reminder planning and a timer that reschedules when due dates change |
| `shared/useTasks.ts` | React hooks for both screens (React only): task and list state, event subscription, throttled flush, `tasks.due` publishing, reminders, merged text fields |
| `web/index.tsx`, `web/tasks.css` | macOS and web screen. All CSS is scoped under `.tasks` |
| `ios/index.tsx` | React Native iPhone screen. `ios/WallPicker.tsx` is the native date and time picker |
| `tests/tasks.test.ts` | In-memory fixture tests |
| `tests/calendar.test.ts` | Calendar interface tests: pure functions and the in-memory fixture |
| `tests/sync.test.ts` | Real SDK replica tests in Node |

## Data model (schema version 1)

Every task and list has its own document. IDs are time plus random base36, because Hermes has no `crypto.randomUUID`. Records are found with `listDocsByPrefix`. No index document exists, so concurrent creates never conflict.

**`tasks.task.<taskId>`** (`documentId('tasks', 'task', id)`)

| Collection | Type | Contents | Concurrent behavior |
| --- | --- | --- | --- |
| `meta` | map | `v` (int 1), `list` (text), `parent` (text, `''` for top level), `order` (text, `orderBetween` key), `due` (text, see below), `deleted` (bool), `created`, `edited` (int ms) | Last writer wins per key. A move and a reschedule merge |
| `title` | text | Title | Character-level merge |
| `notes` | text | Details | Character-level merge |
| `status` | map | `done` (bool), `completed` (int ms) | **Completion is separate from position and due date** |

**`tasks.list.<listId>`**: map `meta` with `v`, `title` (text, last writer wins), `deleted` (bool), `created`.

- **Due date.** `meta.due` is one JSON text value, `{"date":"2026-12-20","time":"09:00","zone":"Europe/London"}`, with `time: null` for an all-day date. Date, time and zone are written together, so two devices rescheduling offline never end up with one device's date and the other's zone. A new due date takes the device's zone. Editing an existing one keeps its zone. The detail view offers **Use this device's zone** when they differ.
- **Built-in list.** "My Tasks" (`default`) needs no document. Renaming it creates `tasks.list.default`. The title is a map value rather than text, so two devices that rename it offline settle on one title rather than concatenating both.
- **Subtasks** are one level deep. A subtask of a subtask attaches to the top-level parent. A subtask appears under its parent only while the parent is open, top-level, not deleted and in the same list. Otherwise it shows at the top level, so a subtask added offline under a parent that another device deleted is never hidden. Completing a parent also completes its open subtasks, each in its own document. Reopening does not cascade.
- **Order.** New tasks go to the top, new subtasks to the end. A move writes only the moved task's key, and its siblings' keys only to repair a missing key or an offline tie. Ties sort by ID on every device.
- **Deletion** is the `deleted` field, never `removeDoc`, so a concurrent edit cannot silently revive a task and the user can **Undo**. Deleting a list marks the list and its tasks. A task another device adds to that list meanwhile appears in My Tasks. A list named by a task whose list document has not arrived yet shows as "Untitled list".
- **Reads** check `hasDoc` first, because reading a missing name creates an empty local copy.
- **Flushing.** Discrete actions flush before returning. Title and details typing is applied per keystroke and flushed on a 500 ms throttle. Pending edits also flush when the details close, on unmount, on web `visibilitychange`/`pagehide`, and when the iPhone app leaves `active`.
- **No personal space.** The web screen offers **Create workspace**, with a warning that two spaces cannot be merged later. The iPhone screen asks the user to link from Devices and never creates a space.

## Tasks → Calendar

Tasks owns the source records, and Calendar never writes `tasks.*` documents. The `tasks.due` event from `@suite/contracts` is filled as follows.

| Field | Value |
| --- | --- |
| `id` | Task ID (document `tasks.task.<id>`; `taskDoc(id)` builds it) |
| `title` | Current title |
| `due` | `'YYYY-MM-DD'` for an all-day date, `'YYYY-MM-DDTHH:MM'` for a wall-clock time in `zone` (like iCalendar TZID), or `null` when the task has no due date or was deleted |
| `zone` | IANA zone name of the due date |
| `complete` | Completion |

A consumer uses `apps/tasks/shared/calendar.ts`:

1. When the screen opens, rebuild from documents with `listTaskDue(data, space)`. It returns every non-deleted task with a due date, completed ones included, sorted by date.
2. Keep entries in a map keyed by task ID and update them with `applyDueEvent(entries, event)`. A moved date replaces the one entry, `due: null` drops it, and a replayed event changes nothing.
3. Listen to `workspace.onIntegration` for `tasks.due`. Tasks publishes one whenever a task's title, due date, zone, completion or deletion changes while the Tasks screen is open, from this device or another. Events are transient, so step 1 remains the source of truth.
4. For changes while Tasks is closed, watch `data_changed` for doc IDs starting with `TASK_PREFIX` and call `readTaskDue(data, space, taskIdOf(docId))`. This returns `null` only when the device does not hold the task.
5. `dueInstant(due)`, `dueEnd(due)` and `zonedTimeToUtc(date, time, zone)` convert to UTC milliseconds, including daylight-saving gaps and repeats. `fromDueString(event.due, event.zone)` turns an event back into a `Due`.

Calendar consumes it this way (see [its README](../calendar/README.md#tasks--calendar-consumer)).

## Reminders

Reminders are local to each device and never written to the workspace, so a reminder never fires twice because two devices both recorded it. A timed task reminds at its due instant. An all-day task reminds at 09:00 local device time on that date. `ReminderClock` keeps one timer per task and reschedules when a due date moved on either device arrives. It cancels on completion, deletion or a cleared date. It only schedules reminders within the next 20 days and re-plans hourly. A reminder whose time passed while the app was closed is shown as overdue, not fired late.

- **Web and macOS:** an in-app "Due now" banner, plus a system notification after **Enable reminders** if the host supports the Notification API. WKWebView in the Mac app may not, and the banner still works.
- **iPhone:** `ReminderClock` also hands its plan to iOS through `@suite/notifications` (Notifee), so reminders arrive while Tasks or the whole app is closed. The notification ID is `tasks.<taskId>@<at>`, so a moved, completed or deleted task cancels the old one the next time Tasks plans. While Tasks is open, the OS notification is quiet in the foreground and the in-app banner shows. When Tasks closes, the same plan is rescheduled with foreground banners. An in-app timer that fires late, after the app was suspended or while it is in the background, is dropped when iOS already showed that reminder. Permission is asked the first time there is a reminder to schedule.

## Dependencies and permissions

The screens use `react`, `react-native`, `lucide-react` (web), `lucide-react-native` with `react-native-svg` (iPhone), plus `@suite/workspace`, `@suite/ui`, `@suite/contracts` and `@suite/notifications`. The iPhone client provides `@notifee/react-native` 9.1.8 for background reminders and `@react-native-community/datetimepicker` 9.3.1 for the compact date and time pickers. iPhone reminders use the notification permission, asked once. The optional web reminder uses the browser's Notification permission.

## Known limitations

- A due date moved on another device while this phone's app is closed reaches iOS only when Tasks next opens on the phone. Only the 24 soonest reminders within 20 days are handed to iOS.
- Every task and list uses one document, and deleted tasks keep theirs. A peer accepts at most 1024 document names per space, shared by every app, so heavy use would need archiving or per-list partitioning.
- No drag-to-reorder (step moves exist), recurring tasks, starred tasks or "delete forever" for old deleted tasks.

## Tests

```sh
npx tsx --test apps/tasks/tests/*.test.ts
npm run typecheck
```

**In-memory fixture** (`tests/tasks.test.ts`): one versioned document per task, with completion leaving position and due date untouched. Reading an unknown task creates no document. Covers ordering and 60 moves with short keys, offline order ties, subtasks (add, indent, outdent, nested add, cascade on completion), delete and undo, clear completed, lists and moving tasks between them, deleting a list, emoji-safe text edits with rebase, defensive parsing, due labels, and reminder planning with a fake clock.

**Calendar interface** (`tests/calendar.test.ts`): due dates round-trip with validation. Zone conversion is checked for London, New York, Kolkata and Auckland, plus the New York spring gap and the repeated hour in New York and London. Also covers the exact `tasks.due` shape, the consumer keeping one entry per task, publishing only real changes, and rebuilding without creating documents.

**Real SDK in Node** (`tests/sync.test.ts`, the engine's WebAssembly build behind real workspaces linked over in-memory links):

- The Mac creates "Book flights" and "Pack", and the phone completes "Book flights". After a durable restart of both replicas, both show `Pack, [x] Book flights`, and a later change still crosses.
- The phone completes and retitles a task offline while the Mac retitles it, adds details, reschedules and moves it. Every change survives.
- A due date moved on the offline phone gives a Calendar-style consumer on the Mac exactly one updated entry, equal to a fresh rebuild.
- Two offline reschedules settle on one entry everywhere, never mixing one device's date with the other's zone.
- Tasks added offline on both devices are all kept, in the same order on both.
- A subtask added offline under a parent deleted on the other device shows at the top level on both.
- Lists and the renamed built-in list sync, and concurrent renames settle on one title.
- The phone reschedules its own reminder when the Mac's due date move arrives and cancels it on completion. Nothing about reminders is written to the workspace.

**Notifications** (`tests/notifications.test.ts` at the root, fake background notifier): the OS schedule follows a due move with a new ID, completion clears it, notifications are quiet while Tasks is open, and a late in-app reminder is dropped when iOS already delivered it.

**iPhone 17 simulator** (`npm run ios:check`): Hermes `Intl.DateTimeFormat` with `timeZone` and `formatToParts` matches Node for every zone above, Notifee schedules, lists and cancels real trigger notifications, the compact date picker renders, and the full client launches with Tasks in the launcher.

**MacBook and Android phone** (Mac app and the Android release build on a Samsung Galaxy M17, Android 17, linked over shared Wi-Fi with DNS-SD/TCP, SDK `11afca84`, 2026-12-18). The router kept its internet uplink. Separations turned the phone's Wi-Fi off:

- **Sync:** tasks added on each device appeared on the other.
- **Android picker:** **Pick due date** opened Android's date dialog. Choosing 20 Dec set *Sun 20 Dec* on the phone, and it reached the Mac's task list and the Mac Calendar's Sunday at once.

### UI verification

With `npm run dev` running, use `node tests/ui.mjs` from the repository root. The Chromium check passed with a fresh browser SDK profile at 320, 375, 768, 1024 and 1280 px. It checks the opening screen for horizontal overflow. The visual review covered the task list, quick entry and details pane.

The app suite passed 27 tests on the final run. Typecheck passed. The UI uses the existing Lucide packages. Verify the updated native screens on iPhone and Android and in the packaged Mac client before release.

## Open work

This section tracks checks still to run. It will be removed once they are done.

- [ ] Run the example above on the MacBook and a physical iPhone, including an offline separation and a restart of both apps. Repeat with two linked browser profiles.
- [ ] Open both screens on devices. Check the keyboard, scrolling, the typed date and time fields and the compact pickers on the iPhone.
- [ ] On a physical iPhone, set a due time two minutes ahead, background the app and see one notification. Repeat with Tasks open (in-app banner only) and with Tasks closed but the app open (a banner from iOS).
- [ ] Move a due date on one device and check that Calendar shows one updated entry on the other.
- [ ] Release checks: background and resume the iPhone, and have a fresh device join after many tasks.
