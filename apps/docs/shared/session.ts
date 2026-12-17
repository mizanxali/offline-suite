import { orderBetween, type Documents, type EngineEvent } from '@suite/workspace';
import type { Integration } from '@suite/contracts';
import {
  BODY,
  FLUSH_MS,
  SPLIT_DOC_BYTES,
  SPLIT_TEXT_BYTES,
  WARN_DOC_BYTES,
  docName,
  newId,
  sectionName,
  sectionPrefix,
} from './schema';
import { createSection, readStructure, renameDocument, trashDocument } from './store';
import { planSplit, resolve } from './sections';
import {
  applyEdit,
  codePoints,
  diff,
  fromUtf16,
  length,
  localEdit,
  mapRange,
  rebase,
  toUtf16,
  utf8Bytes,
  type Edit,
  type Range,
} from './text';

export type Host = {
  data: Documents;
  onEvent(fn: (event: EngineEvent) => void): () => void;
  report?(problem: string): void;
};

export type DocState = {
  phase: 'loading' | 'ready' | 'missing' | 'removed';
  /** The text shown in the editor. */
  text: string;
  /** Transient caret and selection in code points. Never stored or sent. */
  selection: Range;
  title: string;
  trashed: boolean;
  /** `saved` means flushed to this device's store. Peer receipt is not tracked. */
  save: 'saved' | 'saving' | 'error';
  /** Sections listed in the order map whose documents have not arrived yet. */
  waiting: number;
  sections: number;
  warning: string | null;
  /** Bumps whenever `text` changes. */
  version: number;
  /** The hunks of the last change that came from the store rather than this editor. */
  remote: Edit[] | null;
};

export type SessionOptions = {
  flushMs?: number;
  splitTextBytes?: number;
  splitDocBytes?: number;
  /**
   * Whether this device may restructure sections now. Splitting moves text, so
   * two devices splitting the same section while apart would duplicate it. The
   * views allow it only when no other device is linked, or when this device has
   * the lowest address among itself and the linked devices that are nearby.
   */
  canRestructure?: () => boolean;
};

type Part = { id: string; position: string; text: string };

/** A short, deterministic content revision: equal text gives an equal revision on every device. */
export function revisionOf(text: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return 'fnv1a-' + h.toString(16).padStart(8, '0') + '-' + text.length.toString(36);
}

/**
 * One open document. Owns the edit queue between a text field and the SDK.
 *
 * Every store call runs on one serial queue. `base` is the queue's model of
 * the sections and always concatenates to the text the editor showed when the
 * next queued edit was typed, so each edit can be resolved to sections
 * exactly. Before an operation is applied it is rebased over whatever the
 * store merged in the meantime (remote characters that arrived between
 * keystrokes), so a position never lands in the wrong place. Remote changes
 * reach the editor through `refresh`, which only replaces the text when no
 * local edit is in flight, and maps the selection through the change.
 */
export class DocSession {
  private state: DocState = {
    phase: 'loading',
    text: '',
    selection: { start: 0, end: 0 },
    title: '',
    trashed: false,
    save: 'saved',
    waiting: 0,
    sections: 0,
    warning: null,
    version: 0,
    remote: null,
  };
  private base: Part[] = [];
  private queue: Promise<void> = Promise.resolve();
  private seq = 0;
  private applied = 0;
  private flushed = 0;
  private dirty = new Set<string>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private titleTimer?: ReturnType<typeof setTimeout>;
  private pendingTitle: string | null = null;
  private refreshQueued = false;
  private refreshWanted = false;
  private paused = false;
  private closed = false;
  private listeners = new Set<() => void>();
  private off?: () => void;
  private readonly meta: string;
  private readonly prefix: string;
  private readonly flushMs: number;
  private readonly splitText: number;
  private readonly splitDoc: number;
  private readonly canRestructure: () => boolean;
  /** Set by a view that can read its live selection (web). Called right before a remote change is applied. */
  selectionSource?: () => Range | null;

  constructor(
    private host: Host,
    readonly space: string,
    readonly docId: string,
    options: SessionOptions = {},
  ) {
    this.meta = docName(docId);
    this.prefix = sectionPrefix(docId);
    this.flushMs = options.flushMs ?? FLUSH_MS;
    this.splitText = options.splitTextBytes ?? SPLIT_TEXT_BYTES;
    this.splitDoc = options.splitDocBytes ?? SPLIT_DOC_BYTES;
    this.canRestructure = options.canRestructure ?? (() => true);
  }

