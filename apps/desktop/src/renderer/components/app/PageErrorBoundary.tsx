import React from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { WarningCircle } from "@phosphor-icons/react";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { captureError, confirmSentryDelivery } from "../../../shared/sentry/capture";
import {
  ERROR_PRIMARY_BUTTON,
  ERROR_SECONDARY_BUTTON,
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
  isChunkLoadFailure,
  subscribeStaleChunkReloading,
} from "../../lib/staleChunkReload";
import { isWebClientMode } from "../../lib/webClientMode";
import { BRAND } from "../../../shared/brand";

/**
 * Per-route error boundary. One screen failing to draw must never take the
 * window with it, and the way out of a broken screen must actually leave it.
 */

const PAGE_CRASH_HEADLINE = "Something went wrong on this screen";

type PageErrorBoundaryState = ChunkErrorState & {
  hasError: boolean;
  message: string;
  /** This crash's Sentry event, once captured. */
  crashEventId: string | null;
  /** Sentry confirmed it has this crash. */
  errorReportReceived: boolean;
};

const CLEAR_STATE: PageErrorBoundaryState = {
  ...CLEAR_CHUNK_ERROR_STATE,
  hasError: false,
  message: "",
  crashEventId: null,
  errorReportReceived: false,
};

type PageErrorBoundaryInnerProps = {
  children: React.ReactNode;
  onGoHome: () => void;
  goHomeLabel: string;
  active: boolean;
  resetKey: string;
};

class PageErrorBoundaryInner extends React.Component<
  PageErrorBoundaryInnerProps,
  PageErrorBoundaryState
