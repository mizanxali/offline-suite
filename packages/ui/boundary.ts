import { Component, type ReactNode } from 'react';

// Catches an error thrown while rendering one app so the shell around it keeps
// working. Shared by the web, Mac and phone shells; each draws its own fallback.
// Render errors only: errors in event handlers, timers and promises are not
// caught here, so apps still report those through `workspace.report`.

export type BoundaryProps = {
  children: ReactNode;
  /** Drawn in place of the children after an error. `retry` mounts them again from scratch. */
  fallback: (error: unknown, retry: () => void) => ReactNode;
};
type State = { failed: boolean; error: unknown };

export class Boundary extends Component<BoundaryProps, State> {
  state: State = { failed: false, error: undefined };
  static getDerivedStateFromError(error: unknown): State {
    return { failed: true, error };
  }
  retry = () => this.setState({ failed: false, error: undefined });
  render() {
    return this.state.failed
      ? this.props.fallback(this.state.error, this.retry)
      : this.props.children;
  }
}

/** The error's stack, or its message, as text to show under "Details". */
export function errorText(error: unknown): string {
  if (error instanceof Error) return error.stack || `${error.name}: ${error.message}`;
  try {
    return typeof error === 'string' ? error : (JSON.stringify(error) ?? String(error));
  } catch {
    return String(error);
  }
}
