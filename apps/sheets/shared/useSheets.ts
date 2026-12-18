import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Workspace } from '@suite/workspace';
import {
  inRegion,
  parseAddr,
  parseRegionDoc,
  rangeText,
  regionPrefix,
  regionRange,
  SHEET_PREFIX,
  sheetDocId,
  sheetIdOf,
} from './grid';
import { evaluateSheet } from './formula';
import {
  createSheet,
  linkForm,
  listSheets,
  readCells,
  readRegionOf,
  readSheet,
  setCell,
  setChart,
  type ChartSetting,
  type SheetMeta,
} from './store';
import { currentGen, maintainSheet, type DeviceContext } from './region';
import {
  buildTable,
  formChoices,
  FORM_PREFIX,
  loadForms,
  readForm,
  readResponse,
  removeResponse,
  RESPONSE_PREFIX,
  responseFromEvent,
  upsertResponse,
  type FormInfo,
  type FormResponse,
} from './forms';

// React state for the web and iPhone screens. React only: no DOM or React
// Native imports.

/** Runs async reads per key and applies only the newest result for each key. */
function useLatest() {
  const seq = useRef(new Map<string, number>());
  return useCallback(async <T>(key: string, read: () => Promise<T>, apply: (v: T) => void) => {
    const n = (seq.current.get(key) ?? 0) + 1;
    seq.current.set(key, n);
    const v = await read();
    if (seq.current.get(key) === n) apply(v);
  }, []);
}

/** This device and its linked devices, for region maintenance. */
export function deviceContext(w: Workspace): DeviceContext {
  const { address, devices } = w.snapshot();
  return { address, devices };
}

/**
 * Keeps every sheet's regions maintained while Sheets is open: re-homes late
 * edits from an old region generation, acknowledges the current one, removes
 * released old documents and rolls over regions with long histories (see
 * region.ts). Runs once per sheet at a time, after changes settle.
 */
function useMaintenance(w: Workspace, space: string) {
  useEffect(() => {
    let alive = true;
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const running = new Map<string, Promise<void>>();
    const again = new Set<string>();
    const run = (id: string) => {
      if (!alive) return;
      if (running.has(id)) {
        again.add(id);
        return;
      }
      const job = maintainSheet(w.data, space, id, deviceContext(w))
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          running.delete(id);
          if (again.delete(id)) schedule(id);
        });
      running.set(id, job);
    };
    const schedule = (id: string, ms = 400) => {
      clearTimeout(timers.get(id));
      timers.set(id, setTimeout(() => run(id), ms));
    };
    const off = w.onEvent((e) => {
      if (e.space_id !== space || typeof e.doc_id !== 'string' || !e.doc_id.startsWith('sheets.')) return;
      if (e.type !== 'data_changed' && e.type !== 'data_doc_removed' && e.type !== 'data_doc_unsyncable') return;
      const id = sheetIdOf(e.doc_id);
      if (id) schedule(id);
    });
    void listSheets(w.data, space)
      .then((list) => list.forEach((s, i) => schedule(s.id, 200 + 50 * i)))
      .catch(() => undefined);
    return () => {
      alive = false;
      off();
      timers.forEach((t) => clearTimeout(t));
    };
  }, [w, space]);
}

export function useSheetList(w: Workspace, space: string) {
  const [sheets, setSheets] = useState<SheetMeta[]>([]);
  const [ready, setReady] = useState(false);
  const latest = useLatest();
  const alive = useRef(true);
  useMaintenance(w, space);
  const reload = useCallback(
    () =>
      latest('list', () => listSheets(w.data, space), (list) => {
        if (!alive.current) return;
        setSheets(list);
        setReady(true);
      }).catch(() => w.report('Could not read your sheets.')),
    [w, space, latest],
  );
  useEffect(() => {
    alive.current = true;
    const off = w.onEvent((e) => {
      if (e.space_id !== space || typeof e.doc_id !== 'string') return;
      if (
        e.doc_id.startsWith(SHEET_PREFIX) &&
        (e.type === 'data_changed' || e.type === 'data_doc_removed')
      )
        void reload();
    });
    void reload();
    return () => {
      alive.current = false;
      off();
    };
  }, [w, space, reload]);
  const create = useCallback(
    async (init?: Parameters<typeof createSheet>[2]) => {
      try {
        const id = await createSheet(w.data, space, init, deviceContext(w));
        await reload();
        return id;
      } catch {
        w.report('Could not create the sheet.');
        return null;
      }
    },
    [w, space, reload],
  );
  return { sheets, ready, reload, create };
}

