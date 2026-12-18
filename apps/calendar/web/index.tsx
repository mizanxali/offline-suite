import { AppTitle } from '@suite/ui/web';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  Bell,
  CalendarDays,
  CalendarRange,
  ChevronLeft,
  ChevronRight,
  Mail,
  Plus,
  Sparkles,
  X,
} from 'lucide-react';
import type { AppProps, Workspace } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';
import { syncLabel, useCalendar, type CalendarState } from '../shared/useCalendar';
import {
  defaultWhen,
  REMINDER_CHOICES,
  reminderLabel,
  RSVP,
  rsvpLabel,
  type CalendarEvent,
  type Invite,
} from '../shared/schema';
import { shiftWhen } from '../shared/store';
import type { Reminder } from '../shared/reminders';
import { contactChoices, dueClock, shortAddress, tasksOn, type TaskEntry } from '../shared/sources';
import {
  dayLayout,
  formFromWhen,
  hourLabel,
  monthEvents,
  NUDGES,
  startLabel,
  whenFromForm,
  whenLabel,
  type WhenForm,
} from '../shared/views';
import {
  addDays,
  addMonths,
  formatDate,
  monthGrid,
  monthOf,
  monthTitle,
  today,
  wallIn,
  wallMinutes,
  zoneCity,
  zoneChoices,
  zoneOffsetLabel,
  type DateStr,
} from '../shared/time';
import ContactPicker from '../../contacts/web/ContactPicker';
import './calendar.css';

export default function CalendarApp({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <div className="calendar">
        <AppTitle id="calendar" />
        <div className="cal-empty">
          <p>Your calendar lives in your personal workspace so your linked devices share it.</p>
          <p>
            To use the workspace of another device, open Devices and join it first. Two separately
            created workspaces cannot be merged later.
          </p>
          <div className="cal-row">
            <button
              className="primary"
              onClick={() =>
                workspace.create().catch(() => workspace.report('Could not create a workspace.'))
              }
            >
              Create workspace on this device
            </button>
            <button onClick={onClose}>Back</button>
          </div>
        </div>
      </div>
    );
  return <Home key={state.space} w={workspace} space={state.space} />;
}

type Selection = { kind: 'event' | 'invite'; id: string } | null;

function browserNotify(r: Reminder, late: boolean) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try {
    new Notification(late ? `Missed reminder: ${r.title}` : r.title, {
      body: late ? 'This reminder was due while Calendar was closed.' : 'Starting soon',
      tag: r.key,
    });
  } catch {
    // Some browsers only allow notifications from a service worker; the in-app banner still shows.
  }
}

