import React from "react";
import { captureError } from "../../../shared/sentry/capture";
import { handleActionChunkFailure } from "../../lib/actionChunkImport";

/**
 * Resettable ErrorBoundary for user-triggered lazy modal/popover actions.
 *
 * On hosted web stale-deploy chunk failures, surfaces the reload toast via
 * `handleActionChunkFailure` and invokes `onRecover` (e.g. closing the dialog
 * store) instead of permanently latching blank or resetting the workspace.
 */
export class ActionDialogErrorBoundary extends React.Component<
  { name: string; onRecover?: () => void; children: React.ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    const handledChunk = handleActionChunkFailure(error);
    if (!handledChunk) {
      captureError(error, {
        handled: true,
        level: "warning",
        tags: { boundary: "action_dialog", component: this.props.name },
        extra: { componentStack: info.componentStack ?? null },
        fingerprint: ["action_dialog", this.props.name],
      });
    }
    this.props.onRecover?.();
  }

  render(): React.ReactNode {
    return this.state.hasError ? null : this.props.children;
  }
}
