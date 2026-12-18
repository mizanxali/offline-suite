import { AppTitle } from '@suite/ui/web';
import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ClipboardList, Plus, Trash2, X } from 'lucide-react';
import type { AppProps, Workspace } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';
import {
  createForm,
  describeSubmission,
  draftOf,
  draftProblems,
  newQuestion,
  publishForm,
  readForm,
  sampleSurvey,
  summarize,
  type DraftQuestion,
  type FormDraft,
  type QuestionSummary,
} from '../shared/forms';
import { displayTitle, KINDS, LIMITS, type Form, type Kind } from '../shared/schema';
import { syncLabel, useFill, useForms, useSubmissions, when, type FormsState } from '../shared/useForms';
import './forms.css';

type Tab = 'build' | 'fill' | 'results';

export default function FormsApp({ workspace, onClose }: AppProps) {
  const { space } = useWorkspace(workspace);
  if (!space)
    return (
      <div className="forms">
        <AppTitle id="forms" />
        <div className="forms-card forms-narrow">
          <p>Forms and their responses live in your personal workspace, so your linked devices share them.</p>
          <p>
            To use another device’s workspace, open Devices and join it first. Two separately created
            workspaces cannot be merged later.
          </p>
          <div className="forms-row">
            <button
              className="primary"
              onClick={() => workspace.create().catch(() => workspace.report('Could not create a workspace.'))}
            >
              Create workspace on this device
            </button>
            <button onClick={onClose}>Back</button>
          </div>
        </div>
      </div>
    );
  return <Studio key={space} w={workspace} space={space} />;
}

