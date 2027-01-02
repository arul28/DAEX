import React from "react";
import { captureError } from "../../../shared/sentry/capture";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { isChunkLoadFailure } from "../../lib/staleChunkReload";
import { isWebClientMode } from "../../lib/webClientMode";

/**
 * Error boundary for invisible or optional background/ambient shell helpers
 * (suggestions, surveys, status slide-outs, post-boot idle onboarding hosts).
 * Renders `null` on failure so a stale chunk after a web deploy or a helper
 * bug never bubbles to `RendererErrorBoundary` and resets an active workspace.
 * What the person must still see gets a plain `fallback`.
 */
export class SilentErrorBoundary extends React.Component<
  { name: string; children: React.ReactNode; fallback?: React.ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };
  private reported = false;

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    if (isWebClientMode() && isChunkLoadFailure(error)) {
      logRendererDebugEvent("renderer.silent_shell_chunk_skipped", {
        component: this.props.name,
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (this.reported) return;
    this.reported = true;
    captureError(error, {
      handled: true,
      level: "warning",
      tags: { boundary: "silent_shell", component: this.props.name },
      extra: { componentStack: info.componentStack ?? null },
      fingerprint: ["silent_shell", this.props.name],
    });
  }

  render() {
    return this.state.hasError ? this.props.fallback ?? null : this.props.children;
  }
}
