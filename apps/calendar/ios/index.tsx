import { EmptyState } from '@suite/ui/mobile';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Bell, ChevronLeft, ChevronRight, Plus, X } from 'lucide-react-native';
import type { AppProps, Workspace } from '@suite/workspace';
import { palette as p, useWorkspace } from '@suite/ui';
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
  type DateStr,
} from '../shared/time';
import ContactPicker from '../../contacts/ios/ContactPicker';
import WallPicker from '../../tasks/ios/WallPicker';
import { deviceNoun } from '@suite/ui/native';

const ACCENT = '#d05246';
const SOFT = '#fbe9e6';
const TASK = '#1966c6';
const HOUR = 52;

export default function CalendarPhone({ workspace, onClose }: AppProps) {
  const state = useWorkspace(workspace);
  if (!state.space)
    return (
      <View style={s.page}>
        <View style={[s.panel, { margin: 18 }]}>
          <Text style={s.head}>Link this {deviceNoun} first</Text>
          <Text style={s.muted}>
            Your calendar is stored in the workspace you share with your Mac. Open Devices and scan
            the Mac’s link code, then come back.
          </Text>
          <Btn text="Back" press={onClose} />
        </View>
      </View>
    );
  return <Home key={state.space} w={workspace} space={state.space} />;
}

function Btn({
  text,
  press,
  on,
  danger,
  children,
}: {
  text?: string;
  press: () => void;
  on?: boolean;
  danger?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      accessibilityState={on === undefined ? undefined : { selected: on }}
      onPress={press}
      hitSlop={6}
      style={({ pressed }) => [s.button, on && s.buttonOn, { opacity: pressed ? 0.7 : 1 }]}
    >
      {children}
      {text !== undefined && (
        <Text style={[s.buttonText, on && { color: 'white' }, danger && { color: '#a3261b' }]}>
          {text}
        </Text>
      )}
    </Pressable>
  );
}

type Screen = { kind: 'event' | 'invite'; id: string } | null;