export function useSheet(w: Workspace, space: string, id: string) {
  const [meta, setMeta] = useState<SheetMeta | null>(null);
  const [cells, setCells] = useState<ReadonlyMap<string, string>>(new Map());
  const [ready, setReady] = useState(false);
  // Region documents whose history was too large for a device that was away
  // to catch up. Maintenance rolls such a region over; the banner stays only
  // while the stuck document is still its region's current one.
  const [stuck, setStuck] = useState<ReadonlySet<string>>(new Set());
  const latest = useLatest();
  const alive = useRef(true);
  const doc = sheetDocId(id),
    prefix = regionPrefix(id);

  const loadMeta = useCallback(
    () =>
      latest(doc, () => readSheet(w.data, space, id), (m) => {
        if (alive.current) setMeta(m);
      }),
    [w, space, id, doc, latest],
  );
  const loadRegion = useCallback(
    (region: string) =>
      latest(region.replace(/\.b$/, ''), () => readRegionOf(w.data, space, region), (found) => {
        const r = parseRegionDoc(region);
        if (!alive.current || !r) return;
        setCells((prev) => {
          const next = new Map([...prev].filter(([k]) => !inRegion(r, parseAddr(k)!)));
          for (const [k, v] of found) next.set(k, v);
          return next;
        });
      }),
    [w, space, latest],
  );

  useEffect(() => {
    alive.current = true;
    setReady(false);
    const off = w.onEvent((e) => {
      if (e.space_id !== space || typeof e.doc_id !== 'string') return;
      if (e.type === 'data_doc_unsyncable' && e.doc_id.startsWith(prefix)) {
        const region = e.doc_id;
        setStuck((prev) => (prev.has(region) ? prev : new Set(prev).add(region)));
        return;
      }
      if (e.type !== 'data_changed' && e.type !== 'data_doc_removed') return;
      if (e.doc_id === doc) void loadMeta().catch(() => undefined);
      else if (e.doc_id.startsWith(prefix)) void loadRegion(e.doc_id).catch(() => undefined);
    });
    void (async () => {
      try {
        await loadMeta();
        const all = await readCells(w.data, space, id);
        if (!alive.current) return;
        setCells(all);
        setReady(true);
      } catch {
        if (alive.current) w.report('Could not open the sheet.');
      }
    })();
    return () => {
      alive.current = false;
      off();
    };
  }, [w, space, id, doc, prefix, loadMeta, loadRegion]);

  const values = useMemo(() => evaluateSheet(cells), [cells]);

  const write = useCallback(
    async (key: string, raw: string) => {
      try {
        const region = await setCell(w.data, space, id, key, raw, deviceContext(w));
        if (region) await loadRegion(region);
        return true;
      } catch (e) {
        w.report(e instanceof Error && e.message ? e.message : 'Could not save the cell.');
        return false;
      }
    },
    [w, space, id, loadRegion],
  );
  const chart = useCallback(
    async (next: Partial<ChartSetting>) => {
      try {
        await setChart(w.data, space, id, next);
        await loadMeta();
      } catch {
        w.report('Could not save the chart.');
      }
    },
    [w, space, id, loadMeta],
  );
  const link = useCallback(
    async (formId: string | null) => {
      try {
        await linkForm(w.data, space, id, formId);
        await loadMeta();
      } catch {
        w.report('Could not link the form.');
      }
    },
    [w, space, id, loadMeta],
  );
  const unsyncable = useMemo(
    () =>
      [...stuck]
        .map((d) => parseRegionDoc(d))
        .filter((r) => r !== null)
        .filter((r) => !meta || currentGen(meta.control, r).slot === r.slot)
        .map((r) => rangeText(regionRange(r)))
        .sort(),
    [stuck, meta],
  );
  return { meta, cells, values, ready, unsyncable, write, chart, link };
}
export type SheetState = ReturnType<typeof useSheet>;