> {
  state: PageErrorBoundaryState = CLEAR_STATE;

  /** One automatic diagnostic report per boundary, however often the screen breaks again. */
  private autoReportRequested = false;
  /** One guarded stale-chunk warning per broken boundary instance. */
  private chunkWarningCaptured = false;
  /** True once this boundary armed a stale-chunk reload (including its offline-recovery listener). */
  private ownsChunkReload = false;
  /** Chunk failure caught while this boundary was parked; only armed once active again. */
  private deferredChunkError: Error | null = null;
  /** True when `resetKey` changed while parked so clearing happens on reactivation, not while hidden. */
  private pendingResetWhileInactive = false;
  private unsubscribeReloading: (() => void) | null = null;

  static getDerivedStateFromError(error: unknown): Partial<PageErrorBoundaryState> {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
      ...deriveChunkErrorState(error),
    };
  }

  componentDidMount(): void {
    this.unsubscribeReloading = subscribeStaleChunkReloading((active) => {
      if (!this.state.hasError || !this.state.chunkFailure) return;
      this.setState({
        chunkReloading: active,
        chunkOffline: !active && typeof navigator !== "undefined" && navigator.onLine === false,
      });
    });
  }

  componentDidUpdate(prevProps: PageErrorBoundaryInnerProps): void {
    const routeChanged = this.props.resetKey !== prevProps.resetKey;
    // A parked surface stays mounted behind other tabs: cancel its delayed
    // reload or offline-recovery listener as soon as it leaves the front so
    // it never reloads a working tab 25 s later (or on reconnect).
    if (prevProps.active && !this.props.active && this.ownsChunkReload) {
      this.ownsChunkReload = false;
      cancelPendingStaleChunkReload();
    }
    if (!this.props.active) {
      // Defer route resets while parked so we never re-render a cached rejected
      // `React.lazy` chunk in the background and trigger a reload on the active tab.
      if (this.state.hasError && routeChanged) {
        this.pendingResetWhileInactive = true;
      }
      return;
    }
    if (this.state.hasError && (routeChanged || this.pendingResetWhileInactive)) {
      this.pendingResetWhileInactive = false;
      this.deferredChunkError = null;
      if (this.ownsChunkReload) {
        this.ownsChunkReload = false;
        cancelPendingStaleChunkReload();
      }
      this.chunkWarningCaptured = false;
      this.setState(CLEAR_STATE);
      return;
    }
    // A chunk error caught while parked (e.g. background warm-up or leaving
    // mid-load) arms its reload only once this boundary actually becomes visible.
    if (!prevProps.active && this.state.hasError && this.deferredChunkError) {
      const deferred = this.deferredChunkError;
      this.deferredChunkError = null;
      const chunkOutcome = handleChunkBoundaryCatch({
        error: deferred,
        boundary: "page",
        alreadyCaptured: this.chunkWarningCaptured,
      });
      if (chunkOutcome.handled) {
        if (chunkOutcome.captured) this.chunkWarningCaptured = true;
        if (chunkOutcome.nextState.chunkReloading) this.ownsChunkReload = true;
        this.setState(chunkOutcome.nextState);
      }
    }
  }

  componentWillUnmount(): void {
    this.unsubscribeReloading?.();
    this.unsubscribeReloading = null;
    this.deferredChunkError = null;
    this.pendingResetWhileInactive = false;
    if (this.ownsChunkReload) {
      this.ownsChunkReload = false;
      cancelPendingStaleChunkReload();
    }
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    if (!this.props.active && isChunkLoadFailure(error)) {
      this.deferredChunkError = error;
      this.setState({
        chunkReloading: false,
        chunkOffline: isWebClientMode() && typeof navigator !== "undefined" && navigator.onLine === false,
      });
      return;
    }
    const chunkOutcome = handleChunkBoundaryCatch({
      error,
      boundary: "page",
      alreadyCaptured: this.chunkWarningCaptured,
    });
    if (chunkOutcome.handled) {
      this.deferredChunkError = null;
      if (chunkOutcome.captured) this.chunkWarningCaptured = true;
      if (chunkOutcome.nextState.chunkReloading) this.ownsChunkReload = true;
      this.setState(chunkOutcome.nextState);
      return;
    }
    console.error("page.crash", error, errorInfo, error?.stack);
    const crashEventId = captureError(error, {
      handled: false,
      tags: { boundary: "page", route: window.location.hash || window.location.pathname },
      extra: { componentStack: errorInfo.componentStack ?? null },
    });
    this.setState({ crashEventId });
    void confirmSentryDelivery(crashEventId).then((received) => {
      // A late answer for a crash the person already left must not mark the next one.
      if (received && this.state.crashEventId === crashEventId) this.setState({ errorReportReceived: true });
    });
    // Desktop: ask main for the diagnostic report with ADE's logs, as the
    // window boundary does. Main owns the setting and the budget (one per
    // failure code a day); the web client's Sentry capture above is its report.
    if (!this.autoReportRequested && isAdeAvailable(window.ade?.diagnostics?.autoReport)) {
      this.autoReportRequested = true;
      void window.ade.diagnostics.autoReport({
        surface: "page_crash",
        code: "page_crash",
        headline: PAGE_CRASH_HEADLINE,
        technicalDetail: error?.message ?? null,
      }).catch((reason: unknown) => logRendererDebugEvent("renderer.auto_report_failed", {
        surface: "page_crash",
        error: reason instanceof Error ? reason.message : String(reason),
      }));
    }
    logRendererDebugEvent("renderer.page_boundary_crash", {
      message: error?.message ?? String(error),
      route: window.location.hash || window.location.pathname,
      componentStack: errorInfo.componentStack ?? null,
      causeStack: error?.stack ?? null,
    });
  }

  private handleGoHome = () => {
    this.deferredChunkError = null;
    this.pendingResetWhileInactive = false;
    if (this.ownsChunkReload) {
      this.ownsChunkReload = false;
      cancelPendingStaleChunkReload();
    }
    this.chunkWarningCaptured = false;
    this.setState(CLEAR_STATE);
    this.props.onGoHome();
  };

  render() {
    if (this.state.hasError) {
      const chunkFallback = renderChunkErrorFallback({
        fill: "pane",
        state: this.state,
        message: this.state.message,
        offlineTarget: "this screen",
        goHomeLabel: this.props.goHomeLabel,
        onGoHome: this.handleGoHome,
      });
      if (chunkFallback) return chunkFallback;
      const { chunkFailure, crashEventId, errorReportReceived, message } = this.state;
      return (
        <ErrorSurfaceScreen>
            <ErrorSurfaceCard
              tone="warning"
              icon={<WarningCircle size={14} weight="bold" aria-hidden="true" />}
              headline={PAGE_CRASH_HEADLINE}
              body={`The rest of ${BRAND.NAME} is still running — your project, chats and files are safe.`}
            >
              <div className="mt-5 flex flex-wrap items-center gap-2">
                {/* Leaving first: this screen just failed to draw, so
                    re-rendering it usually fails the same way. Leaving is the
                    move that reliably works — which is why the destination is
                    never the route that just threw — and Try again stays for
                    the transient case. */}
                <button
                  type="button"
                  className={ERROR_PRIMARY_BUTTON}
                  onClick={this.handleGoHome}
                >
                  {this.props.goHomeLabel}
                </button>
                <button
                  type="button"
                  className={ERROR_SECONDARY_BUTTON}
                  onClick={() => {
                    if (chunkFailure) {
                      window.location.reload();
                      return;
                    }
                    this.setState(CLEAR_STATE);
                  }}
                >
                  Try again
                </button>
              </div>

              <ReportIssueFooter
                errorReportReceived={errorReportReceived}
                context={{
                  surface: "page_crash",
                  headline: PAGE_CRASH_HEADLINE,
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

export function PageErrorBoundary({
  children,
  active = true,
  resetKey,
}: {
  children: React.ReactNode;
  active?: boolean;
  resetKey?: string;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  // Work is home for every other screen, but it cannot be its own escape
  // hatch: sending a crashed Work route back to /work remounts the route that
  // just threw and draws this same card again. Lanes is the neighbouring
  // top-level tab and does not depend on anything Work owns.
  const crashedOnWork = location.pathname === "/work" || location.pathname.startsWith("/work/");
  return (
    <PageErrorBoundaryInner
      active={active}
      resetKey={resetKey ?? location.pathname}
      goHomeLabel={crashedOnWork ? "Go to Lanes" : "Go to Work"}
      onGoHome={() => navigate(crashedOnWork ? "/lanes" : "/work")}
    >
      {children}
    </PageErrorBoundaryInner>
  );
}
