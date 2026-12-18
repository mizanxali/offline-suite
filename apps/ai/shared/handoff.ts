import type { Integration } from '@suite/contracts';

// Hand-off holder for `ai.selection`. The shell mounts one app at a time, so
// Keep and Docs publish while AI is closed. The web, Mac and iPhone shells call
// `holdSelection` from their `onIntegration` listener and open AI, which takes
// the held selection when it mounts. In-process only. Kept apart from
// `sources.ts` so the shells can import it without Keep's and Docs' readers.

export type Selection = Extract<Integration, { type: 'ai.selection' }>;

const slot = globalThis as { __suiteAiSelection?: Selection | null };

/** Holds an `ai.selection` with nonempty text for AI's next mount. Returns whether it was held. */
export function holdSelection(event: Integration) {
  if (event.type !== 'ai.selection' || typeof event.text !== 'string' || !event.text.trim())
    return false;
  slot.__suiteAiSelection = event;
  return true;
}

/** The held selection, once. */
export function takeSelection(): Selection | null {
  const held = slot.__suiteAiSelection ?? null;
  slot.__suiteAiSelection = null;
  return held;
}
