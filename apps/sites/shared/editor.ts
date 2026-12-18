import {
  applyTextEdit,
  hasDoc,
  textEdit,
  type EngineEvent,
  type Workspace,
} from '@suite/workspace';
import { C, MAX_BODY } from './schema';

// Editing one page body. Each change is applied to the collaborative text
// right away as one delete and insert, so concurrent edits on another device
// merge at character level. Writes run one at a time; flushes follow on a
// short throttle and once more on close. When a remote change lands between
// two local writes, the local edit is rebased onto it instead of undoing it.

export type BodyState = {
  text: string;
  save: 'saved' | 'saving' | 'error';
  tooLong: boolean;
  version: number;
};

const cps = (s: string) => Array.from(s);

/**
 * `mine` and `theirs` both changed `base`. Returns `theirs` with `mine`'s edit
 * applied: shifted when the edits touch different places, and as an insert
 * after theirs when they overlap (nothing typed is lost).
 */
export function rebase(base: string, mine: string, theirs: string) {
  if (mine === base) return theirs;
  if (theirs === base) return mine;
  const m = textEdit(base, mine);
  const t = textEdit(base, theirs);
  const out = cps(theirs);
  const tInsert = cps(t.insert).length;
  if (m.start + m.remove <= t.start) out.splice(m.start, m.remove, m.insert);
  else if (m.start >= t.start + t.remove)
    out.splice(m.start + tInsert - t.remove, m.remove, m.insert);
  else out.splice(t.start + tInsert, 0, m.insert);
  return out.join('');
}

export class BodyEditor {
  private base = '';
  private state: BodyState = { text: '', save: 'saved', tooLong: false, version: 0 };
  private listeners = new Set<() => void>();
  private queue: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private off?: () => void;
  private closed = false;
  ready = false;

  constructor(
    readonly w: Workspace,
    readonly space: string,
    readonly doc: string,
    private flushMs = 500,
  ) {}

  getState = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private set(changes: Partial<BodyState>) {
    this.state = { ...this.state, ...changes, version: this.state.version + 1 };
    if (!this.closed) this.listeners.forEach((fn) => fn());
  }

  private stored() {
    return hasDoc(this.w.data, this.space, this.doc).then((has) =>
      has ? this.w.data.textValue(this.space, this.doc, C.body) : '',
    );
  }
  private run(task: () => Promise<void>) {
    this.queue = this.queue.then(task).catch(() => {
      this.set({ save: 'error' });
      this.w.report('Could not save the page. Your text is still here.');
    });
    return this.queue;
  }

  async open() {
    this.off = this.w.onEvent((e: EngineEvent) => {
      if (e.space_id === this.space && e.doc_id === this.doc && e.type === 'data_changed')
        void this.run(() => this.pull());
    });
    await this.run(async () => {
      this.base = await this.stored();
      this.ready = true;
      this.set({ text: this.base });
    });
  }

  /** The user typed. Returns false (and keeps the old text) when the page would be too long. */
  change(next: string) {
    if (next.length > MAX_BODY && next.length > this.state.text.length) {
      this.set({ tooLong: true });
      return false;
    }
    this.set({ text: next, tooLong: false, save: 'saving' });
    void this.run(() => this.push());
    return true;
  }

  private async push() {
    const want = this.state.text;
    if (want === this.base) return;
    if (await applyTextEdit(this.w.data, this.space, this.doc, C.body, this.base, want)) {
      this.base = want;
    } else {
      // Another device's edit arrived first: apply ours on top of it.
      const theirs = await this.stored();
      const merged = rebase(this.base, want, theirs);
      if (!(await applyTextEdit(this.w.data, this.space, this.doc, C.body, theirs, merged))) return;
      this.base = merged;
      this.set({ text: this.state.text === want ? merged : rebase(want, this.state.text, merged) });
    }
    this.schedule();
  }

  private async pull() {
    const theirs = await this.stored();
    if (theirs === this.base) return;
    const mine = this.state.text;
    const merged = rebase(this.base, mine, theirs);
    this.base = theirs;
    this.set({ text: merged });
    if (merged !== theirs) await this.push();
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), this.flushMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** Writes pending edits and flushes them to the document now. */
  async flush() {
    clearTimeout(this.timer);
    await this.run(async () => {
      await this.push();
      clearTimeout(this.timer);
      await this.w.data.flush(this.space, this.doc);
      if (this.state.text === this.base) this.set({ save: 'saved' });
    });
  }

  async close() {
    this.off?.();
    await this.flush();
    this.closed = true;
  }
}
