import React from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowsClockwise, WarningCircle, WifiSlash } from "@phosphor-icons/react";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { captureError, confirmSentryDelivery } from "../../../shared/sentry/capture";
import {
  ERROR_PRIMARY_BUTTON,
  ERROR_SECONDARY_BUTTON,
  ErrorSurfaceCard,
  ErrorSurfaceScreen,
  TechnicalDetailsFold,
} from "./errorSurfaceKit";
import { ReportIssueFooter } from "./ReportIssueFooter";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { isChunkLoadFailure, isStaleChunkReloading, reloadForStaleChunk } from "../../lib/staleChunkReload";
import { isWebClientMode } from "../../lib/webClientMode";
import { BRAND } from "../../../shared/brand";

/**
 * Per-route error boundary. One screen failing to draw must never take the
 * window with it, and the way out of a broken screen must actually leave it.
 */

const PAGE_CRASH_HEADLINE = "Something went wrong on this screen";

type PageErrorBoundaryState = {
  hasError: boolean;
  message: string;
  /** A lazy screen's file failed to load: only a page reload fetches it again. */
  chunkFailure: boolean;
  /** True while an automatic stale-chunk reload is underway. */
  chunkReloading: boolean;
  /** True when the chunk failed because the browser is offline. */
  chunkOffline: boolean;
  /** This crash's Sentry event, once captured. */
  crashEventId: string | null;
  /** Sentry confirmed it has this crash. */
  errorReportReceived: boolean;
};

const CLEAR_STATE: PageErrorBoundaryState = {
  hasError: false,
  message: "",
  chunkFailure: false,
  chunkReloading: false,
  chunkOffline: false,
  crashEventId: null,
  errorReportReceived: false,
};

class PageErrorBoundaryInner extends React.Component<
  { children: React.ReactNode; onGoHome: () => void; goHomeLabel: string },
  PageErrorBoundaryState
