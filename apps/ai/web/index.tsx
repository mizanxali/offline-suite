import { AppTitle } from '@suite/ui/web';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CircleAlert,
  ClipboardList,
  Copy,
  FileText,
  ListChecks,
  MessageCircleQuestion,
  Search,
  Sparkles,
  StickyNote,
  Trash2,
  X,
} from 'lucide-react';
import type { AppProps, Workspace } from '@suite/workspace';
import { short } from '@suite/ui';
import {
  MAX_QUESTION,
  MAX_TEXT_BYTES,
  byteLength,
  kinds,
  relativeTime,
  seconds,
  type Job,
  type Kind,
} from '../shared/schema';
import { problem } from '../shared/jobs';
import { holdSelection, sourceKindOf, takeSelection, type Selection, type Source } from '../shared/sources';
import { sourceChanged, stateLabel, useAI, type Where } from '../shared/useAI';
import { startWorker, type Model } from '../shared/worker';
import './ai.css';

// Browser testing without a Mac: `?ai=echo` runs a worker in this tab while AI
// is open, answering with the first lines of the text. Not a model.
const echo: Model = {
  label: 'Echo test worker (not AI)',
  status: async () => ({ available: true, reason: '' }),
  async generate(_instructions, prompt) {
    await new Promise((r) => setTimeout(r, 1200));
    const body = /"""\n([\s\S]*?)\n"""/.exec(prompt)?.[1] ?? prompt;
    return body.split('\n').filter((l) => l.trim()).slice(0, 3).map((l) => '- ' + l.trim().slice(0, 100)).join('\n');
  },
};
const echoMode = () =>
  typeof location !== 'undefined' && new URLSearchParams(location.search).get('ai') === 'echo';

type Picked =
  | { from: 'source'; source: Source }
  | { from: 'handoff'; selection: Selection; title: string }
  | { from: 'paste' };

const kindIcon = { summarize: Sparkles, actions: ListChecks, ask: MessageCircleQuestion } as const;

export default function AIApp({ workspace }: AppProps) {
  const ai = useAI(workspace);
  useEffect(() => {
    if (!echoMode() || (window as { webkit?: unknown }).webkit) return;
    const worker = startWorker(workspace, echo);
    return () => worker.stop();
  }, [workspace]);
  if (!ai.space)
    return (
      <div className="ai">
        <AppTitle id="ai" />
        <div className="ai-empty">
          <p>AI keeps requests and answers in your personal workspace so your linked devices share them.</p>
          <p>
            To use another device’s workspace, open Devices and join it first. Two separately created
            workspaces cannot be merged later.
          </p>
          <button
            className="primary"
            onClick={() => workspace.create().catch(() => workspace.report('Could not create a workspace.'))}
          >
            Create workspace
          </button>
        </div>
      </div>
    );
  return <Main w={workspace} ai={ai} />;
}

