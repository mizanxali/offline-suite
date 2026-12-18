import DateTimePicker from '@react-native-community/datetimepicker';

// A native compact picker for a wall-clock date ('YYYY-MM-DD') or time
// ('HH:MM'). It is pinned to UTC and maps the numbers through Date.UTC, so it
// edits the digits only: no conversion to the device's zone and no daylight-
// saving gaps. The zone stays with the record. Renders nothing for a value it
// cannot read, so a typed field next to it remains the fallback.
// Also used by Calendar's iPhone event form.

const pad = (n: number) => String(n).padStart(2, '0');

function toDate(mode: 'date' | 'time', value: string) {
  if (mode === 'date') {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (!m) return null;
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? d : null;
  }
  const m = /^(\d{2}):(\d{2})$/.exec(value.trim());
  if (!m || +m[1] > 23 || +m[2] > 59) return null;
  return new Date(Date.UTC(2000, 0, 1, +m[1], +m[2]));
}

const fromDate = (mode: 'date' | 'time', d: Date) =>
  mode === 'date'
    ? `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
    : `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;

export default function WallPicker({
  mode,
  value,
  set,
  label,
}: {
  mode: 'date' | 'time';
  value: string;
  set: (value: string) => void;
  label: string;
}) {
  const date = toDate(mode, value);
  if (!date) return null;
  return (
    <DateTimePicker
      value={date}
      mode={mode}
      display="compact"
      timeZoneName="UTC"
      accessibilityLabel={label}
      onChange={(e, picked) => {
        if (e.type !== 'set' || !picked) return;
        const next = fromDate(mode, picked);
        if (next !== value) set(next);
      }}
    />
  );
}