function Home({ w, space }: { w: Workspace; space: string }) {
  const ws = useWorkspace(w);
  const cal = useCalendar(w, space);
  const [mode, setMode] = useState<'day' | 'month'>('day');
  const [date, setDate] = useState(() => today(cal.viewZone));
  const [screen, setScreen] = useState<Screen>(null);
  const events = useMemo(() => [...cal.events.values()], [cal.events]);
  const invites = useMemo(
    () => [...cal.invites.values()].sort((a, b) => b.receivedAt - a.receivedAt),
    [cal.invites],
  );

  const ev = screen?.kind === 'event' ? cal.events.get(screen.id) : undefined;
  const inv = screen?.kind === 'invite' ? cal.invites.get(screen.id) : undefined;
  if (ev) return <EventScreen key={ev.id} w={w} cal={cal} ev={ev} back={() => setScreen(null)} />;
  if (inv) return <InviteScreen cal={cal} inv={inv} back={() => setScreen(null)} />;

  const step = (n: number) => setDate((d) => (mode === 'day' ? addDays(d, n) : addMonths(d, n)));
  const create = async () => {
    const id = await cal.create({
      title: 'New event',
      when: defaultWhen(date, cal.viewZone, false, 10),
      reminder: 10,
    });
    if (id) setScreen({ kind: 'event', id });
  };

  return (
    <ScrollView style={s.page} contentContainerStyle={s.content}>
      <Text accessibilityRole="header" style={s.title}>Calendar</Text>
      <Text style={s.muted}>{syncLabel(ws)}</Text>
      {cal.alerts.map((a) => (
        <View key={a.id} style={s.alert} accessibilityRole="alert">
          <Bell size={16} color={ACCENT} />
          <Text style={{ flex: 1, color: p.ink }}>
            <Text style={{ fontWeight: '600' }}>{a.reminder.title}</Text>
            {a.late ? ' had a reminder while Calendar was closed' : ' starts'}{' '}
            {a.reminder.allDay
              ? ''
              : `at ${wallIn(a.reminder.startsAt, cal.viewZone).slice(11, 16)}`}
          </Text>
          <Btn text="Open" press={() => setScreen({ kind: 'event', id: a.reminder.eventId })} />
          <Pressable
            accessibilityLabel="Dismiss"
            hitSlop={8}
            onPress={() => cal.dismissAlert(a.id)}
          >
            <X size={16} color={p.muted} />
          </Pressable>
        </View>
      ))}
      {(cal.exampleTasks || cal.exampleContacts) && (
        <Text style={s.note}>
          {cal.exampleTasks ? 'Example tasks are shown until Offline Tasks has records. ' : ''}
          {cal.exampleContacts
            ? 'Example contacts are offered until Offline Contacts has cards; invitations to them are never sent.'
            : ''}
        </Text>
      )}
      <View style={s.row}>
        <Btn text="Day" on={mode === 'day'} press={() => setMode('day')} />
        <Btn text="Month" on={mode === 'month'} press={() => setMode('month')} />
        <View style={{ flex: 1 }} />
        <Btn press={() => void create()} text="New">
          <Plus size={16} color={p.ink} />
        </Btn>
      </View>
      <View style={s.row}>
        <Pressable accessibilityLabel="Previous" hitSlop={10} onPress={() => step(-1)}>
          <ChevronLeft size={24} color={p.ink} />
        </Pressable>
        <Btn text="Today" press={() => setDate(today(cal.viewZone))} />
        <Pressable accessibilityLabel="Next" hitSlop={10} onPress={() => step(1)}>
          <ChevronRight size={24} color={p.ink} />
        </Pressable>
        <Text style={[s.head, { flex: 1 }]} numberOfLines={1}>
          {mode === 'day'
            ? formatDate(date, false)
            : monthTitle(date)}
        </Text>
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ gap: 6 }}
      >
        {zoneChoices(cal.viewZone).map((z) => (
          <Btn
            key={z}
            text={zoneCity(z)}
            on={z === cal.viewZone}
            press={() => cal.setViewZone(z)}
          />
        ))}
      </ScrollView>
      {events.length === 0 && cal.ready && (
        <Btn
          text="Add sample events"
          press={() =>
            void cal.sample().then((id) => {
              if (id) setDate(today(cal.viewZone));
            })
          }
        />
      )}

      {!cal.ready ? (
        <Text style={s.muted}>Opening your calendar…</Text>
      ) : mode === 'day' ? (
        <DayView
          cal={cal}
          date={date}
          events={events}
          open={(id) => setScreen({ kind: 'event', id })}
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
        />
      )}

      <Text style={s.head}>Invitations</Text>
      {invites.length === 0 ? (
        <EmptyState id="calendar" compact>Invitations from other people will appear here.</EmptyState>
      ) : (
        invites.map((i) => (
          <Pressable
            key={i.eventId}
            accessibilityRole="button"
            onPress={() => setScreen({ kind: 'invite', id: i.eventId })}
            style={({ pressed }) => [s.panel, { opacity: pressed ? 0.7 : 1 }]}
          >
            <Text style={[s.itemTitle, i.cancelled && s.struck]}>{i.title}</Text>
            <Text style={s.muted}>{whenLabel(i.when, cal.viewZone).primary}</Text>
            <Text style={s.muted}>
              {i.cancelled
                ? 'Cancelled by the organizer'
                : i.reply
                  ? rsvpLabel(i.reply.status)
                  : 'Waiting for your reply'}
            </Text>
          </Pressable>
        ))
      )}
      {events.some((e) => e.cancelled) && <Text style={s.head}>Cancelled</Text>}
      {events
        .filter((e) => e.cancelled)
        .map((e) => (
          <Pressable
            key={e.id}
            accessibilityRole="button"
            onPress={() => setScreen({ kind: 'event', id: e.id })}
            style={({ pressed }) => [s.panel, { opacity: pressed ? 0.7 : 1 }]}
          >
            <Text style={[s.itemTitle, s.struck]}>{e.title}</Text>
            <Text style={s.muted}>{whenLabel(e.when, cal.viewZone).primary}</Text>
          </Pressable>
        ))}
      <Text style={s.head}>Reminders on this {deviceNoun}</Text>
      {cal.reminders.length === 0 ? (
        <Text style={s.muted}>No upcoming reminders.</Text>
      ) : (
        cal.reminders.slice(0, 5).map((r) => (
          <Text key={r.key} style={s.muted}>
            {r.title}: {wallIn(r.fireAt, cal.viewZone).replace('T', ' ')}
          </Text>
        ))
      )}
      <Text style={s.small}>Reminders show while Calendar is open on this {deviceNoun}.</Text>
    </ScrollView>
  );
}