  getState = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private set(patch: Partial<DocState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((fn) => fn());
  }

  /** Load the document and start following changes. */
  open() {
    this.off ??= this.host.onEvent(this.receive);
    this.refreshWanted = true;
    return this.enqueue(() => this.refresh());
  }

  // ---- local input -------------------------------------------------------

  /**
   * The editor's whole new value and selection, in code points. Computes the
   * one edit the field made and queues it as minimal insert/delete operations.
   */
  input(after: string, selection?: Range) {
    if (this.closed || this.state.phase !== 'ready') return;
    const before = this.state.text;
    if (after === before) {
      if (selection) this.select(selection);
      return;
    }
    const edit = localEdit(before, after, selection?.end);
    const caret = edit.start + length(edit.insert);
    this.seq++;
    this.set({
      text: after,
      selection: selection ?? { start: caret, end: caret },
      save: 'saving',
      version: this.state.version + 1,
      remote: null,
    });
    void this.enqueue(() => this.applyLocal(edit));
  }

  /** Same as `input` with a UTF-16 selection, as text fields report it. */
  inputUtf16(after: string, start: number, end = start) {
    this.input(after, { start: fromUtf16(after, start), end: fromUtf16(after, end) });
  }

  select(selection: Range) {
    const { start, end } = this.state.selection;
    if (start !== selection.start || end !== selection.end) this.set({ selection });
  }
  selectUtf16(start: number, end = start) {
    const t = this.state.text;
    this.select({ start: fromUtf16(t, start), end: fromUtf16(t, end) });
  }
  selectionUtf16() {
    const t = this.state.text,
      { start, end } = this.state.selection;
    return { start: toUtf16(t, start), end: toUtf16(t, end) };
  }

  /** Hold remote changes back while an input method is composing. */
  pause() {
    this.paused = true;
  }
  resume() {
    this.paused = false;
    if (this.refreshWanted) this.requestRefresh();
  }

  setTitle(title: string) {
    if (this.closed) return;
    this.pendingTitle = title;
    this.set({ title });
    clearTimeout(this.titleTimer);
    this.titleTimer = setTimeout(() => void this.commitTitle(), this.flushMs);
  }
  private commitTitle() {
    clearTimeout(this.titleTimer);
    this.titleTimer = undefined;
    const title = this.pendingTitle;
    if (title === null) return this.queue;
    return this.enqueue(async () => {
      await renameDocument(this.host.data, this.space, this.docId, title);
      if (this.pendingTitle === title) this.pendingTitle = null;
    });
  }

  setTrashed(trashed: boolean) {
    this.set({ trashed });
    return this.enqueue(() => trashDocument(this.host.data, this.space, this.docId, trashed));
  }

  /** The explicitly selected text for the Docs → AI interface, or null without a selection. */
  selectionForAI(): Extract<Integration, { type: 'ai.selection' }> | null {
    const { start, end } = this.state.selection;
    if (start === end) return null;
    return {
      v: 1,
      type: 'ai.selection',
      sourceId: this.meta,
      revision: revisionOf(this.state.text),
      text: codePoints(this.state.text).slice(start, end).join(''),
    };
  }

  // ---- queue -------------------------------------------------------------

  private enqueue(job: () => Promise<void>) {
    const run = this.queue.then(job).catch((e: unknown) => this.fail(e));
    this.queue = run;
    return run;
  }
  private fail(e: unknown) {
    this.set({ save: 'error', warning: 'Could not save the last change. Reloading the document.' });
    this.host.report?.('Docs could not save a change.');
    console.warn('docs', e);
    // The base model may no longer match the store; take the store's text.
    this.refreshWanted = true;
    if (!this.closed) this.requestRefresh();
  }

  private async applyLocal(edit: Edit) {
    try {
      await this.applyOps(edit);
    } finally {
      this.applied++;
    }
    this.scheduleFlush();
    if (this.refreshWanted) this.requestRefresh();
  }

