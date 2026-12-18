export const apps = [
  ['keep', 'Keep', 'Notes and checklists', '#ad6a00'],
  ['tasks', 'Tasks', 'Lists and due dates', '#1966c6'],
  ['chat', 'Chat', 'Direct and group messages', '#168060'],
  ['contacts', 'Contacts', 'People and addresses', '#6356c1'],
  ['calendar', 'Calendar', 'Events and reminders', '#d05246'],
  ['forms', 'Forms', 'Surveys and responses', '#864db8'],
  ['docs', 'Docs', 'Collaborative writing', '#236cd4'],
  ['drive', 'Drive', 'Files and folders', '#168269'],
  ['photos', 'Photos', 'Photos and albums', '#d44f67'],
  ['sheets', 'Sheets', 'Tables and charts', '#148059'],
  ['slides', 'Slides', 'Presentations and remote', '#b56d05'],
  ['canvas', 'Canvas', 'Whiteboards and sketches', '#c45028'],
  ['mail', 'Mail', 'Letters and drafts', '#ce4948'],
  ['sites', 'Sites', 'Local sites and wikis', '#506bc1'],
  ['maps', 'Maps', 'Saved places and routes', '#217c81'],
  ['meet', 'Meet', 'Video and audio calls', '#007e73'],
  ['ai', 'AI', 'Local conversations', '#8057bb'],
] as const;
export type AppId = (typeof apps)[number][0];
/**
 * A file in the shared content-hash cache: SHA-256 `hash` (lowercase hex),
 * byte length, MIME type, display name (text only, never a path) and a linked
 * device that holds the bytes. Fetch missing bytes with
 * `workspace.files.request(holder, hash, size)`.
 */
export type Asset = { hash: string; size: number; mime: string; name: string; holder: string };
export type Integration =
  | {
      v: 1;
      type: 'forms.response';
      formId: string;
      version: number;
      submissionId: string;
      answers: Record<string, string | string[]>;
    }
  | {
      v: 1;
      type: 'tasks.due';
      /** Task ID. The source record is `tasks.task.<id>`. */
      id: string;
      title: string;
      /**
       * `'YYYY-MM-DD'` for an all-day date, `'YYYY-MM-DDTHH:MM'` for a wall-clock
       * time in `zone` (like an iCalendar TZID), or `null` when the task has no
       * due date or was deleted. Drop the consumer's entry on `null`.
       */
      due: string | null;
      /** IANA time zone name of the due date, such as `Europe/Berlin`. */
      zone: string;
      complete: boolean;
    }
  | {
      v: 1;
      type: 'contacts.selected';
      /** Stable contact ID. Store this and `address`, never the name. */
      id: string;
      displayName: string;
      /** The peer device address the person chose on the card. */
      address: string;
      /** The card's first email address, when it has one. Display or reply-to only. */
      email?: string;
    }
  /**
   * A file handed to whichever app listens, such as Drive's or Photos' "Use in
   * another app". Transient: only a mounted listener sees it.
   */
  | { v: 1; type: 'asset.selected'; asset: Asset }
  /**
   * A request for the host to let the person choose a Drive file or a photo,
   * published by `pickAsset` from `@suite/workspace/pick`. `accept` lists MIME
   * types or patterns such as `image/*`; absent means any file. The host shows
   * a picker over the current app and answers with one `asset.picked`.
   */
  | { v: 1; type: 'asset.pick'; requestId: string; accept?: string[]; title?: string }
  /**
   * The answer to the `asset.pick` with the same `requestId`. `asset: null`
   * means cancelled. Either side may end a request with `null`: the host when
   * the person dismisses the picker, the requester when it gives up. Separate
   * from `asset.selected` so an app's hand-off inbox never treats an answer
   * addressed to one request as a new hand-off.
   */
  | { v: 1; type: 'asset.picked'; requestId: string; asset: Asset | null }
  | { v: 1; type: 'ai.selection'; sourceId: string; revision: string; text: string };
export const sampleResponse: Extract<Integration, { type: 'forms.response' }> = {
  v: 1,
  type: 'forms.response',
  formId: 'attendance',
  version: 1,
  submissionId: 'demo-1',
  answers: { attending: 'Yes' },
};
export const APP_LABEL = 'offline-g-suite';
/**
 * Message types each app wants the workspace to hold while it is closed (see
 * `workspace.onMessage`). The host registers these when the workspace opens,
 * so a device keeps them even before the app has ever been opened there.
 * List only durable packet types, never typing, hellos or heartbeats.
 */
export type InboxPolicy = { keep: string[]; maxCount?: number; maxBytes?: number };
export const inboxPolicies = {
  chat: { keep: ['chat.message', 'chat.receipt'], maxCount: 500, maxBytes: 1024 * 1024 },
  mail: { keep: ['letter', 'receipt'], maxCount: 100, maxBytes: 4 * 1024 * 1024 },
  calendar: { keep: ['invite', 'rsvp'], maxCount: 200, maxBytes: 512 * 1024 },
  contacts: { keep: ['contacts.card'], maxCount: 50, maxBytes: 256 * 1024 },
  // Rings are repeated every few seconds while a call rings, so 60 covers several calls.
  meet: { keep: ['meet.ring', 'meet.cancel'], maxCount: 60, maxBytes: 64 * 1024 },
} satisfies Partial<Record<AppId, InboxPolicy>>;
export function documentId(app: AppId, kind: string, id: string) {
  const name = [app, kind, id].join('.');
  if (!kind || !id || !/^[a-zA-Z0-9_.-]{1,128}$/.test(name)) throw Error('Invalid document name');
  return name;
}
