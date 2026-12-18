import type { AppId, Integration } from '@suite/contracts';
import { holdSelection } from '../../apps/ai/shared/handoff';

// In-process hand-offs the shell routes between apps, shared by the web, Mac
// and iPhone shells. The shell mounts one app at a time, so an event published
// for an app that is closed would reach no one. For each such event the shell
// holds the payload where the consumer takes it on mount, then opens it.

/**
 * The app to open for `event`, after holding its payload, or null when the
 * shell has nothing to do: the consumer is already open and listening itself,
 * it is not installed in this client, or the event is not a hand-off.
 *
 * - `ai.selection` (Keep's "Send to AI", Docs' "Ask AI about selection") is
 *   held with `holdSelection`; AI shows "Selection shared from …" on mount.
 */
export function routeIntegration(
  event: Integration,
  open: AppId | null,
  installed: (app: AppId) => boolean,
): AppId | null {
  switch (event.type) {
    case 'ai.selection':
      if (open === 'ai' || !installed('ai')) return null;
      return holdSelection(event) ? 'ai' : null;
    default:
      return null;
  }
}
