import { FileText } from 'lucide-react';
import { AppTitle } from '@suite/ui/web';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AppProps, Workspace } from '@suite/workspace';
import { palette as p, useWorkspace } from '@suite/ui';
import { connection, saveLabel, useDocSession, useDocuments } from '../shared/hooks';
import { displayTitle } from '../shared/store';
import { fromUtf16, toUtf16 } from '../shared/text';
import { UNTITLED } from '../shared/schema';

const css = `
.docs{display:grid;grid-template-columns:240px minmax(0,1fr);gap:24px;margin-top:16px;color:${p.ink}}
.docs .app-title{grid-column:1/-1}
.docs aside{display:flex;flex-direction:column;gap:6px}
.docs aside button.doc{justify-content:flex-start;text-align:left;border-color:transparent;background:transparent;font-weight:500;padding:8px 10px}
.docs aside button.doc:hover{background:#eff4fc}
.docs aside button.doc[aria-current=true]{background:#dfecff;color:#13498f}
.docs aside .primary{background:#205ebb}
.docs aside .primary:hover{background:#18488f}
.docs aside button.doc span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.docs .editor{display:flex;flex-direction:column;gap:10px;min-width:0}
.docs .title{font-size:24px;font-weight:650;border:none;border-bottom:1px solid transparent;background:transparent;padding:4px 0;outline:none}
.docs .title:focus{border-bottom-color:#205ebb}
.docs textarea.body{min-height:60vh;resize:vertical;font:16px/1.6 ui-serif,Georgia,serif;padding:clamp(20px,4vw,54px);box-shadow:0 4px 18px #193b5010;border:1px solid ${p.rule};border-radius:12px;background:white;white-space:pre-wrap}
.docs .status{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;font-size:13px;color:${p.muted}}
.docs .docs-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#b9bdc4;margin-right:6px;vertical-align:1px}
.docs .docs-dot.docs-on{background:#1f9d63}
.docs .docs-actions{display:flex;gap:8px;align-items:center;margin-left:auto}
.docs .note{padding:8px 12px;border-radius:10px;background:#fff6e0;font-size:13px}
@media (max-width:760px){.docs{grid-template-columns:minmax(0,1fr)}.docs aside{max-height:30vh;overflow:auto}.docs textarea.body{min-height:50vh}}
`;

export default function Docs({ workspace, onClose }: AppProps) {
  const { space } = useWorkspace(workspace);
  if (!space)
    return (
      <div style={{ display: 'grid', gap: 12, marginTop: 16, maxWidth: 460 }}>
        <AppTitle id="docs" />
        <p>Documents live in your workspace so your devices can share them. Set one up first.</p>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            className="primary"
            onClick={() =>
              workspace.create().catch(() => workspace.report('Could not create a workspace.'))
            }
          >
            Create workspace
          </button>
          <button onClick={onClose}>Back</button>
        </div>
      </div>
    );
  return <Library w={workspace} space={space} key={space} />;
}

function Library({ w, space }: { w: Workspace; space: string }) {
  const { docs, create } = useDocuments(w, space);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    if (docs && !open && docs.length) setOpen(docs[0].id);
    if (docs && open && !docs.some((d) => d.id === open)) setOpen(docs[0]?.id ?? null);
  }, [docs, open]);
  return (
    <div className="docs">
      <style>{css}</style>
      <AppTitle id="docs" />
      <aside aria-label="Documents">
        <button
          className="primary"
          onClick={async () => {
            const id = await create();
            if (id) setOpen(id);
          }}
        >
          New document
        </button>
        {docs === null && <small>Loading…</small>}
        {docs?.length === 0 && <small>No documents yet.</small>}
        {docs?.map((d) => (
          <button
            key={d.id}
            className="doc"
            aria-current={d.id === open}
            onClick={() => setOpen(d.id)}
          >
            <span>{displayTitle(d.title)}</span>
          </button>
        ))}
      </aside>
      {open ? (
        <Editor w={w} space={space} id={open} key={open} />
      ) : (
        <div className="docs-start app-empty">
          <FileText size={36} />
          <p>Create a document to start writing.</p>
        </div>
      )}
    </div>
  );
}

function Editor({ w, space, id }: { w: Workspace; space: string; id: string }) {
  const { session, state } = useDocSession(w, space, id);
  const snapshot = useWorkspace(w);
  const link = connection(snapshot);
  const area = useRef<HTMLTextAreaElement>(null);
  const [sent, setSent] = useState(false);

  // The live selection, read right before a remote change is merged into the view.
  useEffect(() => {
    if (!session) return;
    session.selectionSource = () => {
      const el = area.current;
      if (!el || el.value !== session.getState().text) return null;
      return { start: fromUtf16(el.value, el.selectionStart), end: fromUtf16(el.value, el.selectionEnd) };
    };
    const flush = () => void session.flush();
    const hidden = () => document.visibilityState === 'hidden' && flush();
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', flush);
    return () => {
      session.selectionSource = undefined;
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', flush);
    };
  }, [session]);

  // Apply text that changed outside this field (load or another device) and restore the caret.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el || !session || el.value === state.text) return;
    const focused = document.activeElement === el;
    el.value = state.text;
    if (focused) {
      const { start, end } = session.selectionUtf16();
      el.setSelectionRange(start, end);
    }
  }, [session, state.version, state.text]);

  const ready = state.phase === 'ready' && !!session;
  const report = () => {
    const el = area.current;
    if (el && session) session.inputUtf16(el.value, el.selectionStart, el.selectionEnd);
  };
  return (
    <section className="editor" aria-label="Editor">
      <input
        className="title"
        aria-label="Title"
        placeholder={UNTITLED}
        value={state.title}
        disabled={!ready}
        maxLength={200}
        onChange={(e) => session?.setTitle(e.target.value)}
        onBlur={() => void session?.flush()}
      />
      <div className="status" role="status">
        <span title={link.detail}>
          <span className={'docs-dot' + (link.live ? ' docs-on' : '')} />
          {link.label}
        </span>
        <span>{saveLabel(state)}</span>
        {state.waiting > 0 && (
          <span>
            Waiting for {state.waiting} {state.waiting === 1 ? 'section' : 'sections'} from another
            device
          </span>
        )}
        <div className="docs-actions">
          <button
            disabled={!ready || state.selection.start === state.selection.end}
            title="Share the selected text with AI on this device"
            onClick={() => {
              const event = session?.selectionForAI();
              if (!event) return;
              w.publish(event);
              setSent(true);
              setTimeout(() => setSent(false), 2000);
            }}
          >
            {sent ? 'Selection shared' : 'Ask AI about selection'}
          </button>
          <button
            disabled={!ready}
            onClick={() => {
              if (confirm('Move this document to the trash on all your devices?'))
                void session?.setTrashed(true);
            }}
          >
            Move to trash
          </button>
        </div>
      </div>
      {state.phase === 'missing' && (
        <p className="note">This document has not arrived on this device yet.</p>
      )}
      {state.phase === 'removed' && <p className="note">This document was removed.</p>}
      {state.warning && <p className="note">{state.warning}</p>}
      <textarea
        ref={area}
        className="body"
        aria-label="Document text"
        placeholder={ready ? 'Start writing' : 'Opening…'}
        spellCheck
        disabled={!ready}
        defaultValue=""
        onInput={report}
        onSelect={(e) =>
          session?.selectUtf16(e.currentTarget.selectionStart, e.currentTarget.selectionEnd)
        }
        onCompositionStart={() => session?.pause()}
        onCompositionEnd={() => {
          report();
          session?.resume();
        }}
        onBlur={() => void session?.flush()}
      />
    </section>
  );
}