function Main({ w, ai }: { w: Workspace; ai: ReturnType<typeof useAI> }) {
  const [picked, setPicked] = useState<Picked | null>(null);
  const [query, setQuery] = useState('');
  const [pasted, setPasted] = useState('');
  const [range, setRange] = useState<[number, number]>([0, 0]);
  const [kind, setKind] = useState<Kind>('summarize');
  const [question, setQuestion] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const sources = ai.sources;

  // Keep and Docs hand off an explicit selection. A host can hold one for AI
  // while it is closed (holdSelection); while AI is open it arrives directly.
  useEffect(() => {
    const take = (s: Selection | null) => {
      if (!s) return;
      setPicked({ from: 'handoff', selection: s, title: '' });
      setRange([0, 0]);
      setError('');
    };
    take(takeSelection());
    return w.onIntegration((e) => {
      holdSelection(e);
      take(takeSelection());
    });
  }, [w]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (sources ?? []).filter(
      (s) => !q || s.title.toLowerCase().includes(q) || s.text.toLowerCase().includes(q),
    );
  }, [sources, query]);

  // The text shown for selection, and what a request sends.
  const shown =
    picked?.from === 'source'
      ? picked.source.text
      : picked?.from === 'handoff'
        ? picked.selection.text
        : pasted;
  const handoffTitle =
    picked?.from === 'handoff'
      ? sources?.find((s) => s.id === picked.selection.sourceId)?.title ?? 'Shared selection'
      : '';
  const selected = range[1] > range[0] ? shown.slice(range[0], range[1]) : '';
  const text = selected || shown;
  const size = byteLength(text);
  const draft = {
    kind,
    text,
    question,
    source: picked?.from === 'source' ? picked.source.kind : picked?.from === 'handoff' ? sourceKindOf(picked.selection.sourceId) : ('text' as const),
    sourceId: picked?.from === 'source' ? picked.source.id : picked?.from === 'handoff' ? picked.selection.sourceId : '',
    title: picked?.from === 'source' ? picked.source.title : handoffTitle,
    revision: picked?.from === 'source' ? picked.source.revision : picked?.from === 'handoff' ? picked.selection.revision : '',
  };
  const invalid = picked ? problem(draft) : 'Choose a note or document first.';

  const trackSelection = () => {
    const el = area.current;
    if (el) setRange([el.selectionStart, el.selectionEnd]);
  };
  const choose = (p: Picked) => {
    setPicked(p);
    setRange([0, 0]);
    setError('');
  };
  const send = async () => {
    if (busy) return;
    if (invalid) return setError(invalid);
    setBusy(true);
    const bad = await ai.ask(draft);
    setBusy(false);
    setError(bad ?? '');
    if (!bad) {
      setQuestion('');
      if (picked?.from === 'paste') setPasted('');
    }
  };

  return (
    <div className="ai">
      <div className="ai-head">
        <AppTitle id="ai" />
        <WhereBadge where={ai.where} />
      </div>
      <div className="ai-grid">
        <section className="ai-compose" aria-label="New request">
          <div className="ai-tabs" role="tablist">
            <button
              role="tab"
              aria-selected={picked?.from !== 'paste'}
              className={picked?.from !== 'paste' ? 'active' : ''}
              onClick={() => picked?.from === 'paste' && setPicked(null)}
            >
              Notes and docs
            </button>
            <button
              role="tab"
              aria-selected={picked?.from === 'paste'}
              className={picked?.from === 'paste' ? 'active' : ''}
              onClick={() => choose({ from: 'paste' })}
            >
              Paste text
            </button>
          </div>

          {picked?.from === 'paste' ? (
            <textarea
              ref={area}
              className="ai-text"
              aria-label="Text to send"
              placeholder="Paste or type the text you want help with."
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              onSelect={trackSelection}
            />
          ) : picked ? (
            <div className="ai-source">
              <div className="ai-source-head">
                {picked.from === 'source' ? (
                  <SourceIcon kind={picked.source.kind} />
                ) : (
                  <SourceIcon kind={sourceKindOf(picked.selection.sourceId)} />
                )}
                <strong>{picked.from === 'source' ? picked.source.title : handoffTitle}</strong>
                {picked.from === 'handoff' && <small>Selection shared from {appName(picked.selection.sourceId)}</small>}
                <button className="plain" aria-label="Choose another" title="Choose another" onClick={() => setPicked(null)}>
                  <X size={16} />
                </button>
              </div>
              {picked.from === 'source' && picked.source.missing > 0 && (
                <p className="ai-note">
                  {picked.source.missing} part{picked.source.missing > 1 ? 's' : ''} of this document
                  {picked.source.missing > 1 ? ' have' : ' has'} not arrived on this device yet.
                </p>
              )}
              <textarea
                ref={area}
                readOnly
                className="ai-text"
                aria-label="Source text. Select part of it to send only that part."
                value={shown}
                onSelect={trackSelection}
                onMouseUp={trackSelection}
                onKeyUp={trackSelection}
              />
            </div>
          ) : (
            <div className="ai-picker">
              <label className="ai-search app-search">
                <Search size={16} />
                <input
                  type="search"
                  placeholder="Search notes and docs"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
              <ul>
                {sources === null && <li className="ai-muted">Loading…</li>}
                {sources?.length === 0 && (
                  <li className="ai-muted">No notes or documents yet. Write one in Keep or Docs, or paste text.</li>
                )}
                {!!sources?.length && !visible.length && (
                  <li className="ai-muted" role="status">No matching notes or documents.</li>
                )}
                {visible.map((s) => (
                  <li key={s.id}>
                    <button onClick={() => choose({ from: 'source', source: s })}>
                      <SourceIcon kind={s.kind} />
                      <span>
                        <strong>{s.title}</strong>
                        <small>{s.text.trim().slice(0, 120) || 'Empty'}</small>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {picked && (
            <>
              <p className="ai-meta">
                {selected ? 'Sending your selection' : picked.from === 'paste' ? 'Sending all of it' : 'Sending the whole text. Select part of it to send less.'}
                <span className={size > MAX_TEXT_BYTES ? 'over' : ''}>
                  {(size / 1024).toFixed(1)} of {MAX_TEXT_BYTES / 1024} KB
                </span>
              </p>
              <div className="ai-kinds" role="radiogroup" aria-label="What to do">
                {(Object.keys(kinds) as Kind[]).map((k) => {
                  const Icon = kindIcon[k];
                  return (
                    <button
                      key={k}
                      role="radio"
                      aria-checked={kind === k}
                      className={kind === k ? 'active' : ''}
                      onClick={() => setKind(k)}
                    >
                      <Icon size={16} /> {kinds[k].label}
                    </button>
                  );
                })}
              </div>
              {kind === 'ask' && (
                <input
                  aria-label="Question"
                  placeholder="Ask a question about this text"
                  maxLength={MAX_QUESTION}
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && send()}
                />
              )}
              <div className="ai-row">
                {error && (
                  <small className="ai-error" role="alert">
                    <CircleAlert size={14} /> {error}
                  </small>
                )}
                <button className="primary" disabled={busy || !!invalid} title={invalid ?? undefined} onClick={send}>
                  {busy ? 'Saving…' : ai.where.state === 'here' ? kinds[kind].label : kinds[kind].label + ' on Mac'}
                </button>
              </div>
            </>
          )}
        </section>

        <section className="ai-answers" aria-label="Requests and answers">
          <h2>Answers</h2>
          {!ai.loaded && <p className="ai-muted">Loading…</p>}
          {ai.loaded && !ai.jobs.length && (
            <p className="ai-muted">
              Choose a note, then ask for a summary. Requests and answers sync to your other devices.
            </p>
          )}
          {ai.jobs.map((job) => (
            <JobCard
              key={job.doc + job.request!.job}
              job={job}
              me={ai.snap.address}
              where={ai.where}
              changed={sourceChanged(job, ai.revisions)}
              onCancel={() => ai.stop(job)}
              onRemove={() => ai.remove(job)}
            />
          ))}
        </section>
      </div>
    </div>
  );
}

const appName = (sourceId: string) =>
  sourceId.startsWith('keep.') ? 'Keep' : sourceId.startsWith('docs.') ? 'Docs' : 'another app';

function SourceIcon({ kind }: { kind: string }) {
  return kind === 'keep' ? (
    <StickyNote size={16} className="ai-icon" aria-label="Keep note" />
  ) : kind === 'docs' ? (
    <FileText size={16} className="ai-icon" aria-label="Document" />
  ) : (
    <ClipboardList size={16} className="ai-icon" aria-label="Pasted text" />
  );
}

function WhereBadge({ where }: { where: Where }) {
  return (
    <p className={'ai-where ' + where.state} role="status">
      <span className="dot" aria-hidden /> {where.text}
    </p>
  );
}

function JobCard({
  job,
  me,
  where,
  changed,
  onCancel,
  onRemove,
}: {
  job: Job;
  me: string;
  where: Where;
  changed: boolean | null;
  onCancel: () => void;
  onRemove: () => void;
}) {
  const r = job.request!;
  const res = job.result;
  const [copied, setCopied] = useState(false);
  const Icon = kindIcon[r.kind];
  const waiting = job.state === 'queued' || job.state === 'running';
  const ranOn = res?.worker ? (res.worker === me ? 'this device' : 'Mac ' + short(res.worker)) : '';
  const copy = async () => {
    if (!res?.output) return;
    try {
      await navigator.clipboard.writeText(res.output);
    } catch {
      const t = document.createElement('textarea');
      t.value = res.output;
      document.body.append(t);
      t.select();
      document.execCommand('copy');
      t.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <article className={'ai-card ' + job.state}>
      <div className="ai-card-head">
        <Icon size={16} className="ai-icon" />
        <strong>{kinds[r.kind].verb}</strong>
        <span className="ai-muted">· {r.title || (r.source === 'text' ? 'Pasted text' : 'Untitled')}</span>
        <span className={'ai-chip ' + job.state}>{stateLabel(job, where)}</span>
      </div>
      {r.kind === 'ask' && <p className="ai-question">“{r.question}”</p>}
      {job.state === 'done' && <div className="ai-output">{res!.output}</div>}
      {job.state === 'failed' && (
        <p className="ai-error">
          <CircleAlert size={14} /> {res!.error}
        </p>
      )}
      {job.state === 'running' && <div className="ai-progress" aria-hidden />}
      {changed && (
        <p className="ai-note">
          The {appName(r.sourceId) === 'Keep' ? 'note' : 'document'} changed after this request. The
          answer is about the earlier version.
        </p>
      )}
      <div className="ai-card-foot">
        <small className="ai-muted">
          {relativeTime(r.created)}
          {r.from && r.from !== me ? ' · asked on ' + short(r.from) : ''}
          {ranOn && ' · ran on ' + ranOn + (res?.model ? ' · ' + res.model : '')}
          {res && seconds(res) && ' · ' + seconds(res)}
        </small>
        <details>
          <summary>Text sent</summary>
          <p>{r.text}</p>
        </details>
        <span className="ai-actions">
          {job.state === 'done' && (
            <button className="plain" onClick={copy} title="Copy answer">
              <Copy size={15} /> {copied ? 'Copied' : 'Copy'}
            </button>
          )}
          {waiting ? (
            <button className="plain" onClick={onCancel}>
              <X size={15} /> Cancel
            </button>
          ) : (
            <button className="plain" onClick={onRemove} title="Remove the request and its answer from every device">
              <Trash2 size={15} /> Remove
            </button>
          )}
        </span>
      </div>
    </article>
  );
}
