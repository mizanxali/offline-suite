import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Workspace } from '@suite/workspace';
import {
  FORM_PREFIX,
  RESPONSE_PREFIX,
  bySubmission,
  readStoredResponse,
  readStoredResponses,
  toSubmission,
  type StoredResponse,
} from './export';
import {
  AnswerError,
  listForms,
  newSubmissionId,
  readForm,
  submitAndPublish,
  type Values,
} from './forms';
import type { Form } from './schema';

// React state shared by the web and iPhone screens. Uses only React, so it
// runs under React DOM and React Native alike.

function edit<T>(prev: ReadonlyMap<string, T>, doc: string, v: T | null) {
  const next = new Map(prev);
  if (v) next.set(doc, v);
  else next.delete(doc);
  return next;
}

/** Every form and response this device holds, kept fresh from `data_changed`. */
export function useForms(w: Workspace, space: string) {
  const [forms, setForms] = useState<ReadonlyMap<string, Form>>(new Map());
  const [responses, setResponses] = useState<ReadonlyMap<string, StoredResponse>>(new Map());
  const [ready, setReady] = useState(false);
  const alive = useRef(true);

  const putForm = useCallback((doc: string, v: Form | null) => {
    if (alive.current) setForms((prev) => edit(prev, doc, v));
  }, []);
  const putResponse = useCallback((doc: string, v: StoredResponse | null) => {
    if (alive.current) setResponses((prev) => edit(prev, doc, v));
  }, []);

  const refresh = useCallback(
    async (doc: string) => {
      if (doc.startsWith(FORM_PREFIX)) putForm(doc, await readForm(w.data, space, doc));
      else if (doc.startsWith(RESPONSE_PREFIX))
        putResponse(doc, await readStoredResponse(w.data, space, doc));
    },
    [w, space, putForm, putResponse],
  );

  useEffect(() => {
    alive.current = true;
    const load = async () => {
      try {
        const [f, r] = await Promise.all([listForms(w.data, space), readStoredResponses(w.data, space)]);
        if (!alive.current) return;
        setForms(new Map(f.map((form) => [form.doc, form])));
        setResponses(new Map(r.map((x) => [RESPONSE_PREFIX + x.submissionId, x])));
        setReady(true);
      } catch {
        if (alive.current) w.report('Could not read your forms.');
      }
    };
    const off = w.onEvent((e) => {
      if (e.space_id !== space || typeof e.doc_id !== 'string' || !e.doc_id.startsWith('forms.')) return;
      if (e.type === 'data_changed') void refresh(e.doc_id).catch(() => undefined);
      else if (e.type === 'data_doc_removed') {
        putForm(e.doc_id, null);
        putResponse(e.doc_id, null);
      }
    });
    void load();
    return () => {
      alive.current = false;
      off();
    };
  }, [w, space, refresh, putForm, putResponse]);

  const list = useMemo(
    () =>
      [...forms.values()].sort(
        (a, b) => b.created - a.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      ),
    [forms],
  );
  const all = useMemo(() => [...responses.values()], [responses]);
  const submissionsFor = useCallback(
    (form: Form) =>
      all
        .filter((r) => r.formId === form.id)
        .sort(bySubmission)
        .map((r) => toSubmission(r, form.kinds)),
    [all],
  );
  const countFor = useCallback((formId: string) => all.filter((r) => r.formId === formId).length, [all]);
  return {
    forms: list,
    get: (doc: string | null) => (doc ? forms.get(doc) ?? null : null),
    ready,
    refresh,
    submissionsFor,
    countFor,
  };
}
export type FormsState = ReturnType<typeof useForms>;

/** Responses to one form, decoded and in submission order. */
export function useSubmissions(forms: FormsState, form: Form | null) {
  const { submissionsFor } = forms;
  return useMemo(() => (form ? submissionsFor(form) : []), [form, submissionsFor]);
}

export type FillStatus = 'idle' | 'saving' | 'done' | 'failed';

/**
 * State for filling in one form. The submission ID is chosen once and kept
 * for every retry, so a submit that is retried, double-tapped or replayed
 * still produces a single response. A new ID is chosen only for "Submit
 * another response". Key the component by form ID.
 */
export function useFill(w: Workspace, space: string, form: Form) {
  const [values, setValues] = useState<Values>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<FillStatus>('idle');
  const [submissionId, setSubmissionId] = useState(newSubmissionId);
  const [submittedVersion, setSubmittedVersion] = useState<number | null>(null);
  const busy = useRef(false);

  const set = useCallback((id: string, value: string) => {
    setValues((v) => ({ ...v, [id]: value }));
    setErrors((e) => {
      if (!e[id]) return e;
      const { [id]: _, ...rest } = e;
      return rest;
    });
  }, []);
  const toggle = useCallback(
    (id: string, option: string) => {
      setValues((v) => {
        const cur = Array.isArray(v[id]) ? (v[id] as string[]) : [];
        return { ...v, [id]: cur.includes(option) ? cur.filter((o) => o !== option) : [...cur, option] };
      });
      setErrors((e) => {
        if (!e[id]) return e;
        const { [id]: _, ...rest } = e;
        return rest;
      });
    },
    [],
  );

  const submit = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setStatus('saving');
    try {
      const { submission } = await submitAndPublish(w, space, form, values, submissionId);
      setSubmittedVersion(submission.version);
      setErrors({});
      setStatus('done');
    } catch (e) {
      if (e instanceof AnswerError) {
        setErrors(e.errors);
        setStatus('idle');
      } else {
        // Keep the same submission ID, so trying again cannot add a second response.
        setStatus('failed');
        w.report('Could not save your response. Try again.');
      }
    } finally {
      busy.current = false;
    }
  }, [w, space, form, values, submissionId]);

  const another = useCallback(() => {
    setValues({});
    setErrors({});
    setSubmittedVersion(null);
    setSubmissionId(newSubmissionId());
    setStatus('idle');
  }, []);

  return { values, errors, status, submissionId, submittedVersion, set, toggle, submit, another };
}

/** Plain-language sync state for the header. */
export function syncLabel(s: { address: string; devices: string[]; nearby: string[] }) {
  const others = s.devices.filter((d) => d !== s.address);
  const near = others.filter((d) => s.nearby.includes(d)).length;
  if (!others.length) return 'Saved on this device';
  if (near) return near === 1 ? 'Syncing with 1 device' : `Syncing with ${near} devices`;
  return 'Offline · responses sync when your devices reconnect';
}

export function when(iso: string) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
