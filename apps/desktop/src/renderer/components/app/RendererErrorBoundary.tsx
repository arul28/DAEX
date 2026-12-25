import React from "react";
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

const RENDERER_CRASH_HEADLINE = `${BRAND.NAME} needs to reload this window`;

type RendererErrorBoundaryState = {
  hasError: boolean;
  message: string;
  /** A lazy chunk failed to load: only a page reload fetches it again. */
  chunkFailure: boolean;
  /** True while an automatic stale-chunk reload (immediate or delayed) is underway. */
  chunkReloading: boolean;
  /** True when the chunk failed because the browser is offline. */
  chunkOffline: boolean;
  /** This crash's Sentry event, once captured. */
  crashEventId: string | null;
  /** Sentry confirmed it has this crash. */
  errorReportReceived: boolean;
};

const CLEAR_STATE: RendererErrorBoundaryState = {
  hasError: false,
  message: "",
  chunkFailure: false,
  chunkReloading: false,
  chunkOffline: false,
  crashEventId: null,
  errorReportReceived: false,
};

export class RendererErrorBoundary extends React.Component<{ children: React.ReactNode }, RendererErrorBoundaryState> {
  state: RendererErrorBoundaryState = CLEAR_STATE;

  static getDerivedStateFromError(error: unknown): Partial<RendererErrorBoundaryState> {
    const chunkFailure = isChunkLoadFailure(error);
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
      chunkFailure,
      chunkReloading: chunkFailure && isStaleChunkReloading(),
      chunkOffline: chunkFailure && isWebClientMode() && typeof navigator !== "undefined" && navigator.onLine === false,
    };
  }

  /**
   * One capture and one automatic report per crash, not per re-render.
   * `componentDidCatch` is React's once-per-caught-error hook
   * (`getDerivedStateFromError` can run twice under StrictMode), and this flag
   * covers a boundary that catches again after a failed recovery.
   */
  private crashHandled = false;

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    // Web client after a deploy: a lazy screen's old chunk is gone. The page
    // reloads (immediately or after a short edge-propagation retry); nothing
    // here is broken.
    if (reloadForStaleChunk(error)) {
      this.setState({ chunkReloading: true });
      return;
    }
    if (isWebClientMode() && isChunkLoadFailure(error)) {
      // Offline dynamic imports and guarded post-deploy chunk mismatches are
      // expected browser churn, not fatal application crashes (ADE-WEB-5 / 1T).
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        this.setState({ chunkOffline: true, chunkReloading: false });
        return;
      }
      if (!this.crashHandled) {
        this.crashHandled = true;
        captureError(error, {
          handled: true,
          level: "warning",
          fingerprint: ["web", "stale_chunk_after_reload"],
          tags: {
            boundary: "root",
            route: window.location.hash || window.location.pathname,
            chunk_reload_guarded: "true",
          },
        });
      }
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
      const { chunkFailure, chunkOffline, chunkReloading, crashEventId, errorReportReceived, message } = this.state;
      if (chunkFailure && (chunkReloading || isStaleChunkReloading())) {
        return (
          <ErrorSurfaceScreen fill="window">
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
          <ErrorSurfaceScreen fill="window">
            <ErrorSurfaceCard
              tone="neutral"
              icon={<WifiSlash size={14} weight="bold" aria-hidden="true" />}
              headline="You're offline"
              body={`Reconnect to the internet to load ${BRAND.NAME}. Your project, chats and files are safe.`}
            >
              <div className="mt-5 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className={ERROR_PRIMARY_BUTTON}
                  onClick={() => window.location.reload()}
                >
                  <ArrowsClockwise size={13} weight="bold" aria-hidden="true" />
                  Reload
                </button>
                <button
                  type="button"
                  className={ERROR_SECONDARY_BUTTON}
                  onClick={() => {
                    this.crashHandled = false;
                    this.setState(CLEAR_STATE);
                  }}
                >
                  Try again
                </button>
              </div>
            </ErrorSurfaceCard>
          </ErrorSurfaceScreen>
        );
      }
      const isWebChunk = chunkFailure && isWebClientMode();
      if (isWebChunk) {
        return (
          <ErrorSurfaceScreen fill="window">
            <ErrorSurfaceCard
              tone="neutral"
              icon={<ArrowsClockwise size={14} weight="bold" aria-hidden="true" />}
              headline={`A new version of ${BRAND.NAME} is available`}
              body="Reload this tab to load the latest update. Your project, chats and files are safe."
            >
              <div className="mt-5 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className={ERROR_PRIMARY_BUTTON}
                  onClick={() => window.location.reload()}
                >
                  <ArrowsClockwise size={13} weight="bold" aria-hidden="true" />
                  Reload
                </button>
              </div>
            </ErrorSurfaceCard>

            <TechnicalDetailsFold
              text={message || "No error message was recorded."}
              className="mt-4"
            />
          </ErrorSurfaceScreen>
        );
      }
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
