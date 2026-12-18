# Offline Calendar

Day and month views, event details, guests with RSVPs, invitations to other people over encrypted peer messages, and local reminders. Each event is one document in the personal space. A timed event keeps its own IANA time zone, and an all-day event is a range of dates with no zone. Every device places events by its own clock and plans its own reminders. Tasks with due dates come from [Offline Tasks](../tasks/README.md), and guests come from [Offline Contacts](../contacts/README.md). Calendar reads both and never writes their documents.

For example, moving an event on the iPhone updates the Mac, and the Mac reschedules its own reminder for the new time.

## Features

- Day and month views, with **View in** to show the calendar in another time zone.
- Timed events that keep their zone across daylight-saving changes, and all-day events that cover the same dates everywhere.
- Quick moves (−15 min, +15 min, +1 hour, +1 day), dragging in the day view on the web, and an editor for title, time, location, reminder and notes.
- Guests from Contacts, invitations sent to their devices, RSVPs (Going, Maybe, Not going), and updates sent automatically when the time, title, location or cancellation changes.
- Tasks with due dates shown read-only beside events.
- Reminders on each device: an in-app banner, browser notifications where allowed, and iOS notifications on the iPhone even while the app is closed.

## Try it

```sh
npm run dev            # then open http://localhost:5173/?profile=cal-mac and ?profile=cal-phone
```

Link the two profiles from **Devices** before opening Calendar in both. On the first, choose **Sample events** (or create an event). On the second, open the same event and choose **+1 hour**. The first shows the new time, and its "Reminder on this device at …" line moves too.

For an RSVP, open a third profile (`?profile=cal-guest`) that is **not** linked, and create its own workspace. Add it to a contact card in Contacts with its device address, then invite that contact.

**Web and macOS.** **Day** and **Month** switch views. The arrows and **Today** move the date. Drag an event in the day view to move it in 15-minute steps, or focus it and press ↑/↓. Select an event to edit it. **Add guest** opens Contacts' picker. **Send invitations** sends the event to guests. Received invitations appear under **Invitations**. **Allow system notifications** enables browser notifications.

**iPhone.** The same views and actions with large buttons. Dates and times can be typed or set with the compact native pickers, zones are chosen from chips, and the four move buttons are the quickest way to reschedule. Pending title, location and notes edits are saved when the app leaves `active`.

## Code layout

| Path | Contents |
| --- | --- |
| `shared/time.ts` | Dates, wall-clock times and IANA zones over `Intl`: wall time ↔ instant (DST gap and overlap rules), offsets, month grid, labels |
| `shared/schema.ts` | Document and message schema (version 1), parsing and validation, IDs, RSVP labels, the inbox policy |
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

## Data model (schema version 1)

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

- **`when` is one key.** Start, end, zone and the all-day flag change together, so two devices that move an event while apart end up with one of the two times, never one device's start with the other's end. Title, location, reminder and cancellation are separate keys, so a move on one device and a rename on another both survive. Notes are text and merge per character.
- **Time zones.** A timed event stores wall time plus zone, so 09:00 New York stays 09:00 New York across daylight-saving changes, and each viewer converts it for display. The event's own time is shown alongside when it differs, for example `20:00 – 21:00 on Fri 18 Dec New York time (GMT-5)`. In a spring-forward gap a time moves forward (02:30 → 03:30). In a fall-back overlap the earlier instant wins. An all-day event has no zone and covers the same dates everywhere.
- **Responses are per attendee.** Each guest has their own keys in `responses` and `delivery`, keyed by peer address. A newer reply (by `at`) replaces an older one, and a replay changes nothing.
- **Cancel, don't remove.** Cancelling sets `cancelled` and notifies invited guests. Cancelled events are listed separately and can be restored. Nothing uses `removeDoc`, so a concurrent edit cannot silently revive a removed event.
- **IDs** are time plus random base36 with no dots (Hermes has no `crypto.randomUUID`). Events are listed with `listDocsByPrefix`. There is no index document. Reads check `hasDoc`/`listDocs` first, so reading a missing event creates nothing.
- **Flushing.** Every write flushes before returning. Subscriptions and reminder timers are released on unmount.
- **No personal space.** The web screen offers **Create workspace**, with a warning that two spaces cannot merge later. The iPhone screen asks the user to link from Devices.
- **Size.** An event document is small (≤ 50 guests, 200-character title and location, 4,000-character notes). Each event and received invitation is one document toward the shared 1024-document space budget.