function TaskChip({ t, zone }: { t: TaskEntry; zone: string }) {
  const clock = dueClock(t, zone);
  return (
    <View style={[s.task, t.source === 'example' && { borderColor: '#9ab0c9' }]}>
      <Text style={[{ color: TASK, fontSize: 13 }, t.complete && s.struck]}>
        {t.complete ? '☑' : '☐'} {clock ? clock + ' ' : ''}
        {t.title}
      </Text>
    </View>
  );
}

function DayView({
  cal,
  date,
  events,
  open,
}: {
  cal: CalendarState;
  date: DateStr;
  events: CalendarEvent[];
  open: (id: string) => void;
}) {
  const zone = cal.viewZone;
  const { allDay, timed } = useMemo(() => dayLayout(events, date, zone), [events, date, zone]);
  const tasks = useMemo(() => tasksOn(cal.tasks, date, zone), [cal.tasks, date, zone]);
  const [width, setWidth] = useState(300);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  const lanesWidth = width - 52;
  return (
    <View style={s.panel}>
      <View style={[s.row, { flexWrap: 'wrap' }]}>
        {allDay.map((ev) => (
          <Pressable
            key={ev.id}
            accessibilityRole="button"
            onPress={() => open(ev.id)}
            style={s.chip}
          >
            <Text style={{ color: p.ink, fontSize: 13 }}>{ev.title}</Text>
          </Pressable>
        ))}
        {tasks.map((t) => (
          <TaskChip key={t.id} t={t} zone={zone} />
        ))}
        {!allDay.length && !tasks.length && <Text style={s.small}>Nothing all day</Text>}
      </View>
      <ScrollView style={{ height: 520 }} nestedScrollEnabled contentOffset={{ x: 0, y: 7 * HOUR }}>
        <View style={{ height: 24 * HOUR }} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
          {Array.from({ length: 24 }, (_, h) => (
            <View key={h} style={[s.hour, { top: h * HOUR }]}>
              <Text style={s.hourText}>{h ? hourLabel(h) : ''}</Text>
            </View>
          ))}
          {today(zone, now) === date && (
            <View style={[s.now, { top: (wallMinutes(wallIn(now, zone)) / 60) * HOUR }]} />
          )}
          {timed.map((item) => {
            const ev = item.event;
            const label = whenLabel(ev.when, zone);
            return (
              <Pressable
                key={ev.id}
                accessibilityRole="button"
                accessibilityLabel={`${ev.title}, ${label.primary}`}
                onPress={() => open(ev.id)}
                style={[
                  s.block,
                  {
                    top: (item.top / 60) * HOUR,
                    height: Math.max(((item.bottom - item.top) / 60) * HOUR - 2, 20),
                    left: 50 + (item.lane / item.lanes) * lanesWidth,
                    width: lanesWidth / item.lanes - 4,
                  },
                ]}
              >
                <Text style={{ fontWeight: '600', color: p.ink, fontSize: 13 }} numberOfLines={1}>
                  {ev.title}
                </Text>
                <Text style={s.small} numberOfLines={1}>
                  {label.primary.split(', ').slice(1).join(', ')}
                  {!ev.when.allDay && ev.when.zone !== zone ? ` · ${zoneCity(ev.when.zone)}` : ''}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </ScrollView>
    </View>
  );
}

function MonthView({
  cal,
  date,
  events,
  open,
}: {
  cal: CalendarState;
  date: DateStr;
  events: CalendarEvent[];
  open: (d: DateStr) => void;
}) {
  const zone = cal.viewZone;
  const weeks = useMemo(() => monthGrid(date), [date]);
  const byDay = useMemo(() => monthEvents(events, weeks.flat(), zone), [events, weeks, zone]);
  const now = today(zone);
  return (
    <View style={s.panel}>
      <View style={s.week}>
        {['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d, i) => (
          <Text key={i} style={[s.cell, s.small, { textAlign: 'center' }]}>
            {d}
          </Text>
        ))}
      </View>
      {weeks.map((week) => (
        <View key={week[0]} style={s.week}>
          {week.map((d) => {
            const list = byDay.get(d) ?? [];
            const tasks = tasksOn(cal.tasks, d, zone).length;
            return (
              <Pressable
                key={d}
                accessibilityRole="button"
                accessibilityLabel={`${formatDate(d)}, ${list.length} events`}
                onPress={() => open(d)}
                style={[s.cell, s.monthCell]}
              >
                <Text
                  style={[
                    s.num,
                    monthOf(d) !== monthOf(date) && { color: '#a3b0ad' },
                    d === now && { backgroundColor: ACCENT, color: 'white' },
                  ]}
                >
                  {+d.slice(8)}
                </Text>
                {list.slice(0, 2).map((ev) => (
                  <Text key={ev.id} style={s.mini} numberOfLines={1}>
                    {ev.when.allDay ? '' : startLabel(ev.when, zone) + ' '}
                    {ev.title}
                  </Text>
                ))}
                {list.length > 2 && <Text style={s.mini}>+{list.length - 2}</Text>}
                {tasks > 0 && <View style={s.dot} />}
              </Pressable>
            );
          })}
        </View>
      ))}
    </View>
  );
}

function EventScreen({
  w,
  cal,
  ev,
  back,
}: {
  w: Workspace;
  cal: CalendarState;
  ev: CalendarEvent;
  back: () => void;
}) {
  const zone = cal.viewZone;
  const [title, setTitle] = useState<string | null>(null);
  const [location, setLocation] = useState<string | null>(null);
  const [form, setForm] = useState<WhenForm | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [notes, setNotes] = useState<{ base: string; draft: string } | null>(null);
  const [picking, setPicking] = useState(false);
  const label = whenLabel(ev.when, zone);
  const reminder = cal.reminders.find((r) => r.eventId === ev.id);
  const f = form ?? formFromWhen(ev.when);
  const examples = useMemo(
    () => (cal.exampleContacts ? contactChoices(cal.contacts) : []),
    [cal.exampleContacts, cal.contacts],
  );

  // Pending text is saved when the app leaves the foreground.
  const pending = useRef({ title, location, notes });
  pending.current = { title, location, notes };
  const commit = useCallback(async () => {
    const { title: t, location: l, notes: n } = pending.current;
    if (t !== null) await cal.update(ev.id, { title: t });
    if (l !== null) await cal.update(ev.id, { location: l });
    if (n && n.draft !== n.base) await cal.notes(ev.id, n.base, n.draft);
    setTitle(null);
    setLocation(null);
    setNotes(null);
  }, [cal, ev.id]);
  useEffect(() => {
    const sub = AppState.addEventListener('change', (v) => {
      if (v !== 'active') void commit();
    });
    return () => sub.remove();
  }, [commit]);

  if (picking)
    return (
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
    );

  const saveWhen = async () => {
    const next = whenFromForm(f, zone);
    if (typeof next === 'string') return setProblem(next);
    setProblem(null);
    if (await cal.update(ev.id, { when: next })) setForm(null);
  };
  const setField = (patch: Partial<WhenForm>) => setForm({ ...f, ...patch });

  return (
    <ScrollView
      style={s.page}
      contentContainerStyle={s.content}
      keyboardShouldPersistTaps="handled"
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Back"
        onPress={() => void commit().then(back)}
        style={s.row}
        hitSlop={8}
      >
        <ChevronLeft size={22} color={p.ink} />
        <Text style={s.buttonText}>Calendar</Text>
      </Pressable>
      <TextInput
        style={[s.input, { fontSize: 22, fontWeight: '600' }]}
        accessibilityLabel="Title"
        value={title ?? ev.title}
        onChangeText={setTitle}
        onEndEditing={() => void commit()}
      />
      {ev.cancelled && <Text style={s.banner}>This event is cancelled.</Text>}
      <View style={s.panel}>
        <Text style={s.itemTitle}>{label.primary}</Text>
        {label.secondary && <Text style={s.muted}>{label.secondary}</Text>}
        <Text style={s.muted}>
          {reminder
            ? `Reminder on this ${deviceNoun} at ${wallIn(reminder.fireAt, zone).replace('T', ' ')}`
            : ev.reminder < 0
              ? 'No reminder'
              : 'Reminder time has passed'}
        </Text>
        <Text style={s.small}>Move</Text>
        <View style={[s.row, { flexWrap: 'wrap' }]}>
          {NUDGES.map((n) => (
            <Btn
              key={n.label}
              text={n.label}
              press={() => {
                setForm(null);
                void cal.update(ev.id, { when: shiftWhen(ev.when, n.minutes) });
              }}
            />
          ))}
        </View>
      </View>

      <View style={s.panel}>
        <View style={s.row}>
          <Text style={[s.buttonText, { flex: 1 }]}>All day</Text>
          <Switch
            value={f.allDay}
            onValueChange={(v) => setField({ allDay: v, zone: f.zone || zone })}
          />
        </View>
        <Field
          label={f.allDay ? 'First day (YYYY-MM-DD)' : 'Date (YYYY-MM-DD)'}
          picker="date"
          value={f.date}
          set={(v) => setField({ date: v })}
        />
        {f.allDay ? (
          <Field label="Last day" picker="date" value={f.lastDate} set={(v) => setField({ lastDate: v })} />
        ) : (
          <>
            <View style={s.row}>
              <View style={{ flex: 1 }}>
                <Field label="Starts (HH:MM)" picker="time" value={f.start} set={(v) => setField({ start: v })} />
              </View>
              <View style={{ flex: 1 }}>
                <Field label="Ends" picker="time" value={f.end} set={(v) => setField({ end: v })} />
              </View>
            </View>
            <Text style={s.small}>Time zone</Text>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ gap: 6 }}
            >
              {zoneChoices(f.zone, zone).map((z) => (
                <Btn
                  key={z}
                  text={zoneCity(z)}
                  on={(f.zone || zone) === z}
                  press={() => setField({ zone: z })}
                />
              ))}
            </ScrollView>
          </>
        )}
        {problem && <Text style={s.error}>{problem}</Text>}
        {form && (
          <View style={s.row}>
            <Btn text="Save time" on press={() => void saveWhen()} />
            <Btn
              text="Discard"
              press={() => {
                setForm(null);
                setProblem(null);
              }}
            />
          </View>
        )}
      </View>

      <Field
        label="Location"
        value={location ?? ev.location}
        set={setLocation}
        done={() => void commit()}
      />
      <Text style={s.small}>Reminder</Text>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ gap: 6 }}
      >
        {[...new Set([...REMINDER_CHOICES, ev.reminder])]
          .sort((a, b) => a - b)
          .map((m) => (
            <Btn
              key={m}
              text={reminderLabel(m)}
              on={m === ev.reminder}
              press={() => void cal.update(ev.id, { reminder: m })}
            />
          ))}
      </ScrollView>
      <Text style={s.small}>Notes</Text>
      <TextInput
        style={[s.input, { minHeight: 80, textAlignVertical: 'top' }]}
        multiline
        accessibilityLabel="Notes"
        value={notes?.draft ?? ev.notes}
        onFocus={() => setNotes((n) => n ?? { base: ev.notes, draft: ev.notes })}
        onChangeText={(v) => setNotes({ base: notes?.base ?? ev.notes, draft: v })}
        onEndEditing={() => void commit()}
      />
      {notes && notes.base !== ev.notes && (
        <Text style={s.banner} onPress={() => setNotes(null)}>
          The notes changed on another device. Tap to show the latest.
        </Text>
      )}

      <Text style={s.head}>Guests</Text>
      {ev.attendees.length === 0 && <Text style={s.muted}>No guests yet.</Text>}
      {ev.attendees.map((a) => {
        const r = ev.responses[a.address];
        const name = cal.contacts.find((c) => c.id === a.contactId)?.displayName ?? a.name;
        const twin = ev.attendees.filter((x) => x.name === a.name).length > 1;
        return (
          <View key={a.address} style={[s.panel, s.row]}>
            <View style={{ flex: 1 }}>
              <Text style={s.itemTitle}>
                {name}
                {twin || a.example ? (
                  <Text style={s.small}>
                    {' '}
                    {a.example ? 'Example contact' : shortAddress(a.address)}
                  </Text>
                ) : null}
              </Text>
              <Text
                style={[
                  s.small,
                  {
                    color:
                      r?.status === 'accepted'
                        ? '#168060'
                        : r?.status === 'declined'
                          ? '#a3261b'
                          : p.muted,
                  },
                ]}
              >
                {rsvpLabel(r?.status ?? 'pending')}
                {ev.delivery[a.address] ? ` · ${ev.delivery[a.address].state}` : ''}
              </Text>
            </View>
            <Pressable
              accessibilityLabel={`Remove ${name}`}
              hitSlop={8}
              onPress={() => void cal.removeGuest(ev.id, a.address)}
            >
              <X size={18} color={p.muted} />
            </Pressable>
          </View>
        );
      })}
      {cal.exampleContacts ? (
        <View style={[s.row, { flexWrap: 'wrap' }]}>
          {examples
            .filter((c) => c.invitable && !ev.attendees.some((a) => a.address === c.address))
            .map((c) => (
              <Btn
                key={c.key}
                text={`+ ${c.label} (example)`}
                press={() =>
                  void cal.addGuest(ev.id, {
                    address: c.address,
                    name: c.displayName,
                    contactId: c.id,
                    example: true,
                  })
                }
              />
            ))}
        </View>
      ) : (
        <Btn text="Add guest" press={() => setPicking(true)}>
          <Plus size={16} color={p.ink} />
        </Btn>
      )}
      {ev.attendees.length > 0 && (
        <Btn
          text={Object.keys(ev.delivery).length ? 'Send update to guests' : 'Send invitations'}
          on
          press={() => void cal.invite(ev.id)}
        />
      )}
      {ev.cancelled ? (
        <Btn text="Restore event" press={() => void cal.update(ev.id, { cancelled: false })} />
      ) : (
        <Btn text="Cancel event" danger press={() => void cal.update(ev.id, { cancelled: true })} />
      )}
    </ScrollView>
  );
}

