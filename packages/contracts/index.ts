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
      id: string;
      title: string;
      due: string | null;
      zone: string;
      complete: boolean;
    }
  | { v: 1; type: 'contacts.selected'; id: string; displayName: string; address: string }
  | { v: 1; type: 'asset.selected'; asset: Asset }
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
export function documentId(app: AppId, kind: string, id: string) {
  const name = [app, kind, id].join('.');
  if (!kind || !id || !/^[a-zA-Z0-9_.-]{1,128}$/.test(name)) throw Error('Invalid document name');
  return name;
}