## Invitations and RSVPs (peer messages)

Invitations go to other people's devices with `workspace.send` (encrypted, retried until delivered). The guest's devices hold `calendar.invite.<eventId>` in **their own** space. They never see the organizer's event document.

```text
{ app: 'calendar', v: 1, type: 'invite', eventId, rev, title, when, location, cancelled, attendee, token }
{ app: 'calendar', v: 1, type: 'rsvp',   eventId, attendee, token, status, at, rev }
```

- **Token.** Each guest gets a random 24-character token. Only the organizer's devices (through the shared event document) and that guest's devices (through the invitation) hold it. A reply must carry the guest's address and token, so any of the guest's linked devices can answer and no other guest can answer for them. An invitation update must carry the stored token, so the organizer can update from the Mac or the iPhone and nobody else can.
- **Revisions** are the organizer's send time in ms. A stale or replayed invitation is ignored, and a replayed reply changes nothing.
- **Reschedule.** An update replaces the invitation and sets `replyTo` to the device that sent it. A guest who already answered automatically re-sends that answer for the new revision, so the organizer sees that they saw the new time.
- **Delivery** states (`sending`, `queued`, `delivered`, `failed`, `skipped`) are stored per guest from `message_deferred`, `message_delivered` and `message_failed`.
- **Closed Calendar.** `useCalendar` reads Calendar's packets through `workspace.onMessage('calendar', …, CALENDAR_INBOX)`. The workspace saves Calendar's opt-in (`inboxPolicies.calendar` in `@suite/contracts`) when it starts, so even before Calendar is first opened on a device, an `invite` or `rsvp` that arrives while Calendar is closed is held (up to 200 messages and 512 KiB, oldest dropped first) and handled when Calendar opens. Revisions and tokens make a replayed or duplicated message harmless.
- **Own devices.** Calendar refuses to add one of your own linked devices as a guest, and ignores invitations from them, because they already share the event.
- **Examples.** Guests added from the labelled example contacts are recorded but marked `skipped` and never sent anything.

## Reminders

Reminders are local to each device and never written to the workspace, except the event's `reminder` setting. A timed event reminds `reminder` minutes before its start instant. An all-day event reminds relative to 09:00 on its first day in the viewer's zone. `ReminderScheduler` keeps one timer per event, keyed by event ID and fire time. When an event moves on any device, the next plan has a new key, so the old timer is cancelled and a new one is armed. Long waits are split into timers of at most 6 hours. A reminder whose time passed while Calendar was closed fires once, marked late, if the event has not started yet. Cancelled events and "No reminder" clear the timer.

- **Web and macOS:** an in-app banner, plus a browser notification after **Allow system notifications** where the Notification API exists. WKWebView in the Mac app may not provide it, and the banner still works.
- **iPhone:** `ReminderScheduler` also hands its plan to iOS through `@suite/notifications` (Notifee), so reminders arrive while Calendar or the whole app is closed. The notification ID is `calendar.<key>`, where the key carries the fire time, so a moved or cancelled event replaces the old notification the next time Calendar plans. `useCalendar` plans only after the first load, so an empty initial plan never clears the phone's notifications. While Calendar is open, the OS notification is quiet in the foreground and the in-app banner shows. A late or background in-app reminder is dropped when iOS already showed it, and still shown when iOS never had it, for example for an event that arrived from another device while the app was closed. Permission is asked the first time there is a reminder to schedule.

## Tasks → Calendar (consumer)

Calendar reads Tasks through Offline Tasks' published, read-only interface, `apps/tasks/shared/calendar.ts`.