function Field({
  label,
  value,
  set,
  done,
  picker,
}: {
  label: string;
  value: string;
  set: (v: string) => void;
  done?: () => void;
  /** Adds a native compact picker beside the typed field, which stays as the fallback. */
  picker?: 'date' | 'time';
}) {
  const input = (
    <TextInput
      style={[s.input, picker && { flex: 1 }]}
      value={value}
      onChangeText={set}
      onEndEditing={done}
      autoCapitalize="none"
      autoCorrect={false}
      accessibilityLabel={label}
    />
  );
  return (
    <View style={{ gap: 4 }}>
      <Text style={s.small}>{label}</Text>
      {picker ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          {input}
          <WallPicker mode={picker} label={'Pick ' + label} value={value} set={set} />
        </View>
      ) : (
        input
      )}
    </View>
  );
}

function InviteScreen({ cal, inv, back }: { cal: CalendarState; inv: Invite; back: () => void }) {
  const label = whenLabel(inv.when, cal.viewZone);
  const from = cal.contacts.find((c) => c.addresses.some((a) => a.address === inv.organizer));
  return (
    <ScrollView style={s.page} contentContainerStyle={s.content}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Back"
        onPress={back}
        style={s.row}
        hitSlop={8}
      >
        <ChevronLeft size={22} color={p.ink} />
        <Text style={s.buttonText}>Calendar</Text>
      </Pressable>
      <Text style={[s.title, { fontSize: 26 }, inv.cancelled && s.struck]}>{inv.title}</Text>
      <Text style={s.muted}>
        Invitation from {from ? from.displayName : shortAddress(inv.organizer)}
      </Text>
      {inv.cancelled && <Text style={s.banner}>The organizer cancelled this event.</Text>}
      <View style={s.panel}>
        <Text style={s.itemTitle}>{label.primary}</Text>
        {label.secondary && <Text style={s.muted}>{label.secondary}</Text>}
        {!!inv.location && <Text style={s.muted}>{inv.location}</Text>}
      </View>
      <View style={s.row}>
        {RSVP.map((st) => (
          <Btn
            key={st}
            text={rsvpLabel(st)}
            on={inv.reply?.status === st}
            press={() => void cal.respond(inv.eventId, st)}
          />
        ))}
      </View>
      <Text style={s.muted}>
        {inv.reply
          ? `You replied: ${rsvpLabel(inv.reply.status)}.`
          : 'The organizer sees your reply when their device receives it.'}
      </Text>
    </ScrollView>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: p.paper },
  content: { padding: 18, gap: 12, paddingBottom: 48 },
  title: { fontWeight: '700', color: p.ink, fontSize: 32, letterSpacing: -1 },
  head: { fontWeight: '600', fontSize: 19, color: p.ink },
  itemTitle: { fontWeight: '600', fontSize: 16, color: p.ink },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  muted: { color: p.muted, fontSize: 14 },
  small: { color: p.muted, fontSize: 12 },
  error: { color: '#b3261e', fontSize: 13 },
  struck: { textDecorationLine: 'line-through' },
  note: {
    backgroundColor: '#eef4fb',
    color: '#234a72',
    padding: 10,
    borderRadius: 10,
    fontSize: 13,
    overflow: 'hidden',
  },
  panel: {
    backgroundColor: 'white',
    padding: 12,
    borderRadius: 16,
    gap: 8,
    borderColor: p.rule,
    borderWidth: 1,
  },
  banner: {
    backgroundColor: '#fff4d6',
    color: '#5c4300',
    padding: 10,
    borderRadius: 10,
    overflow: 'hidden',
    fontSize: 13,
  },
  alert: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: SOFT,
    borderRadius: 12,
    padding: 10,
  },
  button: {
    justifyContent: 'center',
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 99,
    borderWidth: 1,
    borderColor: p.rule,
    backgroundColor: 'white',
  },
  buttonOn: { backgroundColor: ACCENT, borderColor: ACCENT },
  buttonText: { color: p.ink, fontWeight: '500' },
  input: {
    color: p.ink,
    fontSize: 16,
    padding: 10,
    borderWidth: 1,
    borderRadius: 12,
    borderColor: p.rule,
    backgroundColor: 'white',
  },
  chip: { backgroundColor: SOFT, borderRadius: 99, paddingHorizontal: 10, paddingVertical: 4 },
  task: {
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: TASK,
    borderRadius: 99,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  hour: {
    position: 'absolute',
    left: 0,
    right: 0,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: p.rule,
  },
  hourText: {
    position: 'absolute',
    top: -8,
    left: 2,
    fontSize: 11,
    color: p.muted,
    backgroundColor: 'white',
  },
  now: { position: 'absolute', left: 48, right: 0, borderTopWidth: 2, borderColor: ACCENT },
  block: {
    position: 'absolute',
    backgroundColor: SOFT,
    borderLeftWidth: 4,
    borderColor: ACCENT,
    borderRadius: 8,
    paddingHorizontal: 6,
    paddingVertical: 2,
    overflow: 'hidden',
  },
  week: { flexDirection: 'row' },
  cell: { flex: 1 },
  monthCell: {
    minHeight: 64,
    padding: 2,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: p.rule,
    gap: 1,
  },
  num: {
    fontSize: 12,
    fontWeight: '600',
    color: p.ink,
    width: 22,
    height: 22,
    lineHeight: 22,
    textAlign: 'center',
    borderRadius: 11,
    overflow: 'hidden',
  },
  mini: { fontSize: 10, color: p.ink },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: TASK },
});
