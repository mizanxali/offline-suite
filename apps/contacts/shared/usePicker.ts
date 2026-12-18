import { useEffect, useState } from 'react';
import type { Workspace } from '@suite/workspace';
import { listContactChoices, type ContactChoice } from './export';
import { PREFIX } from './schema';

// State for the contact picker that Chat, Mail, Meet and Calendar embed
// (`web/ContactPicker.tsx`, `ios/ContactPicker.tsx`). React only. It reads the
// cards through `export.ts` and stays fresh as cards change on any device.

export function useContactChoices(
  w: Workspace,
  space: string | null,
  options: { query?: string; requireAddress?: boolean } = {},
) {
  const [choices, setChoices] = useState<ContactChoice[]>([]);
  const [ready, setReady] = useState(false);
  const { query = '', requireAddress = false } = options;
  useEffect(() => {
    if (!space) {
      setChoices([]);
      setReady(true);
      return;
    }
    let alive = true;
    let version = 0;
    const load = async () => {
      const n = ++version;
      try {
        const list = await listContactChoices(w.data, space, { query, requireAddress });
        if (alive && n === version) {
          setChoices(list);
          setReady(true);
        }
      } catch {
        if (alive) w.report('Could not read contacts.');
      }
    };
    const off = w.onEvent((e) => {
      if (
        e.space_id === space &&
        typeof e.doc_id === 'string' &&
        e.doc_id.startsWith(PREFIX) &&
        (e.type === 'data_changed' || e.type === 'data_doc_removed')
      )
        void load();
    });
    void load();
    return () => {
      alive = false;
      off();
    };
  }, [w, space, query, requireAddress]);
  return { choices, ready };
}