> {
  state: PageErrorBoundaryState = CLEAR_STATE;

  /** One automatic diagnostic report per boundary, however often the screen breaks again. */
  private autoReportRequested = false;

  static getDerivedStateFromError(error: unknown): Partial<PageErrorBoundaryState> {
    const chunkFailure = isChunkLoadFailure(error);
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
      chunkFailure,
      chunkReloading: chunkFailure && isStaleChunkReloading(),
      chunkOffline: chunkFailure && isWebClientMode() && typeof navigator !== "undefined" && navigator.onLine === false,
    };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    // Web client after a deploy: this page's old chunk is gone; reload into the new build.
    if (reloadForStaleChunk(error)) {
      this.setState({ chunkReloading: true });
      return;
    }
    const isWebChunkFailure = isWebClientMode() && isChunkLoadFailure(error);
    if (isWebChunkFailure) {
      // Offline dynamic imports and post-deploy chunk mismatches are expected browser
      // churn, not unhandled application crashes (ADE-WEB-5).
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        this.setState({ chunkOffline: true, chunkReloading: false });
        return;
      }
      captureError(error, {
        handled: true,
        level: "warning",
        fingerprint: ["web", "stale_chunk_after_reload"],
        tags: { boundary: "page", route: window.location.hash || window.location.pathname, chunk_reload_guarded: "true" },
      });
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

  render() {
    if (this.state.hasError) {
      const { chunkFailure, chunkOffline, chunkReloading, crashEventId, errorReportReceived, message } = this.state;
      if (chunkFailure && (chunkReloading || isStaleChunkReloading())) {
        return (
          <ErrorSurfaceScreen>
            <ErrorSurfaceCard
              tone="neutral"
              icon={<ArrowsClockwise size={14} weight="bold" aria-hidden="true" />}
              headline={`Updating ${BRAND.NAME}…`}
              body="Loading the latest version now."
            >
              <div className="mt-4">
                <button
                  type="button"
                  className={ERROR_SECONDARY_BUTTON}
                  onClick={() => window.location.reload()}
                >
                  Reload now
                </button>
              </div>
            </ErrorSurfaceCard>
          </ErrorSurfaceScreen>
        );
      }
      if (chunkFailure && chunkOffline) {
        return (
          <ErrorSurfaceScreen>
            <ErrorSurfaceCard
              tone="neutral"
              icon={<WifiSlash size={14} weight="bold" aria-hidden="true" />}
              headline="You're offline"
              body="Reconnect to the internet to load this screen. Your project, chats and files are safe."
            >
              <div className="mt-5 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className={ERROR_PRIMARY_BUTTON}
                  onClick={() => this.setState(CLEAR_STATE)}
                >
                  Try again
                </button>
                <button
                  type="button"
                  className={ERROR_SECONDARY_BUTTON}
                  onClick={() => {
                    this.setState(CLEAR_STATE);
                    this.props.onGoHome();
                  }}
                >
                  {this.props.goHomeLabel}
                </button>
              </div>
            </ErrorSurfaceCard>
          </ErrorSurfaceScreen>
        );
      }
      const isWebChunk = chunkFailure && isWebClientMode();
      const headline = isWebChunk ? `A new version of ${BRAND.NAME} is available` : PAGE_CRASH_HEADLINE;
      const body = isWebChunk
        ? "Reload this tab to load the latest update. Your project, chats and files are safe."
        : `The rest of ${BRAND.NAME} is still running — your project, chats and files are safe.`;
      return (
        <ErrorSurfaceScreen>
            <ErrorSurfaceCard
              tone={isWebChunk ? "neutral" : "warning"}
              icon={isWebChunk
                ? <ArrowsClockwise size={14} weight="bold" aria-hidden="true" />
                : <WarningCircle size={14} weight="bold" aria-hidden="true" />}
              headline={headline}
              body={body}
            >
              <div className="mt-5 flex flex-wrap items-center gap-2">
                {isWebChunk ? (
                  <>
                    <button
                      type="button"
                      className={ERROR_PRIMARY_BUTTON}
                      onClick={() => window.location.reload()}
                    >
                      Reload
                    </button>
                    <button
                      type="button"
                      className={ERROR_SECONDARY_BUTTON}
                      onClick={() => {
                        this.setState(CLEAR_STATE);
                        this.props.onGoHome();
                      }}
                    >
                      {this.props.goHomeLabel}
                    </button>
                  </>
                ) : (
                  <>
                    {/* Leaving first: this screen just failed to draw, so
                        re-rendering it usually fails the same way. Leaving is the
                        move that reliably works — which is why the destination is
                        never the route that just threw — and Try again stays for
                        the transient case. */}
                    <button
                      type="button"
                      className={ERROR_PRIMARY_BUTTON}
                      onClick={() => {
                        this.setState(CLEAR_STATE);
                        this.props.onGoHome();
                      }}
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
                  </>
                )}
              </div>

              {!isWebChunk ? (
                <ReportIssueFooter
                  errorReportReceived={errorReportReceived}
                  context={{
                    surface: "page_crash",
                    headline: PAGE_CRASH_HEADLINE,
                    technicalDetail: message || null,
                    sentryEventId: crashEventId,
                  }}
                />
              ) : null}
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

export function PageErrorBoundary({ children }: { children: React.ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  // Work is home for every other screen, but it cannot be its own escape
  // hatch: sending a crashed Work route back to /work remounts the route that
  // just threw and draws this same card again. Lanes is the neighbouring
  // top-level tab and does not depend on anything Work owns.
  const crashedOnWork = location.pathname === "/work" || location.pathname.startsWith("/work/");
  return (
    <PageErrorBoundaryInner
      goHomeLabel={crashedOnWork ? "Go to Lanes" : "Go to Work"}
      onGoHome={() => navigate(crashedOnWork ? "/lanes" : "/work")}
    >
      {children}
    </PageErrorBoundaryInner>
  );
}