/**
 * The Form responses table: rebuilt from durable documents when mounted,
 * then updated per document on `data_changed` and on `forms.response`
 * integration events. Rows are keyed by submission ID.
 */
export function useFormTable(w: Workspace, space: string, formId: string | null) {
  const [forms, setForms] = useState<ReadonlyMap<string, FormInfo>>(new Map());
  const [responses, setResponses] = useState<ReadonlyMap<string, FormResponse>>(new Map());
  const [ready, setReady] = useState(false);
  const latest = useLatest();
  const alive = useRef(true);

  const loadForm = useCallback(
    (id: string) =>
      latest(FORM_PREFIX + id, () => readForm(w.data, space, id), (f) => {
        if (!alive.current) return;
        setForms((prev) => {
          const next = new Map(prev);
          if (f) next.set(id, f);
          else next.delete(id);
          return next;
        });
      }),
    [w, space, latest],
  );
  const loadResponse = useCallback(
    (id: string) =>
      latest(RESPONSE_PREFIX + id, () => readResponse(w.data, space, id), (r) => {
        if (!alive.current) return;
        // A document that is gone or unreadable leaves any event row in place.
        if (r) setResponses((prev) => upsertResponse(prev, r));
      }),
    [w, space, latest],
  );

  useEffect(() => {
    alive.current = true;
    setReady(false);
    const off = w.onEvent((e) => {
      if (e.space_id !== space || typeof e.doc_id !== 'string') return;
      const d = e.doc_id;
      if (e.type === 'data_doc_removed' && d.startsWith(RESPONSE_PREFIX)) {
        setResponses((prev) => removeResponse(prev, d.slice(RESPONSE_PREFIX.length)));
        return;
      }
      if (e.type !== 'data_changed' && e.type !== 'data_doc_removed') return;
      if (d.startsWith(FORM_PREFIX)) void loadForm(d.slice(FORM_PREFIX.length)).catch(() => undefined);
      else if (d.startsWith(RESPONSE_PREFIX))
        void loadResponse(d.slice(RESPONSE_PREFIX.length)).catch(() => undefined);
    });
    const offIntegration = w.onIntegration((e) => {
      const r = responseFromEvent(e);
      if (!r) return;
      setResponses((prev) => upsertResponse(prev, r));
      // The producer's document may already be here; it replaces the event row.
      void loadResponse(r.submissionId).catch(() => undefined);
      void loadForm(r.formId).catch(() => undefined);
    });
    void latest('all', () => loadForms(w.data, space), (all) => {
      if (!alive.current) return;
      setForms(all.forms);
      // Merge rather than replace, so an event that raced the load is kept.
      setResponses((prev) => {
        let next: ReadonlyMap<string, FormResponse> = all.responses;
        for (const r of prev.values())
          if (!next.has(r.submissionId)) next = upsertResponse(next, r);
        return next;
      });
      setReady(true);
    }).catch(() => {
      if (alive.current) w.report('Could not read form responses.');
    });
    return () => {
      alive.current = false;
      off();
      offIntegration();
    };
  }, [w, space, latest, loadForm, loadResponse]);

  const choices = useMemo(() => formChoices(forms, responses), [forms, responses]);
  const table = useMemo(
    () => (formId ? buildTable(formId, forms.get(formId), responses.values()) : null),
    [formId, forms, responses],
  );
  return { choices, table, ready };
}

/** Plain-language sync state for the header. */
export function syncLabel(s: { address: string; devices: string[]; nearby: string[] }) {
  const others = s.devices.filter((d) => d !== s.address);
  const near = others.filter((d) => s.nearby.includes(d)).length;
  if (!others.length) return 'Saved on this device';
  if (near) return near === 1 ? 'Syncing with 1 device' : `Syncing with ${near} devices`;
  return 'Offline · changes sync when your devices reconnect';
}