  private async applyOps(edit: Edit) {
    const { data } = this.host;
    let ops = resolve(edit, this.base);
    if (!ops) {
      const id = newId(8),
        position = orderBetween(null, null);
      await createSection(data, this.space, this.docId, id, position);
      this.dirty.add(this.meta);
      this.base = [{ id, position, text: '' }];
      ops = resolve(edit, this.base)!;
    }
    for (const op of ops) {
      const part = this.base.find((p) => p.id === op.id)!;
      const name = sectionName(this.docId, op.id);
      const actual = await data.textValue(this.space, name, BODY);
      let e = op.edit;
      if (actual !== part.text) {
        e = rebase(e, part.text, actual);
        this.refreshWanted = true;
      }
      if (e.remove) await data.textDelete(this.space, name, BODY, e.start, e.remove);
      if (e.insert) await data.textInsert(this.space, name, BODY, e.start, e.insert);
      part.text = applyEdit(part.text, op.edit);
      this.dirty.add(name);
      // The read and the write above are separate calls, and the engine can
      // merge a peer's change between them. Read back and correct an insertion
      // that a merge in that window pushed to the wrong place.
      const post = await data.textValue(this.space, name, BODY);
      if (post !== applyEdit(actual, e)) {
        this.refreshWanted = true;
        if (e.insert && !e.remove) await this.repairInsert(name, actual, e, post);
      }
    }
  }

  /**
   * `e` was meant for `before` but may have landed in `before` plus a change
   * merged just ahead of it. Our text sits at `e.start` in `post`; without it,
   * `post` is the text the insert really went into. Rebase the intended
   * position onto that text and move the insertion if it differs. A
   * concurrent insertion at the very same position is left as merged: either
   * order is a valid result. Bounded, since each move is itself a write.
   */
  private async repairInsert(name: string, before: string, e: Edit, post: string, tries = 3) {
    const { data } = this.host;
    for (let i = 0; i < tries; i++) {
      const cps = codePoints(post),
        n = length(e.insert);
      if (cps.slice(e.start, e.start + n).join('') !== e.insert) return;
      const into = [...cps.slice(0, e.start), ...cps.slice(e.start + n)].join('');
      const target = rebase({ start: e.start, remove: 0, insert: '' }, before, into).start;
      if (target === e.start) return;
      await data.textDelete(this.space, name, BODY, e.start, n);
      await data.textInsert(this.space, name, BODY, target, e.insert);
      post = await data.textValue(this.space, name, BODY);
      if (post === applyEdit(into, { start: target, remove: 0, insert: e.insert })) return;
      before = into;
      e = { start: target, remove: 0, insert: e.insert };
    }
  }

