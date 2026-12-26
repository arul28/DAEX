import React from "react";
import { isChunkLoadFailure, reloadForStaleChunk } from "../../lib/staleChunkReload";

export type ContainedRenderBoundaryProps = {
  /** A new value (new text, another tab) draws the children again. */
  resetKey: unknown;
  /** Reports a caught drawing failure (a chunk-load failure only when kept here; see below). */
  onCrash: (error: unknown, componentStack: string | null) => void;
  /** Must not throw: an error in a fallback escapes its own boundary. */
  fallback: (error: unknown, retry: () => void) => React.ReactNode;
  /**
   * Also keep a lazy chunk that failed to load here, for children whose
   * `retry` loads it again (`retryableLoad`) rather than reusing the failure.
   */
  containChunkFailures?: boolean;
  children: React.ReactNode;
};

/** `failed` rather than `error != null`: a thrown value can be null. */
type RenderBoundaryState = { error: unknown; failed: boolean };

/**
 * Keeps a drawing error to the part of the screen that threw: the children
 * are replaced by `fallback`, which can `retry`, and the rest keeps working.
 *
 * A lazy chunk that failed to load (the web client after a deploy) is not the
 * children's fault, and a retry here would reuse the failed import. It goes up
 * to the page boundary, which reloads into the new build and reports it,
 * unless `containChunkFailures` keeps it here: the web client still reloads
 * into the new build, and otherwise the fallback shows and is reported.
 */
export class ContainedRenderBoundary extends React.Component<ContainedRenderBoundaryProps, RenderBoundaryState> {
  state: RenderBoundaryState = { error: null, failed: false };

  static getDerivedStateFromError(error: unknown): RenderBoundaryState {
    return { error, failed: true };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    if (isChunkLoadFailure(error) && (!this.props.containChunkFailures || reloadForStaleChunk(error))) return;
    this.props.onCrash(error, info.componentStack ?? null);
  }

  componentDidUpdate(prevProps: ContainedRenderBoundaryProps): void {
    if (this.state.failed && !Object.is(prevProps.resetKey, this.props.resetKey)) {
      this.setState({ error: null, failed: false });
    }
  }

  private readonly retry = (): void => {
    this.setState({ error: null, failed: false });
  };

  render(): React.ReactNode {
    if (!this.state.failed) return this.props.children;
    if (!this.props.containChunkFailures && isChunkLoadFailure(this.state.error)) throw this.state.error;
    return this.props.fallback(this.state.error, this.retry);
  }
}