- **Rebuild on open** with `listTaskDue`. **Refresh one task** on `data_changed` for `tasks.task.*` with `readTaskDue`. **Live** `tasks.due` events from `onIntegration` are applied, then confirmed from the document.
- The view is a map keyed by task ID (`applyTask` in `shared/sources.ts`). A moved due date replaces the one entry, `due: null` (date cleared or task deleted) drops it, and a replay changes nothing.
- `due` is `YYYY-MM-DD` (a whole day, shown on that date in every zone) or `YYYY-MM-DDTHH:MM` (wall time in `zone`, shown on the viewer's date and clock). For example, 20:00 New York shows at 10:00 the next day in Tokyo. ISO instants with an offset are also accepted.
- Tasks are shown read-only: dashed chips in the day view's all-day row, with the time for timed tasks, and in month cells. Completed tasks are struck through.

## Contacts → Calendar (consumer)

Calendar reads cards through Offline Contacts' read-only interface, `apps/contacts/shared/export.ts` (and `schema.ts` for `PREFIX` and `validId`). It embeds Contacts' `ContactPicker` to choose guests.

- **Rebuild on open** with `listContactChoices` (trashed cards excluded). **Refresh one card** on `data_changed` for `contacts.card.*` with `readContactChoice`. A trashed or removed card leaves the view. A `contacts.selected` hand-off is shown until its card is read, and a card always replaces a hand-off entry.
- **Guests are stored by peer address with the contact ID**, never looked up by name. The guest list shows the card's current name by contact ID and falls back to the stored name.
- **Same names.** Two "Sam Rivera" cards are two guests, because their addresses differ. Same-named rows are labelled with the address, and their detail line reuses Contacts' disambiguating detail. A card without a peer address is shown but cannot be invited.
- The invitation screen names the organizer from the card that lists their address, or shows a short address.

**Example records.** Only while Tasks or Contacts has no records on this device, Calendar shows labelled example tasks (titles start with "Example:") and example contacts. They are never written, and invitations to example contacts are never sent. A notice says so on both screens.

## Dependencies and permissions

The screens use `react`, `react-native`, `lucide-react` (web) and `lucide-react-native` (iPhone), plus `@suite/workspace`, `@suite/ui`, `@suite/contracts` and `@suite/notifications`. The iPhone form's compact date and time pickers come from `@react-native-community/datetimepicker` through `apps/tasks/ios/WallPicker.tsx`. Calendar imports these files from other apps, read-only:

- `apps/tasks/shared/calendar.ts`. Tests also use `apps/tasks/shared/tasks.ts`.
- `apps/contacts/shared/export.ts` and `apps/contacts/shared/schema.ts`. Tests also use `apps/contacts/shared/contacts.ts`.
- `apps/contacts/web/ContactPicker.tsx` (web) and `apps/contacts/ios/ContactPicker.tsx` (iPhone).

iPhone reminders use the notification permission, asked once. The optional web reminder uses the browser's Notification permission.

## Known limitations

- No week view, recurring events, time-zone picker beyond a fixed list plus the device and event zones, or drag-to-move on the iPhone (it uses move buttons and typed or picked times).
- Concurrent edits to one field (title, location, time) keep one device's value. Only notes merge per character.
- Invitations carry title, time, location and cancellation, not notes or the guest list.
- Delivery states are tracked in memory while Calendar is open. After a restart, an in-flight `sending` stays until the next send.
- Missed reminders are not remembered across restarts. A late reminder can show again after a relaunch if its event has not started.
- Only the 24 soonest reminders are handed to iOS.

## Tests

```sh
npx tsx --test apps/calendar/tests/*.test.ts
npm run typecheck
```

**Pure logic and in-memory fixture:**

- `time.test.ts`: wall time ↔ instant in New York, London, Kolkata (+5:30), Auckland and Sydney. 09:00 New York stays 09:00 across the US DST change. The spring-forward gap and the fall-back overlap. Date arithmetic, the month grid and `When` validation. Day layout across zones (a New York evening event is the next morning in Tokyo, and an all-day date does not move), lanes for overlaps, overnight clipping, and the edit form round-trip.
- `model.test.ts`: events stored as separate keys, notes merged by text edit, invalid moves refused, malformed documents skipped, guests keyed by address, older replies losing, message validation, reminder times, the scheduler replacing a moved event's timer and firing once, Tasks → Calendar with real Tasks documents, Contacts → Calendar with real Contacts cards, and example records shown only when empty.

**Real SDK in Node** (`tests/sync.test.ts`):

- The Mac creates a New York event with a 10-minute reminder. The phone, viewing in London, sees it at 20:00, then moves it to the next day at 11:30 New York time. The Mac shows the new time, and its scheduler replaced the old timer and fired exactly once, at the new time.
- A move made on the offline phone and a rename and location change on the Mac all survive. Concurrent offline moves (one to a London time, one to an all-day date) converge to one whole `when`.
- Both replicas restart, one while offline. The same reminders are replanned, an edit made meanwhile merges, and an all-day range survives.
- **RSVP with a separate person:** Mac and phone are linked, and a guest has their own unlinked space. The guest receives only `calendar.invite.<id>` in their own space and accepts. The reply reaches the Mac and the phone. The phone moves the event while the guest is offline. The update arrives on reconnect, and the guest's answer is re-sent automatically. A stale invitation and a forged reply with a wrong token are both ignored.
- **Closed Calendars:** an invitation and its reply are held by the workspace inbox on each side while Calendar is closed there, and handled when it opens. The two Calendars were never open at the same time.
- The phone's real Tasks code moves a due date offline. After reconnecting, the Mac's view has one entry on the new date, equal to a fresh rebuild, and Calendar wrote no documents.

**Notifications** (`tests/notifications.test.ts` at the root, fake notifier): a moved event replaces its notification, and a missed reminder that iOS already showed does not repeat.

**iPhone 17 simulator** (`npm run ios:check`): Hermes `Intl.DateTimeFormat` with `timeZone`, `hourCycle: 'h23'` and `formatToParts` gives the same `toInstant`, `wallIn` and `offsetMinutes` results as Node for London, New York (spring gap and repeated hour), Kolkata, Auckland and Tokyo.

**MacBook and Android phone** (Mac app and the Android release build on a Samsung Galaxy M17, Android 17, linked over shared Wi-Fi with DNS-SD/TCP, SDK `11afca84`, 2026-12-18). The router kept its internet uplink. Separations turned the phone's Wi-Fi off:

- **Sync:** an event created on the phone reached the Mac with its reminder line. Its start came from Android's time dialog (**Pick Starts**) and its end was typed. Moving it an hour on the Mac (arrow keys) moved it on the phone, and the day view's nested scroll worked.
- **Seen on both platforms:** the day heading repeats the weekday (*Fri, Fri 18 Dec* on the phone, *Friday, Fri 18 Dec 2026* on the Mac).

### UI verification

With `npm run dev` running, use `node tests/ui.mjs` from the repository root. The Chromium check passed with a fresh browser SDK profile at 320, 375, 768, 1024 and 1280 px. It checks the opening screen for horizontal overflow. The visual review covered Day and Month views.

The app suite passed 23 tests on the final run. Typecheck passed. The UI uses the existing Lucide packages. Verify the updated native screens on iPhone and Android and in the packaged Mac client before release.

## Open work

This section tracks checks still to run. It will be removed once they are done.

- [ ] Run the example above on the MacBook and a physical iPhone: move an event on the iPhone and check the Mac's time and reminder line.
- [ ] Run the RSVP flow with a separate person's device or profile.
- [ ] Open both screens on devices. Check the iPhone day view's nested `ScrollView`, the date and time fields with their pickers side by side, and the embedded `ContactPicker`.
- [ ] See a reminder notification fire on a physical iPhone.
- [ ] Test a reply from a guest who has two linked devices.