function Home({ w, space }: { w: Workspace; space: string }) {
  const ws = useWorkspace(w);
  const cal = useCalendar(w, space, { notify: browserNotify });
  const [mode, setMode] = useState<'day' | 'month'>('day');
  const [date, setDate] = useState(() => today(cal.viewZone));
  const [sel, setSel] = useState<Selection>(null);
  const [permission, setPermission] = useState(() =>
    typeof Notification === 'undefined' ? 'unsupported' : Notification.permission,
  );
  const events = useMemo(() => [...cal.events.values()], [cal.events]);
  const invites = useMemo(
    () => [...cal.invites.values()].sort((a, b) => b.receivedAt - a.receivedAt),
    [cal.invites],
  );
  const selected = sel?.kind === 'event' ? (cal.events.get(sel.id) ?? null) : null;
  const invite = sel?.kind === 'invite' ? (cal.invites.get(sel.id) ?? null) : null;
  const step = (n: number) => setDate((d) => (mode === 'day' ? addDays(d, n) : addMonths(d, n)));

  const create = async () => {
    const id = await cal.create({
      title: 'New event',
      when: defaultWhen(date, cal.viewZone, false, 10),
      reminder: 10,
    });
    if (id) setSel({ kind: 'event', id });
  };
  const sample = async () => {
    const id = await cal.sample();
    if (id) {
      setDate(today(cal.viewZone));
      setSel({ kind: 'event', id });
    }
  };

  return (
    <div className="calendar">
      <div className="cal-head">
        <AppTitle id="calendar" />
        <div className="cal-seg" role="group" aria-label="View">
          <button
            className={mode === 'day' ? 'active' : ''}
            aria-pressed={mode === 'day'}
            onClick={() => setMode('day')}
          >
            <CalendarDays size={15} /> Day
          </button>
          <button
            className={mode === 'month' ? 'active' : ''}
            aria-pressed={mode === 'month'}
            onClick={() => setMode('month')}
          >
            <CalendarRange size={15} /> Month
          </button>
        </div>
        <div className="cal-row">
          <button aria-label="Previous" onClick={() => step(-1)}>
            <ChevronLeft size={16} />
          </button>
          <button onClick={() => setDate(today(cal.viewZone))}>Today</button>
          <button aria-label="Next" onClick={() => step(1)}>
            <ChevronRight size={16} />
          </button>
        </div>
        <h2 className="cal-title">
          {mode === 'day' ? formatDate(date) : monthTitle(date)}
        </h2>
        <span className="cal-spacer" />
        <label className="cal-zone">
          View in
          <select value={cal.viewZone} onChange={(e) => cal.setViewZone(e.target.value)}>
            {zoneChoices(cal.viewZone).map((z) => (
              <option key={z} value={z}>
                {zoneCity(z)} ({zoneOffsetLabel(Date.now(), z)})
              </option>
            ))}
          </select>
        </label>
        <button className="primary" onClick={() => void create()}>
          <Plus size={16} /> New event
        </button>
        {events.length === 0 && (
          <button onClick={() => void sample()}>
            <Sparkles size={16} /> Sample events
          </button>
        )}
        <small role="status">{syncLabel(ws)}</small>
      </div>

      {cal.alerts.length > 0 && (
        <div className="cal-alerts" role="alert">
          {cal.alerts.map((a) => (
            <div key={a.id} className="cal-alert">
              <Bell size={15} />
              <span>
                <b>{a.reminder.title}</b>{' '}
                {a.late ? 'was due a reminder while Calendar was closed' : 'starts'}{' '}
                {a.reminder.allDay
                  ? `on ${formatDate(wallIn(a.reminder.startsAt, cal.viewZone).slice(0, 10))}`
                  : `at ${wallIn(a.reminder.startsAt, cal.viewZone).slice(11, 16)}`}
              </span>
              <button onClick={() => setSel({ kind: 'event', id: a.reminder.eventId })}>
                Open
              </button>
              <button aria-label="Dismiss" onClick={() => cal.dismissAlert(a.id)}>
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
      {(cal.exampleTasks || cal.exampleContacts) && (
        <p className="cal-note">
          {cal.exampleTasks && 'Example tasks are shown until Offline Tasks has records here. '}
          {cal.exampleContacts &&
            'Example contacts are offered until Offline Contacts has records here; invitations to them are never sent.'}
        </p>
      )}

      {!cal.ready ? (
        <p className="cal-muted">Opening your calendar…</p>
      ) : (
        <div className="cal-main">
          <div className="cal-view">
            {mode === 'day' ? (
              <DayView
                cal={cal}
                date={date}
                events={events}
                selected={sel?.id ?? null}
                select={(id) => setSel({ kind: 'event', id })}
              />
            ) : (
              <MonthView
                cal={cal}
                date={date}
                events={events}
                open={(d) => {
                  setDate(d);
                  setMode('day');
                }}
                select={(id) => setSel({ kind: 'event', id })}
              />
            )}
          </div>
          <aside className="cal-side">
            {selected ? (
              <EventPanel
                key={selected.id}
                w={w}
                cal={cal}
                ev={selected}
                close={() => setSel(null)}
              />
            ) : invite ? (
              <InvitePanel cal={cal} inv={invite} close={() => setSel(null)} />
            ) : (
              <Overview
                cal={cal}
                invites={invites}
                openInvite={(id) => setSel({ kind: 'invite', id })}
                openEvent={(id) => setSel({ kind: 'event', id })}
                permission={permission}
                ask={() => {
                  if (typeof Notification === 'undefined') return;
                  void Notification.requestPermission().then(setPermission);
                }}
              />
            )}
          </aside>
        </div>
      )}
    </div>
  );
}

// ---- Day view ----------------------------------------------------------------

const HOUR = 44; // px per hour
const SNAP = 15; // minutes

function DayView({
  cal,
  date,
  events,
  selected,
  select,
}: {
  cal: CalendarState;
  date: DateStr;
  events: CalendarEvent[];
  selected: string | null;
  select: (id: string) => void;
}) {
  const zone = cal.viewZone;
  const { allDay, timed } = useMemo(() => dayLayout(events, date, zone), [events, date, zone]);
  const tasks = useMemo(() => tasksOn(cal.tasks, date, zone), [cal.tasks, date, zone]);
  const scroller = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ id: string; y: number; minutes: number } | null>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    const first = timed[0]?.top ?? 8 * 60;
    scroller.current?.scrollTo({ top: Math.max(0, (Math.min(first, 8 * 60) / 60) * HOUR - 8) });
    // Only when the day changes, not on every edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date]);
  const isToday = today(zone, now) === date;
  const nowTop = (wallMinutes(wallIn(now, zone)) / 60) * HOUR;

  const down = (e: ReactPointerEvent, id: string) => {
    if (e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setDrag({ id, y: e.clientY, minutes: 0 });
  };
  const move = (e: ReactPointerEvent) => {
    if (!drag) return;
    const minutes = Math.round((((e.clientY - drag.y) / HOUR) * 60) / SNAP) * SNAP;
    if (minutes !== drag.minutes) setDrag({ ...drag, minutes });
  };
  const up = (ev: CalendarEvent) => {
    const d = drag;
    setDrag(null);
    if (!d) return;
    if (d.minutes === 0) select(ev.id);
    else void cal.update(ev.id, { when: shiftWhen(ev.when, d.minutes) }).then(() => select(ev.id));
  };

  return (
    <div className="cal-day">
      <div className="cal-allday">
        <span className="cal-gutter">All day</span>
        <div className="cal-chips">
          {allDay.map((ev) => (
            <button
              key={ev.id}
              className={`cal-chip ${selected === ev.id ? 'on' : ''}`}
              onClick={() => select(ev.id)}
            >
              {ev.title}
            </button>
          ))}
          {tasks.map((t) => (
            <TaskChip key={t.id} t={t} zone={zone} />
          ))}
          {!allDay.length && !tasks.length && <span className="cal-muted">Nothing all day</span>}
        </div>
      </div>
      <div className="cal-grid" ref={scroller}>
        <div className="cal-hours" style={{ height: 24 * HOUR }}>
          {Array.from({ length: 24 }, (_, h) => (
            <div key={h} className="cal-hour" style={{ top: h * HOUR }}>
              <span>{h ? hourLabel(h) : ''}</span>
            </div>
          ))}
          {isToday && <div className="cal-now" style={{ top: nowTop }} aria-label="Now" />}
          <div className="cal-lanes">
            {timed.map((item) => {
              const ev = item.event;
              const dragging = drag?.id === ev.id;
              const shift = dragging ? drag.minutes : 0;
              const top = ((item.top + shift) / 60) * HOUR;
              const height = Math.max(((item.bottom - item.top) / 60) * HOUR - 2, 18);
              const label = whenLabel(dragging ? shiftWhen(ev.when, shift) : ev.when, zone);
              return (
                <div
                  key={ev.id}
                  role="button"
                  tabIndex={0}
                  aria-label={`${ev.title}, ${label.primary}. Drag to move.`}
                  className={`cal-block ${selected === ev.id ? 'on' : ''} ${dragging ? 'dragging' : ''}`}
                  style={{
                    top,
                    height,
                    left: `calc(${(item.lane / item.lanes) * 100}% + 2px)`,
                    width: `calc(${100 / item.lanes}% - 4px)`,
                  }}
                  onPointerDown={(e) => down(e, ev.id)}
                  onPointerMove={move}
                  onPointerUp={() => up(ev)}
                  onPointerCancel={() => setDrag(null)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') select(ev.id);
                    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                      e.preventDefault();
                      void cal.update(ev.id, {
                        when: shiftWhen(ev.when, e.key === 'ArrowDown' ? SNAP : -SNAP),
                      });
                    }
                  }}
                >
                  <b>{ev.title}</b>
                  <small>
                    {label.primary.split(', ').slice(1).join(', ')}
                    {!ev.when.allDay && ev.when.zone !== zone && ` · ${zoneCity(ev.when.zone)}`}
                    {ev.attendees.length > 0 &&
                      ` · ${ev.attendees.length} guest${ev.attendees.length > 1 ? 's' : ''}`}
                  </small>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      <p className="cal-hint">
        Drag an event to move it in 15-minute steps, or select it and use the arrow keys.
      </p>
    </div>
  );
}

function TaskChip({ t, zone }: { t: TaskEntry; zone: string }) {
  const clock = dueClock(t, zone);
  return (
    <span
      className={`cal-task ${t.complete ? 'done' : ''} ${t.source === 'example' ? 'example' : ''}`}
      title="From Tasks (read only)"
    >
      <input
        type="checkbox"
        checked={t.complete}
        readOnly
        tabIndex={-1}
        aria-label={t.complete ? 'Complete' : 'Not complete'}
      />
      {clock && <small>{clock}</small>}
      {t.title}
    </span>
  );
}

// ---- Month view ----------------------------------------------------------------

function MonthView({
  cal,
  date,
  events,
  open,
  select,
}: {
  cal: CalendarState;
  date: DateStr;
  events: CalendarEvent[];
  open: (d: DateStr) => void;
  select: (id: string) => void;
}) {
  const zone = cal.viewZone;
  const weeks = useMemo(() => monthGrid(date), [date]);
  const byDay = useMemo(() => monthEvents(events, weeks.flat(), zone), [events, weeks, zone]);
  const now = today(zone);
  return (
    <div className="cal-month">
      {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => (
        <div key={d} className="cal-dow">
          {d}
        </div>
      ))}
      {weeks.flat().map((d) => {
        const list = byDay.get(d) ?? [];
        const tasks = tasksOn(cal.tasks, d, zone);
        const extra = list.length + tasks.length - 3;
        return (
          <div
            key={d}
            className={`cal-cell ${monthOf(d) !== monthOf(date) ? 'other' : ''} ${d === now ? 'today' : ''}`}
            onClick={() => open(d)}
          >
            <span className="cal-num">{+d.slice(8)}</span>
            {list.slice(0, 3).map((ev) => (
              <button
                key={ev.id}
                className={`cal-mini ${ev.when.allDay ? 'allday' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  select(ev.id);
                }}
              >
                {!ev.when.allDay && <small>{startLabel(ev.when, zone)}</small>} {ev.title}
              </button>
            ))}
            {tasks.slice(0, Math.max(0, 3 - list.length)).map((t) => (
              <span key={t.id} className={`cal-mini task ${t.complete ? 'done' : ''}`}>
                ☐ {t.title}
              </span>
            ))}
            {extra > 0 && <small className="cal-muted">+{extra} more</small>}
          </div>
        );
      })}
    </div>
  );
}

// ---- Side panels ----------------------------------------------------------------

function Overview({
  cal,
  invites,
  openInvite,
  openEvent,
  permission,
  ask,
}: {
  cal: CalendarState;
  invites: Invite[];
  openInvite: (id: string) => void;
  openEvent: (id: string) => void;
  permission: string;
  ask: () => void;
}) {
  const cancelled = [...cal.events.values()]
    .filter((e) => e.cancelled)
    .sort((a, b) => b.created - a.created);
  return (
    <div className="cal-panel">
      <h3>
        <Mail size={16} /> Invitations
      </h3>
      {invites.length === 0 ? (
        <p className="cal-muted">Invitations from other people appear here.</p>
      ) : (
        invites.map((i) => (
          <button key={i.eventId} className="cal-item" onClick={() => openInvite(i.eventId)}>
            <b className={i.cancelled ? 'struck' : ''}>{i.title}</b>
            <small>{whenLabel(i.when, cal.viewZone).primary}</small>
            <small>
              {i.cancelled
                ? 'Cancelled by the organizer'
                : i.reply
                  ? rsvpLabel(i.reply.status)
                  : 'Waiting for your reply'}
            </small>
          </button>
        ))
      )}
      {cancelled.length > 0 && (
        <>
          <h3>Cancelled</h3>
          {cancelled.map((e) => (
            <button key={e.id} className="cal-item" onClick={() => openEvent(e.id)}>
              <b className="struck">{e.title}</b>
              <small>{whenLabel(e.when, cal.viewZone).primary}</small>
            </button>
          ))}
        </>
      )}
      <h3>
        <Bell size={16} /> Reminders on this device
      </h3>
      {cal.reminders.length === 0 ? (
        <p className="cal-muted">No upcoming reminders.</p>
      ) : (
        cal.reminders.slice(0, 6).map((r) => (
          <button key={r.key} className="cal-item" onClick={() => openEvent(r.eventId)}>
            <b>{r.title}</b>
            <small>Reminds at {wallIn(r.fireAt, cal.viewZone).replace('T', ' ')}</small>
          </button>
        ))
      )}
      {permission === 'default' && (
        <button onClick={ask}>
          <Bell size={15} /> Allow system notifications
        </button>
      )}
      {permission === 'denied' && (
        <p className="cal-muted">
          System notifications are blocked; reminders show here while Calendar is open.
        </p>
      )}
    </div>
  );
}

function EventPanel({
  w,
  cal,
  ev,
  close,
}: {
  w: Workspace;
  cal: CalendarState;
  ev: CalendarEvent;
  close: () => void;
}) {
  const zone = cal.viewZone;
  const [title, setTitle] = useState<string | null>(null);
  const [location, setLocation] = useState<string | null>(null);
  const [form, setForm] = useState<WhenForm | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [notes, setNotes] = useState<{ base: string; draft: string } | null>(null);
  const [guest, setGuest] = useState('');
  const [picking, setPicking] = useState(false);
  const base = formFromWhen(ev.when);
  const f = form ?? base;
  const label = whenLabel(ev.when, zone);
  const reminder = cal.reminders.find((r) => r.eventId === ev.id);
  const choices = useMemo(() => contactChoices(cal.contacts), [cal.contacts]);
  const remoteNotes = notes && notes.base !== ev.notes;

  const saveWhen = async () => {
    const next = whenFromForm(f, zone);
    if (typeof next === 'string') return setProblem(next);
    setProblem(null);
    if (await cal.update(ev.id, { when: next })) setForm(null);
  };
  const nudge = (minutes: number) => {
    setForm(null);
    void cal.update(ev.id, { when: shiftWhen(ev.when, minutes) });
  };
  const saveNotes = async () => {
    if (!notes || notes.draft === notes.base) return setNotes(null);
    const ok = await cal.notes(ev.id, notes.base, notes.draft);
    if (ok) setNotes(null);
  };
  const setField = (patch: Partial<WhenForm>) => setForm({ ...f, ...patch });

  return (
    <div className="cal-panel">
      <div className="cal-row between">
        <input
          className="cal-name"
          aria-label="Title"
          value={title ?? ev.title}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => {
            if (title !== null) void cal.update(ev.id, { title });
            setTitle(null);
          }}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        />
        <button aria-label="Close" onClick={close}>
          <X size={15} />
        </button>
      </div>
      {ev.cancelled && <p className="cal-banner">This event is cancelled.</p>}
      <p className="cal-when">{label.primary}</p>
      {label.secondary && <p className="cal-muted">{label.secondary}</p>}
      <p className="cal-muted">
        {reminder
          ? `Reminder on this device at ${wallIn(reminder.fireAt, zone).replace('T', ' ')}`
          : ev.reminder < 0
            ? 'No reminder'
            : 'Reminder time has passed'}
      </p>

      <div className="cal-row">
        {NUDGES.map((n) => (
          <button key={n.label} onClick={() => nudge(n.minutes)}>
            {n.label}
          </button>
        ))}
      </div>

      <fieldset className="cal-form">
        <legend>Time</legend>
        <label className="cal-check">
          <input
            type="checkbox"
            checked={f.allDay}
            onChange={(e) => setField({ allDay: e.target.checked, zone: f.zone || zone })}
          />{' '}
          All day
        </label>
        <label>
          {f.allDay ? 'First day' : 'Date'}
          <input type="date" value={f.date} onChange={(e) => setField({ date: e.target.value })} />
        </label>
        {f.allDay ? (
          <label>
            Last day
            <input
              type="date"
              value={f.lastDate}
              onChange={(e) => setField({ lastDate: e.target.value })}
            />
          </label>
        ) : (
          <>
            <div className="cal-row">
              <label>
                Starts
                <input
                  type="time"
                  value={f.start}
                  onChange={(e) => setField({ start: e.target.value })}
                />
              </label>
              <label>
                Ends
                <input
                  type="time"
                  value={f.end}
                  onChange={(e) => setField({ end: e.target.value })}
                />
              </label>
            </div>
            <label>
              Time zone
              <select value={f.zone || zone} onChange={(e) => setField({ zone: e.target.value })}>
                {zoneChoices(f.zone, zone).map((z) => (
                  <option key={z} value={z}>
                    {z.replace(/_/g, ' ')}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        {problem && <p className="cal-error">{problem}</p>}
        {form && (
          <div className="cal-row">
            <button className="primary" onClick={() => void saveWhen()}>
              Save time
            </button>
            <button onClick={() => (setForm(null), setProblem(null))}>Discard</button>
          </div>
        )}
      </fieldset>

      <label>
        Location
        <input
          value={location ?? ev.location}
          onChange={(e) => setLocation(e.target.value)}
          onBlur={() => {
            if (location !== null) void cal.update(ev.id, { location });
            setLocation(null);
          }}
        />
      </label>
      <label>
        Reminder
        <select
          value={ev.reminder}
          onChange={(e) => void cal.update(ev.id, { reminder: Number(e.target.value) })}
        >
          {[...new Set([...REMINDER_CHOICES, ev.reminder])]
            .sort((a, b) => a - b)
            .map((m) => (
              <option key={m} value={m}>
                {reminderLabel(m)}
              </option>
            ))}
        </select>
      </label>
      <label>
        Notes
        <textarea
          rows={3}
          value={notes?.draft ?? ev.notes}
          onFocus={() => setNotes((n) => n ?? { base: ev.notes, draft: ev.notes })}
          onChange={(e) => setNotes({ base: notes?.base ?? ev.notes, draft: e.target.value })}
          onBlur={() => void saveNotes()}
        />
      </label>
      {remoteNotes && (
        <p className="cal-banner">
          The notes changed on another device.{' '}
          <button onClick={() => setNotes(null)}>Show the latest</button>
        </p>
      )}

      <h3>Guests</h3>
      {ev.attendees.length === 0 && <p className="cal-muted">No guests yet.</p>}
      {ev.attendees.map((a) => {
        const r = ev.responses[a.address];
        const d = ev.delivery[a.address];
        // The card's current name, by contact ID; the stored name if the card is gone.
        const name = cal.contacts.find((c) => c.id === a.contactId)?.displayName ?? a.name;
        const twin = ev.attendees.filter((x) => x.name === a.name).length > 1;
        return (
          <div key={a.address} className="cal-guest">
            <div>
              <b>{name}</b>
              {(twin || a.example) && (
                <small> {a.example ? 'Example contact' : shortAddress(a.address)}</small>
              )}
              <br />
              <small className={`rsvp ${r?.status ?? 'pending'}`}>
                {rsvpLabel(r?.status ?? 'pending')}
              </small>
              {d && <small className="cal-muted"> · {deliveryLabel(d.state)}</small>}
            </div>
            <button
              aria-label={`Remove ${name}`}
              onClick={() => void cal.removeGuest(ev.id, a.address)}
            >
              <X size={14} />
            </button>
          </div>
        );
      })}
      {cal.exampleContacts ? (
        <div className="cal-row">
          <select
            aria-label="Example contact to invite"
            value={guest}
            onChange={(e) => setGuest(e.target.value)}
          >
            <option value="">Example contacts…</option>
            {choices.map((c) => (
              <option
                key={c.key}
                value={c.key}
                disabled={!c.invitable || ev.attendees.some((a) => a.address === c.address)}
              >
                {c.label} — {c.detail}
              </option>
            ))}
          </select>
          <button
            disabled={!guest}
            onClick={() => {
              const c = choices.find((x) => x.key === guest);
              if (!c) return;
              void cal.addGuest(ev.id, {
                address: c.address,
                name: c.displayName,
                contactId: c.id,
                example: true,
              });
              setGuest('');
            }}
          >
            <Plus size={14} /> Add example
          </button>
        </div>
      ) : (
        <button onClick={() => setPicking(true)}>
          <Plus size={14} /> Add guest
        </button>
      )}
      {picking && (
        <div
          className="cal-modal"
          onClick={(e) => e.target === e.currentTarget && setPicking(false)}
        >
          <div className="contacts cal-picker-host">
            <ContactPicker
              workspace={w}
              title="Invite a contact"
              publish={false}
              onCancel={() => setPicking(false)}
              onPick={(sel) => {
                setPicking(false);
                void cal.addGuest(ev.id, {
                  address: sel.address,
                  name: sel.displayName,
                  contactId: sel.id,
                });
              }}
            />
          </div>
        </div>
      )}
      {ev.attendees.length > 0 && (
        <button className="primary" onClick={() => void cal.invite(ev.id)}>
          <Mail size={15} />{' '}
          {Object.keys(ev.delivery).length ? 'Send update to guests' : 'Send invitations'}
        </button>
      )}
      <div className="cal-row">
        {ev.cancelled ? (
          <button onClick={() => void cal.update(ev.id, { cancelled: false })}>
            Restore event
          </button>
        ) : (
          <button className="danger" onClick={() => void cal.update(ev.id, { cancelled: true })}>
            Cancel event
          </button>
        )}
      </div>
    </div>
  );
}

const deliveryLabel = (s: string) =>
  s === 'delivered'
    ? 'Invitation delivered'
    : s === 'queued'
      ? 'Waiting for their device'
      : s === 'sending'
        ? 'Sending…'
        : s === 'skipped'
          ? 'Not sent (example)'
          : 'Could not send';

function InvitePanel({ cal, inv, close }: { cal: CalendarState; inv: Invite; close: () => void }) {
  const label = whenLabel(inv.when, cal.viewZone);
  const from = cal.contacts.find((c) => c.addresses.some((a) => a.address === inv.organizer));
  return (
    <div className="cal-panel">
      <div className="cal-row between">
        <h3 className={inv.cancelled ? 'struck' : ''}>{inv.title}</h3>
        <button aria-label="Close" onClick={close}>
          <X size={15} />
        </button>
      </div>
      <p className="cal-muted">
        Invitation from {from ? from.displayName : shortAddress(inv.organizer)}
      </p>
      {inv.cancelled && <p className="cal-banner">The organizer cancelled this event.</p>}
      <p className="cal-when">{label.primary}</p>
      {label.secondary && <p className="cal-muted">{label.secondary}</p>}
      {inv.location && <p>{inv.location}</p>}
      <div className="cal-row">
        {RSVP.map((s) => (
          <button
            key={s}
            className={inv.reply?.status === s ? 'active' : ''}
            aria-pressed={inv.reply?.status === s}
            onClick={() => void cal.respond(inv.eventId, s)}
          >
            {rsvpLabel(s)}
          </button>
        ))}
      </div>
      <p className="cal-muted">
        {inv.reply
          ? `You replied: ${rsvpLabel(inv.reply.status)}.`
          : 'The organizer sees your reply when their device receives it.'}
      </p>
    </div>
  );
}