function Studio({ w, space }: { w: Workspace; space: string }) {
  const forms = useForms(w, space);
  const state = useWorkspace(w);
  const [open, setOpen] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('results');
  // A new form stays a local draft until it is published as version 1.
  const [drafting, setDrafting] = useState(false);
  const form = forms.get(open);

  useEffect(() => {
    if (!forms.ready) return;
    if (!open || !forms.get(open)) setOpen(forms.forms[0]?.doc ?? null);
  }, [forms, open]);
  const created = async (doc: string, then: Tab = 'fill') => {
    await forms.refresh(doc);
    setOpen(doc);
    setTab(then);
    setDrafting(false);
  };

  const create = async (draft: FormDraft, then: Tab) => {
    try {
      await created(await createForm(w.data, space, draft), then);
    } catch {
      w.report('Could not create the form.');
    }
  };

  return (
    <div className="forms">
      <div className="forms-head">
        <AppTitle id="forms" />
        <small role="status">{syncLabel(state)}</small>
      </div>
      <div className="forms-layout">
        <aside aria-label="Forms">
          <button
            className="primary"
            disabled={drafting}
            onClick={() => setDrafting(true)}
          >
            <Plus size={16} /> New form
          </button>
          <button onClick={() => create(sampleSurvey(), 'fill')}>Add sample survey</button>
          <nav>
            {forms.forms.map((f) => (
              <button
                key={f.doc}
                className="forms-item"
                aria-current={!drafting && f.doc === open}
                onClick={() => (setOpen(f.doc), setDrafting(false))}
              >
                <span className="forms-item-title">{displayTitle(f)}</span>
                <small>
                  v{f.version} · {plural(forms.countFor(f.id), 'response')}
                </small>
              </button>
            ))}
          </nav>
          {forms.ready && !forms.forms.length && (
            <p className="forms-muted">No forms yet. Start one, or add the sample survey to try it.</p>
          )}
        </aside>
        <section className="forms-main" aria-label="Form">
          {drafting ? (
            <>
              <div className="forms-title">
                <h2>New form</h2>
                <span className="forms-badge">Not published</span>
              </div>
              <Builder
                w={w}
                space={space}
                form={null}
                forms={forms}
                onCreated={(doc) => void created(doc, 'fill')}
                onCancel={() => setDrafting(false)}
              />
            </>
          ) : !form ? (
            <div className="forms-empty app-empty">
              <ClipboardList size={40} />
              <p>{forms.ready ? 'Create a form to collect responses from your devices.' : 'Loading…'}</p>
            </div>
          ) : (
            <>
              <div className="forms-title">
                <h2>{displayTitle(form)}</h2>
                <span className="forms-badge">Version {form.version}</span>
              </div>
              <div className="forms-tabs" role="tablist">
                {(['build', 'fill', 'results'] as const).map((t) => (
                  <button
                    key={t}
                    role="tab"
                    aria-selected={tab === t}
                    className={tab === t ? 'active' : ''}
                    onClick={() => setTab(t)}
                  >
                    {t === 'build'
                      ? 'Questions'
                      : t === 'fill'
                        ? 'Fill in'
                        : `Responses (${forms.countFor(form.id)})`}
                  </button>
                ))}
              </div>
              {tab === 'build' && <Builder key={form.doc} w={w} space={space} form={form} forms={forms} />}
              {tab === 'fill' && <Fill key={form.doc} w={w} space={space} form={form} />}
              {tab === 'results' && <Results form={form} forms={forms} />}
            </>
          )}
        </section>
      </div>
    </div>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ---- Builder -----------------------------------------------------------------

function Builder({
  w,
  space,
  form,
  forms,
  onCreated,
  onCancel,
}: {
  w: Workspace;
  space: string;
  /** Null for a new form that is not published yet. */
  form: Form | null;
  forms: FormsState;
  onCreated?: (doc: string) => void;
  onCancel?: () => void;
}) {
  // `base` is the form as it was when editing began. Publishing writes only
  // the difference, so edits another device made meanwhile survive.
  const [base, setBase] = useState(form);
  const [blank] = useState<FormDraft>(() => ({
    title: '',
    description: '',
    questions: [newQuestion('choice')],
  }));
  const baseDraft = useMemo(() => (base ? draftOf(base) : blank), [base, blank]);
  const [draft, setDraft] = useState(baseDraft);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  const [saved, setSaved] = useState<string | null>(null);
  const dirty = !same(draft, baseDraft);
  const questionsChanged = !same(draft.questions, baseDraft.questions);
  const remote =
    !!form && !!base && dirty && (form.version !== base.version || !same(draftOf(form), baseDraft));

  // Follow the stored form only while nothing here is unpublished.
  useEffect(() => {
    if (form && !dirty) {
      setBase(form);
      setDraft(draftOf(form));
    }
  }, [form]); // eslint-disable-line react-hooks/exhaustive-deps

  const update = (fn: (d: FormDraft) => FormDraft) => {
    setDraft((d) => fn(structuredClone(d)));
    setProblems([]);
    setSaved(null);
  };
  const setQ = (i: number, fn: (q: DraftQuestion) => void) =>
    update((d) => {
      fn(d.questions[i]);
      return d;
    });
  const move = (i: number, delta: number) =>
    update((d) => {
      const [q] = d.questions.splice(i, 1);
      d.questions.splice(i + delta, 0, q);
      return d;
    });

  const publish = async () => {
    const p = draftProblems(draft);
    if (p.length) return setProblems(p);
    setBusy(true);
    try {
      if (!base) {
        onCreated?.(await createForm(w.data, space, draft));
        return;
      }
      const r = await publishForm(w.data, space, base, draft);
      const fresh = (await readForm(w.data, space, base.doc)) ?? base;
      await forms.refresh(base.doc);
      setBase(fresh);
      setDraft(draftOf(fresh));
      setSaved(r.questionsChanged ? `Published version ${r.version}.` : 'Saved.');
    } catch (e) {
      w.report(e instanceof Error && /type/.test(e.message) ? e.message : 'Could not publish the form.');
    } finally {
      setBusy(false);
    }
  };

  const responses = base ? forms.countFor(base.id) : 0;
  const version = base?.version ?? 0;
  return (
    <div className="forms-builder">
      {remote && (
        <p className="forms-note">
          This form changed on another device. Publishing keeps their changes to anything you have not
          edited here.{' '}
          <button onClick={() => form && (setBase(form), setDraft(draftOf(form)))}>Discard mine and reload</button>
        </p>
      )}
      <div className="forms-card">
        <input
          className="forms-big"
          aria-label="Form title"
          placeholder="Untitled form"
          maxLength={LIMITS.title}
          value={draft.title}
          onChange={(e) => update((d) => ({ ...d, title: e.target.value }))}
        />
        <textarea
          aria-label="Description"
          placeholder="Description (optional)"
          rows={2}
          maxLength={LIMITS.text}
          value={draft.description}
          onChange={(e) => update((d) => ({ ...d, description: e.target.value }))}
        />
      </div>
      {draft.questions.map((q, i) => {
        const published = !!base?.kinds[q.id];
        return (
          <div className="forms-card forms-question" key={q.id}>
            <div className="forms-row">
              <strong>Question {i + 1}</strong>
              <select
                aria-label="Question type"
                value={q.kind}
                disabled={published}
                title={published ? 'A published question keeps its type. Add a new question instead.' : undefined}
                onChange={(e) =>
                  setQ(i, (x) => {
                    x.kind = e.target.value as Kind;
                    x.options = x.kind === 'short' ? [] : x.options.length ? x.options : ['Option 1'];
                  })
                }
              >
                {(Object.keys(KINDS) as Kind[]).map((k) => (
                  <option key={k} value={k}>
                    {KINDS[k]}
                  </option>
                ))}
              </select>
              <span className="forms-spacer" />
              <button className="plain" aria-label="Move up" disabled={i === 0} onClick={() => move(i, -1)}>
                <ArrowUp size={16} />
              </button>
              <button
                className="plain"
                aria-label="Move down"
                disabled={i === draft.questions.length - 1}
                onClick={() => move(i, 1)}
              >
                <ArrowDown size={16} />
              </button>
              <button
                className="plain"
                aria-label="Remove question"
                onClick={() => update((d) => ({ ...d, questions: d.questions.filter((x) => x.id !== q.id) }))}
              >
                <Trash2 size={16} />
              </button>
            </div>
            <input
              aria-label={`Question ${i + 1} title`}
              placeholder="Question"
              maxLength={LIMITS.question}
              value={q.title}
              onChange={(e) => setQ(i, (x) => void (x.title = e.target.value))}
            />
            {q.kind !== 'short' && (
              <div className="forms-options">
                {q.options.map((o, j) => (
                  <div className="forms-row" key={j}>
                    <span className={q.kind === 'choice' ? 'forms-dot' : 'forms-box'} aria-hidden />
                    <input
                      aria-label={`Option ${j + 1}`}
                      maxLength={LIMITS.option}
                      value={o}
                      onChange={(e) => setQ(i, (x) => void (x.options[j] = e.target.value))}
                    />
                    <button
                      className="plain"
                      aria-label={`Remove option ${j + 1}`}
                      onClick={() => setQ(i, (x) => void x.options.splice(j, 1))}
                    >
                      <X size={14} />
                    </button>
                  </div>
                ))}
                {q.options.length < LIMITS.options && (
                  <button
                    className="plain forms-add"
                    onClick={() => setQ(i, (x) => void x.options.push(`Option ${x.options.length + 1}`))}
                  >
                    <Plus size={14} /> Add option
                  </button>
                )}
              </div>
            )}
            {q.kind === 'short' && <div className="forms-preview-line">Short answer text</div>}
            <label className="forms-check">
              <input
                type="checkbox"
                checked={q.required}
                onChange={(e) => setQ(i, (x) => void (x.required = e.target.checked))}
              />
              Required
            </label>
          </div>
        );
      })}
      <div className="forms-row">
        {(Object.keys(KINDS) as Kind[]).map((k) => (
          <button
            key={k}
            disabled={draft.questions.length >= LIMITS.questions}
            onClick={() => update((d) => ({ ...d, questions: [...d.questions, newQuestion(k)] }))}
          >
            <Plus size={14} /> {KINDS[k]}
          </button>
        ))}
      </div>
      {problems.length > 0 && (
        <ul className="forms-problems" aria-live="assertive">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <div className="forms-bar">
        <small role="status">
          {!base
            ? 'Publishing makes version 1 available on your linked devices.'
            : (saved ??
              (questionsChanged
                ? `Unpublished question changes. ${
                    responses ? `The ${plural(responses, 'response')} so far keep version ${version}.` : ''
                  }`
                : dirty
                  ? 'Unsaved title or description.'
                  : `Version ${version} is live on your devices.`))}
        </small>
        <span className="forms-spacer" />
        {base ? (
          <button disabled={!dirty || busy} onClick={() => (setDraft(baseDraft), setProblems([]))}>
            Discard
          </button>
        ) : (
          <button disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        )}
        <button className="primary" disabled={(!dirty && !!base) || busy} onClick={publish}>
          {busy
            ? 'Publishing…'
            : !base
              ? 'Publish form'
              : questionsChanged
                ? `Publish version ${version + 1}`
                : 'Save'}
        </button>
      </div>
    </div>
  );
}

// ---- Fill in -----------------------------------------------------------------

function Fill({ w, space, form }: { w: Workspace; space: string; form: Form }) {
  const fill = useFill(w, space, form);
  if (fill.status === 'done')
    return (
      <div className="forms-card forms-narrow">
        <h3>Response recorded</h3>
        <p className="forms-muted">
          Saved on this device against version {fill.submittedVersion}. It reaches your other devices when they
          connect, and is counted once however many times it syncs.
        </p>
        <div className="forms-row">
          <button className="primary" onClick={fill.another}>
            Submit another response
          </button>
        </div>
      </div>
    );
  return (
    <div className="forms-fill">
      <div className="forms-card">
        <h3>{displayTitle(form)}</h3>
        {form.description && <p className="forms-muted">{form.description}</p>}
      </div>
      {form.questions.map((q) => {
        const v = fill.values[q.id];
        const err = fill.errors[q.id];
        return (
          <fieldset className={'forms-card' + (err ? ' forms-invalid' : '')} key={q.id}>
            <legend>
              {q.title}
              {q.required && <span className="forms-required" aria-label="required"> *</span>}
            </legend>
            {q.kind === 'short' && (
              <input
                aria-label={q.title}
                maxLength={LIMITS.text}
                placeholder="Your answer"
                value={typeof v === 'string' ? v : ''}
                onChange={(e) => fill.set(q.id, e.target.value)}
              />
            )}
            {q.kind === 'choice' &&
              q.options.map((o) => (
                <label className="forms-check" key={o}>
                  <input
                    type="radio"
                    name={q.id}
                    checked={v === o}
                    onChange={() => fill.set(q.id, o)}
                  />
                  {o}
                </label>
              ))}
            {q.kind === 'checkbox' &&
              q.options.map((o) => (
                <label className="forms-check" key={o}>
                  <input
                    type="checkbox"
                    checked={Array.isArray(v) && v.includes(o)}
                    onChange={() => fill.toggle(q.id, o)}
                  />
                  {o}
                </label>
              ))}
            {q.kind === 'choice' && typeof v === 'string' && v && !q.required && (
              <button className="plain forms-add" onClick={() => fill.set(q.id, '')}>
                Clear selection
              </button>
            )}
            {err && <p className="forms-error">{err}</p>}
          </fieldset>
        );
      })}
      <div className="forms-bar">
        <small role="status">
          {fill.status === 'failed'
            ? 'Not saved. Trying again cannot create a duplicate.'
            : Object.keys(fill.errors).length
              ? 'Some answers need attention.'
              : `Answers go to version ${form.version}.`}
        </small>
        <span className="forms-spacer" />
        <button className="primary" disabled={fill.status === 'saving' || !form.questions.length} onClick={fill.submit}>
          {fill.status === 'saving' ? 'Submitting…' : fill.status === 'failed' ? 'Try again' : 'Submit'}
        </button>
      </div>
    </div>
  );
}

// ---- Responses ---------------------------------------------------------------

function Results({ form, forms }: { form: Form; forms: FormsState }) {
  const subs = useSubmissions(forms, form);
  const summary = useMemo(() => summarize(form, subs), [form, subs]);
  const [showAll, setShowAll] = useState(false);
  if (!summary.total)
    return (
      <div className="forms-empty">
        <p>No responses yet. Fill in the form here or on your iPhone. Responses made offline arrive when the devices reconnect.</p>
      </div>
    );
  const recent = [...subs].reverse();
  return (
    <div className="forms-results">
      <div className="forms-card forms-total">
        <div>
          <strong className="forms-count">{summary.total}</strong> {summary.total === 1 ? 'response' : 'responses'}
        </div>
        <small className="forms-muted">
          {summary.versions.map((v) => `${v.count} on version ${v.version}`).join(' · ')}
        </small>
      </div>
      {summary.questions.map((q) => (
        <QuestionResult key={q.id} q={q} total={summary.total} />
      ))}
      <h3>Individual responses</h3>
      {(showAll ? recent : recent.slice(0, 10)).map((s) => (
        <details className="forms-card forms-response" key={s.submissionId}>
          <summary>
            <span>{when(s.submittedAt)}</span>
            <span className="forms-badge">
              v{s.version}
              {s.version !== form.version ? ' · earlier version' : ''}
            </span>
          </summary>
          <dl>
            {describeSubmission(form, s).map((r) => (
              <div key={r.id}>
                <dt>
                  {r.title}
                  {r.removed && <em> (removed later)</em>}
                </dt>
                <dd className={r.answer === null ? 'forms-muted' : ''}>{r.answer ?? 'No answer'}</dd>
              </div>
            ))}
          </dl>
        </details>
      ))}
      {!showAll && recent.length > 10 && <button onClick={() => setShowAll(true)}>Show all {recent.length}</button>}
    </div>
  );
}

function QuestionResult({ q, total }: { q: QuestionSummary; total: number }) {
  const max = Math.max(1, ...q.options.map((o) => o.count));
  return (
    <div className="forms-card">
      <div className="forms-row">
        <strong>{q.title}</strong>
        {q.removed && <span className="forms-badge">Removed question</span>}
        <span className="forms-spacer" />
        <small className="forms-muted">
          {q.answered} of {plural(total, 'response')} · {KINDS[q.kind]}
        </small>
      </div>
      {q.kind === 'short' ? (
        <ul className="forms-texts">
          {[...q.texts].reverse().slice(0, 8).map((t) => (
            <li key={t.submissionId}>{t.text}</li>
          ))}
          {q.texts.length > 8 && <li className="forms-muted">and {q.texts.length - 8} more below</li>}
        </ul>
      ) : (
        <div className="forms-chart" role="img" aria-label={chartLabel(q)}>
          {q.options.map((o) => (
            <div className="forms-bar-row" key={o.label}>
              <span className="forms-bar-label">
                {o.label}
                {!o.current && <em> (no longer offered)</em>}
              </span>
              <span className="forms-bar-track">
                <span className="forms-bar-fill" style={{ width: `${(o.count / max) * 100}%` }} />
              </span>
              <span className="forms-bar-value">
                {o.count}
                <small> {q.answered ? Math.round((o.count / q.answered) * 100) : 0}%</small>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const chartLabel = (q: QuestionSummary) =>
  `${q.title}: ` + q.options.map((o) => `${o.label} ${o.count}`).join(', ');