  private scheduleFlush() {
    if (this.flushTimer || this.closed) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.enqueue(() => this.flushDirty());
    }, this.flushMs);
  }

  private async flushDirty() {
    const names = [...this.dirty];
    const upTo = this.applied;
    this.dirty.clear();
    for (const name of names) await this.host.data.flush(this.space, name);
    this.flushed = upTo;
    if (this.flushed === this.seq && !this.dirty.size) this.set({ save: 'saved' });
    await this.maybeSplit(names);
  }

  /** Flush now, for editing stop, blur and lifecycle transitions. */
  flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    void this.commitTitle();
    return this.enqueue(() => this.flushDirty());
  }

  /** Resolves once queued work and pending flushes are done. For tests and shutdown. */
  async idle() {
    for (;;) {
      const q = this.queue;
      await q;
      if (this.flushTimer || this.titleTimer) {
        await this.flush();
        continue;
      }
      if (q === this.queue) return;
    }
  }

  async close() {
    if (this.closed) return;
    this.off?.();
    this.off = undefined;
    await this.flush();
    await this.queue;
    this.closed = true;
    clearTimeout(this.flushTimer);
    clearTimeout(this.titleTimer);
    this.listeners.clear();
  }

  // ---- remote changes ----------------------------------------------------

  private receive = (e: EngineEvent) => {
    if (e.space_id !== this.space || typeof e.doc_id !== 'string') return;
    const id = e.doc_id;
    if (id !== this.meta && !id.startsWith(this.prefix)) return;
    switch (e.type) {
      case 'data_changed':
        this.requestRefresh();
        break;
      case 'data_doc_removed':
        if (id === this.meta) this.set({ phase: 'removed' });
        else this.requestRefresh();
        break;
      case 'data_doc_size_warning':
        this.set({ warning: 'This document is getting large. Older sections may sync slowly.' });
        break;
      case 'data_doc_unsyncable':
        this.set({ warning: 'Part of this document is too large to sync. Split it into smaller documents.' });
        break;
    }
  };

  private requestRefresh() {
    this.refreshWanted = true;
    if (this.refreshQueued || this.closed) return;
    this.refreshQueued = true;
    void this.enqueue(() => this.refresh());
  }

  private async refresh() {
    this.refreshQueued = false;
    if (this.paused) return;
    this.refreshWanted = false;
    const seq = this.seq;
    const s = await readStructure(this.host.data, this.space, this.docId);
    if (seq !== this.seq || this.paused) {
      // The editor moved on while reading. Its edit is queued behind this
      // job; read again once it has been applied.
      this.refreshWanted = true;
      return;
    }
    this.base = s.sections.map(({ id, position, text }) => ({ id, position, text }));
    const next = s.sections.map((p) => p.text).join('');
    const patch: Partial<DocState> = {
      phase: s.exists ? 'ready' : this.state.phase === 'ready' ? 'removed' : 'missing',
      trashed: s.meta.trashed,
      waiting: s.sections.filter((p) => !p.held).length,
      sections: s.sections.length,
    };
    if (this.pendingTitle === null) patch.title = s.meta.title;
    const prev = this.state.text;
    if (next !== prev) {
      const hunks = diff(prev, next);
      const live = this.selectionSource?.() ?? this.state.selection;
      Object.assign(patch, {
        text: next,
        selection: mapRange(live, hunks, next),
        version: this.state.version + 1,
        remote: this.state.phase === 'loading' ? null : hunks,
      });
    }
    this.set(patch);
  }

  // ---- sections ----------------------------------------------------------

  private async maybeSplit(flushed: string[]) {
    if (this.closed || !this.canRestructure()) return;
    const { data } = this.host;
    for (let i = 0; i < this.base.length; i++) {
      const part = this.base[i];
      const name = sectionName(this.docId, part.id);
      if (!flushed.includes(name)) continue;
      const bytes = utf8Bytes(part.text);
      let big = bytes > this.splitText;
      if (!big && bytes > 256) {
        const size = await data.docSize(this.space, name);
        big = size > this.splitDoc;
        if (size > WARN_DOC_BYTES && !big)
          this.set({ warning: 'A section of this document is close to the sync limit.' });
      }
      if (!big) continue;
      // Only split from a quiet, exact state: no queued keystrokes and no unseen remote text.
      if (this.seq !== this.applied) return;
      if ((await data.textValue(this.space, name, BODY)) !== part.text) return this.requestRefresh();
      const at = planSplit(part.text);
      const next = this.base[i + 1];
      if (at === null || (next && !(part.position < next.position))) continue;
      const position = orderBetween(part.position, next?.position ?? null);
      const cps = codePoints(part.text);
      const head = cps.slice(0, at).join(''),
        tail = cps.slice(at).join('');
      const id = newId(8),
        created = sectionName(this.docId, id);
      // Copy before cutting: an interruption leaves duplicated text, never lost text.
      await createSection(data, this.space, this.docId, id, position, tail);
      await data.flush(this.space, created);
      await data.flush(this.space, this.meta);
      await data.textDelete(this.space, name, BODY, at, cps.length - at);
      await data.flush(this.space, name);
      part.text = head;
      this.base.splice(i + 1, 0, { id, position, text: tail });
      this.set({ sections: this.base.length });
      i++;
    }
  }
}

/**
 * Whether this device may split sections now (see `canRestructure`): always
 * when it has no other linked devices, otherwise only while at least one
 * linked device is nearby and this device has the lowest address among
 * itself and those nearby devices. Two devices out of contact never both
 * split, so a moved paragraph is never copied twice.
 */
export function mayRestructure(s: { address: string; devices: string[]; nearby: string[] }) {
  const others = s.devices.filter((d) => d !== s.address);
  if (!others.length) return true;
  const near = others.filter((d) => s.nearby.includes(d));
  return near.length > 0 && near.every((d) => s.address < d);
}
