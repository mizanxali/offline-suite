# Offline Calendar

Day and month views, event details, guests with RSVPs, invitations to other people over encrypted peer messages, and local reminders. Each event is one document in the personal space. A timed event keeps its own IANA time zone, and an all-day event is a range of dates with no zone. Every device places events by its own clock and plans its own reminders. Tasks with due dates come from Offline Tasks, and guests come from Offline Contacts. Calendar reads both and never writes their documents.

**First demo.** Open Calendar on the Mac and choose **Sample events** (or create one). On the iPhone, open the same event and tap **+1 hour**, or edit its time. The Mac shows the new time, and its "Reminder on this device at …" line moves too, because the Mac replans its own reminder from the event it received. This passes against the real SDK engine in Node (see [Test results](#test-results)). It has **not** been run in a browser, the Mac app or an iPhone.

## Layout

| Path | Contents |
| --- | --- |
| `shared/time.ts` | Dates, wall-clock times and IANA zones over `Intl`: wall time ↔ instant (DST gap and overlap rules), offsets, month grid, labels |
| `shared/schema.ts` | Document and message schema (version 1), parsing and validation, IDs, RSVP labels |
| `shared/store.ts` | Event, guest, response and received-invitation reads and writes, moves, samples |
| `shared/invites.ts` | The peer-message protocol: send invitations, track delivery, reply, handle incoming messages |
| `shared/reminders.ts` | Reminder planning (pure) and `ReminderScheduler` (one timer per event, injectable clock) |
| `shared/sources.ts` | Read-only, rebuildable Tasks and Contacts views and labelled example records |
| `shared/views.ts` | Day layout (lanes, clipping), month cells, time labels, the edit form ↔ `When` |
| `shared/useCalendar.ts` | The React hook both screens use (React only, no DOM or React Native) |
| `web/index.tsx`, `web/calendar.css` | macOS and web screen. Every CSS rule is scoped under `.calendar` |
| `ios/index.tsx` | React Native iPhone screen |
| `tests/time.test.ts`, `tests/model.test.ts` | Pure and in-memory fixture tests |
| `tests/sync.test.ts` | Real SDK replica tests in Node |
| `tests/helpers.ts` | Fake reminder clock. Creates real Contacts cards with Contacts' own code (tests only) |

## Run

```sh
npm run dev                                    # then http://localhost:5173/?profile=cal-mac and ?profile=cal-phone
npx tsx --test apps/calendar/tests/*.test.ts
npm run typecheck
```

Link the two profiles from **Devices** before opening Calendar in both. For the RSVP check, open a third profile (`?profile=cal-guest`) that is **not** linked, and create its own workspace. Add it to a contact card in Contacts with its device address, then invite that contact. The Mac app picks up the screen on the next `npm run mac:ui`, and the iPhone on the next `npm run ios:registry`. The integration session runs both. I did not start a dev server or run either of these.

**Using it (web).** **Day** and **Month** switch views. The arrows and **Today** move the date. **View in** shows the calendar in another zone, which is useful for checking zones on one machine. Drag an event in the day view to move it in 15-minute steps, or focus it and press ↑/↓. Select an event to edit its title, time (date, start, end, zone, or all-day first and last day), location, reminder and notes. **−15 min / +15 min / +1 hour / +1 day** move it at once. **Add guest** opens Contacts' picker. **Send invitations** sends the event to guests, and a later change to time, title, location or cancellation sends an update to guests who were already invited. Received invitations appear under **Invitations** with **Going / Maybe / Not going**. **Allow system notifications** enables browser notifications. Reminders always show as an in-app banner.

**Using it (iPhone).** The same views and actions, with large buttons. Times are typed as `YYYY-MM-DD` and `HH:MM`, zones are chosen from chips, and the four move buttons are the quickest way to reschedule. Pending title, location and notes edits are saved when the app leaves `active`.

## Document schema (version 1)

```text
calendar.event.<eventId>        one per event the user organizes
  map  event      v: int 1, created: int ms, organizer: text address, title: text,
                  when: text JSON (below), location: text,
                  reminder: int minutes before (-1 none), cancelled: bool
  text notes      collaborative, merged per character
  map  attendees  <peer address> → text JSON { name, contactId, token, example? }
  map  responses  <peer address> → text JSON { status, at, rev }
  map  delivery   <peer address> → text JSON { rev, state, at }

calendar.invite.<eventId>       one per invitation this person received
  map  invite     v: int 1, eventId, organizer, replyTo, attendee, token, rev: int,
                  title, when (JSON), location, cancelled: bool, receivedAt: int
  map  reply      status, at: int ms, sentRev: int

when = { allDay: true,  start: "2026-12-24", end: "2026-12-26" }          dates, end exclusive
     | { allDay: false, start: "2026-12-18T09:00", end: "2026-12-18T10:00", zone: "America/New_York" }
```

- **`when` is one key.** Start, end, zone and the all-day flag change together, so two devices that move an event while apart end up with one of the two times, never one device's start with the other's end (tested). Title, location, reminder and cancellation are separate keys, so a move on one device and a rename on another both survive (tested). Notes are text and merge per character.
- **Time zones.** A timed event stores wall time plus zone, so 09:00 New York stays 09:00 New York across daylight-saving changes, and each viewer converts it for display. The event's own time is shown alongside when it differs, for example `20:00 – 21:00 on Fri 18 Dec New York time (GMT-5)`. In a spring-forward gap a time moves forward (02:30 → 03:30). In a fall-back overlap the earlier instant wins. An all-day event has no zone and covers the same dates everywhere (tested in Tokyo, Kolkata, Auckland, Sydney, London and New York).
- **Responses are per attendee.** Each guest has their own keys in `responses` and `delivery`, keyed by peer address. A newer reply (by `at`) replaces an older one, and a replay changes nothing.
- **Cancel, don't remove.** Cancelling sets `cancelled` and notifies invited guests. Cancelled events are listed separately and can be restored. Nothing uses `removeDoc`, so a concurrent edit cannot silently revive a removed event.
- **IDs** are time plus random base36 with no dots (Hermes has no `crypto.randomUUID`). Events are listed with `listDocsByPrefix`. There is no index document. Reads check `hasDoc`/`listDocs` first (tested: reading a missing event creates nothing).
- **Flushing.** Every write flushes before returning. `workspace.onEvent` and `onIntegration` are unsubscribed, and reminder timers disposed, on unmount.
- **No personal space.** The web screen offers **Create workspace** with a warning that two spaces cannot merge later. The iPhone screen asks the user to link from Devices.
- **Size.** An event document is small (≤ 50 guests, 200-character title and location, 4,000-character notes). Each event and received invitation is one document toward the shared 1024-document space budget.

## Invitations and RSVPs (peer messages)

Invitations go to other people's devices with `workspace.send` (encrypted, retried until delivered). The guest's devices hold `calendar.invite.<eventId>` in **their own** space. They never see the organizer's event document.

```text
{ app: 'calendar', v: 1, type: 'invite', eventId, rev, title, when, location, cancelled, attendee, token }
{ app: 'calendar', v: 1, type: 'rsvp',   eventId, attendee, token, status, at, rev }
```

- **Token.** Each guest gets a random 24-character token. Only the organizer's devices (through the shared event document) and that guest's devices (through the invitation) hold it. A reply must carry the guest's address and token, so any of the guest's linked devices can answer and no other guest can answer for them. An invitation update must carry the stored token, so the organizer can update from the Mac or the iPhone and nobody else can (tested: a forged reply is ignored).
- **Revisions** are the organizer's send time in ms. A stale or replayed invitation is ignored (tested), and a replayed reply changes nothing.
- **Reschedule.** An update replaces the invitation and sets `replyTo` to the device that sent it. A guest who already answered automatically re-sends that answer for the new revision, so the organizer sees that they saw the new time (tested: the phone moves the event while the guest is offline, the update is delivered on reconnect, and the re-sent reply reaches the phone and then the Mac).
- **Delivery** states (`sending`, `queued`, `delivered`, `failed`, `skipped`) are stored per guest from `message_deferred`, `message_delivered` and `message_failed` (tested: `delivered`). The message-ID map lives in memory, so after a restart a state stays at its last stored value.
- **Closed Calendar (workspace inbox).** `useCalendar` reads Calendar's packets through `workspace.onMessage('calendar', …, CALENDAR_INBOX)` (`shared/schema.ts`), so it sees only `{app: 'calendar'}` messages. The workspace saves Calendar's opt-in (`inboxPolicies.calendar` in `@suite/contracts`) when it opens, so even before Calendar is first opened on a device, an `invite` or `rsvp` that reaches the device while Calendar is closed is held there (up to 200 messages and 512 KiB, oldest dropped first) and handled when Calendar opens. The held copy is removed once it is stored. Revisions and tokens still make a replayed or duplicated message harmless.
- **Own devices.** Calendar refuses to add one of your own linked devices as a guest, and ignores invitations from them, because they already share the event.
- **Examples.** Guests added from the labelled example contacts are recorded but marked `skipped` and never sent anything.

## Reminders

Local to each device and never written to the workspace, except the event's `reminder` setting. A timed event reminds `reminder` minutes before its start instant. An all-day event reminds relative to 09:00 on its first day in the viewer's zone. `ReminderScheduler` keeps one timer per event, keyed by event ID and fire time. When an event moves on any device, the next plan has a new key, so the old timer is cancelled and a new one is armed (tested with a fake clock and with real replicas). Long waits are split into timers of at most 6 hours. A reminder whose time passed while Calendar was closed fires once, marked late, if the event has not started yet. Cancelled events and "No reminder" clear the timer.

- **Web/macOS:** an in-app banner, plus a browser notification after **Allow system notifications** where the Notification API exists. WKWebView in the Mac app may not provide it, and the banner still works.
- **iPhone:** `ReminderScheduler` also hands its plan to iOS through `@suite/notifications` (Notifee, added by integration session D), so reminders arrive while Calendar or the whole app is closed. The notification ID is `calendar.<key>`, where the key carries the fire time, so a moved or cancelled event replaces the old notification the next time Calendar plans. `useCalendar` plans only after the first load, so an empty initial plan never clears the phone's notifications. While Calendar is open, the OS notification is quiet in the foreground and the in-app banner shows. On closing, the plan is rescheduled with foreground banners. A late or background in-app reminder (including the "missed" one at launch) is dropped when iOS already showed it, and is still shown when iOS never had it, for example for an event that arrived from another device while the app was closed. Permission is asked the first time there is a reminder to schedule. Only the 24 soonest reminders go to iOS.

## Tasks → Calendar (consumer)

Calendar reads Tasks through Offline Tasks' published, read-only interface, `apps/tasks/shared/calendar.ts`. It imports only `@suite/workspace` and `@suite/contracts`, and Calendar never edits it.

- **Rebuild on open** with `listTaskDue`. **Refresh one task** on `data_changed` for `tasks.task.*` with `readTaskDue`. **Live** `tasks.due` events from `onIntegration` are applied, then confirmed from the document.
- The view is a map keyed by task ID (`applyTask` in `shared/sources.ts`). A moved due date replaces the one entry, `due: null` (date cleared or task deleted) drops it, and a replay changes nothing (tested).
- `due` is `YYYY-MM-DD` (a whole day, shown on that date in every zone) or `YYYY-MM-DDTHH:MM` (wall time in `zone`, shown on the viewer's date and clock). For example, 20:00 New York shows at 10:00 the next day in Tokyo (tested). ISO instants with an offset are also accepted.
- Tasks are shown read-only: dashed chips in the day view's all-day row, with the time for timed tasks, and in month cells. Completed tasks are struck through.
- **Earlier mistake, fixed:** Calendar first read a layout it had proposed before Tasks existed (`tasks.task.<id>` with a `task` map), which matched no real document. It now uses Tasks' interface, and the tests create **real Tasks documents** with Tasks' own `createTask`, `setDue`, `setDone` and `deleteTask`.

## Contacts → Calendar (consumer)

Calendar reads cards through Offline Contacts' read-only interface, `apps/contacts/shared/export.ts` (and `schema.ts` for `PREFIX` and `validId`). It embeds Contacts' **`ContactPicker`** (`apps/contacts/web/ContactPicker.tsx` and `apps/contacts/ios/ContactPicker.tsx`) to choose guests. Calendar never edits Contacts files.

- **Rebuild on open** with `listContactChoices` (trashed cards excluded). **Refresh one card** on `data_changed` for `contacts.card.*` with `readContactChoice`. A trashed or removed card leaves the view. A `contacts.selected` hand-off is shown until its card is read, and a card always replaces a hand-off entry.
- **Guests are stored by peer address with the contact ID**, never looked up by name. The guest list shows the card's current name by contact ID and falls back to the stored name. The picker emits `contacts.selected` (`publish={false}`, because Calendar handles the pick directly).
- **Same names.** Two "Sam Rivera" cards are two guests, because their addresses differ (tested). Calendar's own rows (used for the example list and for matching) have one row per card and address, keep a card's addresses together in the card's order, and label same-named rows with the address. Their detail line reuses Contacts' disambiguating detail (tested with real cards created by Contacts' `createContact`). A card without a peer address is shown but cannot be invited.
- The invitation screen names the organizer from the card that lists their address, or shows a short address.
- **Earlier mistake, fixed:** Calendar first read a proposed `contacts.contact.<id>` layout that Contacts never wrote. It now uses Contacts' interface.

**Example records.** Only while Tasks or Contacts has no records on this device, Calendar shows labelled example tasks (titles start with "Example:") and example contacts (two "Sam Rivera" with different addresses and one other). They are never written, and invitations to example contacts are never sent. A notice says so on both screens.

## Dependencies

The screens use what the clients install: `react`, `react-native`, `lucide-react` (web) and `lucide-react-native` (iPhone), plus `@suite/workspace`, `@suite/ui`, `@suite/contracts` and `@suite/notifications` (`shared/reminders.ts`). The iPhone form's compact date and time pickers come from `@react-native-community/datetimepicker` through `apps/tasks/ios/WallPicker.tsx`, added by integration session D. The typed fields remain. Calendar imports these files from other apps, read-only:

- `apps/tasks/shared/calendar.ts` (screens and `shared/`). Tests also use `apps/tasks/shared/tasks.ts`.
- `apps/contacts/shared/export.ts` and `apps/contacts/shared/schema.ts` (`shared/`). Tests also use `apps/contacts/shared/contacts.ts`.
- `apps/contacts/web/ContactPicker.tsx` (web) and `apps/contacts/ios/ContactPicker.tsx` (iPhone), which bring in Contacts' `usePicker`, `useContacts` and `contacts.css`.

iPhone reminders use the notification permission, asked once. The optional web reminder uses the browser's Notification permission.

## Test results

Run on 2026-12-18 on macOS (Apple Silicon), Node 24.18.1, suite commit `811f130` plus uncommitted work from parallel sessions (including finished Tasks and Contacts), SDK checkout `11afca84`. `npx tsx --test apps/calendar/tests/*.test.ts` gives **22/22 pass**. Before the edit-form test was added, 21/21 passed in 10 consecutive runs. An earlier flaky failure was a test that depended on the order of two randomly generated contact IDs. It was fixed, along with a detail line that repeated an address.

**Pure and in-memory fixture** (`createTestWorkspace`: one device, no networking, merging or persistence). 17 tests pass.

- `time.test.ts` (8):
  - Wall time ↔ instant in New York, London, Kolkata (+5:30) and Auckland (a different date).
  - 09:00 New York stays 09:00 across the US DST change, and moves from 14:00 to 13:00 for a London viewer.
  - The spring-forward gap (02:30 → 03:30) and the fall-back overlap (earlier instant). Sydney.
  - Date and wall arithmetic, the month grid, `When` validation (end exclusive, unknown zone, missing zone, end before start), moves.
  - Day layout across zones (a New York evening event is the next morning in Tokyo, and an all-day date does not move), lanes for overlaps, overnight clipping, cancelled events hidden.
  - The edit form round-trip, including overnight events.
- `model.test.ts` (9):
  - Events stored as separate keys, notes merged by text edit with stale-draft refusal, invalid moves refused, malformed documents skipped, no empty copies.
  - Guests keyed by address (two same-named guests), token kept on re-add, organizer refused, older replies lose, removal.
  - Message validation, including size limit, bad IDs, bad status and bad `when`.
  - Reminder times in the event zone, all-day at 09:00 local.
  - The scheduler cancels the old timer on a move and fires once at the new time. Long waits split. Late firing. Cancel clears.
  - Task due parsing.
  - **Tasks → Calendar with real Tasks documents:** move due date → one entry, timed and date-only, viewer zone, completion, replay, cleared date and deletion drop it, rebuild equals the incremental view, and `tasks.due` events.
  - **Contacts → Calendar with real Contacts cards:** distinguishable same-named cards, a card with two addresses, a card without one, a hand-off replaced by the card, trash removes it.
  - Example records show only when empty.

**Real SDK in Node** (`createReplicas`: the web binding's WebAssembly engine behind real `Workspace`s over in-memory links). `sync.test.ts`: 5/5 pass. After the workspace inbox was adopted (integration session A, same day, suite commit `25b52b7` plus uncommitted work), the test helper `attach` wires messages through `onMessage` as the screen does. There are 6 tests, and the whole suite gives **23/23 pass**.

- **First demo:**
  - The Mac creates a New York event with a 10-minute reminder. The phone, viewing in London, sees it at 20:00, then moves it to the next day at 11:30 New York time.
  - The Mac shows the new time, and its scheduler replaced the old timer (one pending) and fired exactly once, at the new time.
- **Offline edits:**
  - A move made on the offline phone and a rename and location change on the Mac all survive.
  - Concurrent offline moves (one to a London time, one to an all-day date) converge to one whole `when` on both devices.
- **Durable restart:**
  - Both replicas restart, one while offline. The same reminders are replanned, an edit made meanwhile merges, and an all-day range survives.
- **RSVP with a separate attendee profile:**
  - Three replicas: Mac and phone linked as one person, and a guest with its **own unlinked personal space**.
  - The Mac invites the guest and an example guest. The guest receives only `calendar.invite.<id>` in its own space, the Mac records `delivered`, and the example guest is `skipped`.
  - The guest accepts. The reply lands on the Mac and reaches the phone through the space.
  - The phone moves the event while the guest is offline. The update queues, arrives on reconnect and sets `replyTo` to the phone. The guest's existing answer is re-sent automatically and reaches the phone and the Mac.
  - The guest changes to "Not going". A stale invitation replay and a forged reply with a wrong token are both ignored.
- **Closed Calendars (workspace inbox):**
  - The guest opened Calendar once, then closed it. The Mac invites and sees `delivered`, then closes Calendar. The guest's device holds the invitation without storing it. The guest's Calendar opens alone, stores it and accepts.
  - The Mac's Calendar was closed, so its device held the reply. When the Mac's Calendar opens alone, the response is `accepted` and the inbox is empty. The two Calendars were never open at the same time.
- **Tasks from another device:**
  - The phone's real Tasks code creates a task and moves its due date offline. After reconnecting, the Mac's view has one entry on the new date, equal to a fresh rebuild. Calendar wrote no documents.

**Typecheck:** `npm run typecheck` exits 0 for the whole project, with no errors in any app at the time of the run. The earlier 3 errors in `apps/calendar/shared/useCalendar.ts` were from work in progress and are gone. The Calendar tests, which the root config does not include, also type-check under the root compiler options (with a temporary config, since removed).

**Not run:** the browser screens in a dev server, the macOS app, the iPhone simulator, a physical iPhone, WebRTC Direct and Bonjour. Both screens are type-checked only and have never been rendered. The React hook `useCalendar` is not exercised directly, because no React test renderer is installed. The tests call the same shared functions it wires together. The guest-with-two-linked-devices reply path (token-based) is designed but not tested.

## Integration needs

- **Integration session:** run `npm run mac:ui`, `npm run ios:registry` and an iOS build to include Calendar. Run the first demo on the MacBook and a physical iPhone (move on iPhone, check the Mac's time and reminder line), and the RSVP flow with a separate attendee profile. Render-check both screens, especially the iPhone day view's nested `ScrollView`, typed date and time fields, and the embedded `ContactPicker`.
- [x] **Workspace (important for invitations):** done (integration session A) with the workspace inbox. Invitations and replies that arrive while Calendar is closed are held on the device and handled when it opens (see [Invitations and RSVPs](#invitations-and-rsvps-peer-messages)). **Send update to guests** and the automatic re-sent answer remain the fallback for a device where Calendar has never been opened. Verified on real replicas only (`tests/sync.test.ts`, "closed Calendars", and the root `tests/inbox.test.ts`). Background handlers were evaluated and not built (DEVELOPMENT.md).
- ~~**iPhone background reminders.**~~ **Done** (integration session D): see [Reminders](#reminders). `tests/notifications.test.ts` (in-memory, fake notifier) covers a moved event replacing its notification and a missed reminder that iOS showed not repeating, while one iOS never had still shows. Notifee's scheduling was exercised in the iPhone 17 simulator with `npm run ios:check`. No notification was observed firing on a device yet.
- ~~**Hermes.**~~ **Verified** in the iPhone 17 simulator (iOS 26.5, Hermes for RN 0.82.1, integration session D, `npm run ios:check`): `Intl.DateTimeFormat` with `timeZone`, `hourCycle: 'h23'` and `formatToParts` works. `toInstant`, `wallIn` and `offsetMinutes` gave the same results as Node for London, New York (spring gap and repeated hour), Kolkata, Auckland and Tokyo. `isZone` rejects an unknown zone.
- **Date and time pickers (iPhone):** done, as above. Not yet seen inside the Calendar screen. Check that "Starts" and "Ends" with their pickers fit side by side.
- **Cross-app imports:** Calendar imports Tasks' and Contacts' interface files and pickers directly from `apps/tasks` and `apps/contacts`, as those sessions intend. If the interfaces should be stable across refactors, consider moving them into `packages/contracts` or a shared package later.
- **Contracts:** no change is required. Calendar agrees with Tasks' optional request to document the `tasks.due` `due` format on the type in `packages/contracts`. Calendar does not need email on `contacts.selected`.

## Remaining gaps

- No week view, recurring events, time-zone pickers beyond a fixed list plus the device and event zones, or drag-to-move on the iPhone (it uses move buttons and typed times).
- Delivery states are tracked in memory per session. After a restart, an in-flight `sending` stays until the next send.
- Concurrent edits to one field (title, location, time) keep one device's value (last writer wins). Only notes merge per character.
- Invitations carry title, time, location and cancellation, not notes or the guest list.
- An invitation or reply that reaches a device where Calendar has never been opened is lost there. That device has no inbox opt-in. Once Calendar has opened there, messages that arrive while it is closed are held.
- Missed reminders are not remembered across restarts. A late reminder can show again after a relaunch if its event has not started.
