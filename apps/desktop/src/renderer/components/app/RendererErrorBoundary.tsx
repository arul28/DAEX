import React from "react";
import { ArrowsClockwise, WarningCircle } from "@phosphor-icons/react";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { captureError, confirmSentryDelivery } from "../../../shared/sentry/capture";
import {
  ERROR_PRIMARY_BUTTON,
  ErrorSurfaceCard,
  ErrorSurfaceScreen,
  TechnicalDetailsFold,
} from "./errorSurfaceKit";
import {
  CLEAR_CHUNK_ERROR_STATE,
  deriveChunkErrorState,
  handleChunkBoundaryCatch,
  renderChunkErrorFallback,
  type ChunkErrorState,
} from "./chunkErrorSurface";
import { ReportIssueFooter } from "./ReportIssueFooter";
import { isAdeAvailable } from "../../lib/adeAvailability";
import {
  cancelPendingStaleChunkReload,
  subscribeStaleChunkReloading,
} from "../../lib/staleChunkReload";
import { BRAND } from "../../../shared/brand";

const RENDERER_CRASH_HEADLINE = `${BRAND.NAME} needs to reload this window`;

type RendererErrorBoundaryState = ChunkErrorState & {
  hasError: boolean;
  message: string;
  /** This crash's Sentry event, once captured. */
  crashEventId: string | null;
  /** Sentry confirmed it has this crash. */
  errorReportReceived: boolean;
};

const CLEAR_STATE: RendererErrorBoundaryState = {
  ...CLEAR_CHUNK_ERROR_STATE,
  hasError: false,
  message: "",
  crashEventId: null,
  errorReportReceived: false,
};

export class RendererErrorBoundary extends React.Component<{ children: React.ReactNode }, RendererErrorBoundaryState> {
  state: RendererErrorBoundaryState = CLEAR_STATE;

  private unsubscribeReloading: (() => void) | null = null;

  static getDerivedStateFromError(error: unknown): Partial<RendererErrorBoundaryState> {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
      ...deriveChunkErrorState(error),
    };
  }

  /**
   * One capture and one automatic report per crash, not per re-render.
   * `componentDidCatch` is React's once-per-caught-error hook
   * (`getDerivedStateFromError` can run twice under StrictMode), and this flag
   * covers a boundary that catches again after a failed recovery.
   */
  private crashHandled = false;
  /** True once this boundary armed a stale-chunk reload (including its offline-recovery listener). */
  private ownsChunkReload = false;

  componentDidMount(): void {
    this.unsubscribeReloading = subscribeStaleChunkReloading((active) => {
      if (!this.state.hasError || !this.state.chunkFailure) return;
      this.setState({
        chunkReloading: active,
        chunkOffline: !active && typeof navigator !== "undefined" && navigator.onLine === false,
      });
    });
  }

  componentWillUnmount(): void {
    this.unsubscribeReloading?.();
    this.unsubscribeReloading = null;
    if (this.ownsChunkReload) {
      this.ownsChunkReload = false;
      cancelPendingStaleChunkReload();
    }
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    const chunkOutcome = handleChunkBoundaryCatch({
      error,
      boundary: "root",
      alreadyCaptured: this.crashHandled,
    });
    if (chunkOutcome.handled) {
      if (chunkOutcome.captured) this.crashHandled = true;
      if (chunkOutcome.nextState.chunkReloading) this.ownsChunkReload = true;
      this.setState(chunkOutcome.nextState);
      return;
    }
    if (!this.crashHandled) {
      this.crashHandled = true;
      const crashEventId = captureError(error, {
        handled: false,
        level: "fatal",
        tags: { boundary: "root", route: window.location.hash || window.location.pathname },
        extra: { componentStack: info.componentStack ?? null },
      });
      this.setState({ crashEventId });
      void confirmSentryDelivery(crashEventId).then((received) => {
        if (received) this.setState({ errorReportReceived: true });
      });
      // Main owns the setting and the budget; this is a request, and its answer
      // is deliberately uninteresting to a screen that is already broken.
      if (isAdeAvailable(window.ade?.diagnostics?.autoReport)) {
        void window.ade.diagnostics.autoReport({
          surface: "renderer_crash",
          code: "renderer_crash",
          headline: RENDERER_CRASH_HEADLINE,
        }).catch((reason: unknown) => logRendererDebugEvent("renderer.auto_report_failed", {
          surface: "renderer_crash",
          error: reason instanceof Error ? reason.message : String(reason),
        }));
      }
    }
    // Keep renderer crashes visible in devtools logs and avoid a blank screen.
    console.error("renderer.crash", {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack ?? null : null,
      componentStack: info.componentStack,
      route: window.location.hash || window.location.pathname,
    });
    logRendererDebugEvent("renderer.root_boundary_crash", {
      message: error instanceof Error ? error.message : String(error),
      route: window.location.hash || window.location.pathname,
      componentStack: info.componentStack,
    });
  }

  render() {
    if (this.state.hasError) {
      const chunkFallback = renderChunkErrorFallback({
        fill: "window",
        state: this.state,
        message: this.state.message,
        offlineTarget: BRAND.NAME,
      });
      if (chunkFallback) return chunkFallback;
      const { crashEventId, errorReportReceived, message } = this.state;
      return (
        <ErrorSurfaceScreen fill="window">
            <ErrorSurfaceCard
              icon={<WarningCircle size={14} weight="bold" aria-hidden="true" />}
              headline={RENDERER_CRASH_HEADLINE}
              body={
                <>
                  Something went wrong while drawing the app. Your project, chats and files are
                  safe — reloading reopens everything where it was.
                </>
              }
            >
              <div className="mt-5 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className={ERROR_PRIMARY_BUTTON}
                  onClick={() => window.location.reload()}
                >
                  <ArrowsClockwise size={13} weight="bold" aria-hidden="true" />
                  Reload {BRAND.NAME}
                </button>
              </div>

              <ReportIssueFooter
                errorReportReceived={errorReportReceived}
                context={{
                  surface: "renderer_crash",
                  headline: RENDERER_CRASH_HEADLINE,
                  technicalDetail: message || null,
                  sentryEventId: crashEventId,
                }}
              />
            </ErrorSurfaceCard>

            <TechnicalDetailsFold
              text={message || "No error message was recorded."}
              className="mt-4"
            />
        </ErrorSurfaceScreen>
      );
    }
    return this.props.children;
  }
}
