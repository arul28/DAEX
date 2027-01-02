import React from "react";
import { BRAND } from "../../../shared/brand";
import { captureError } from "../../../shared/sentry/capture";
import { hasSitePromptHash } from "../../../shared/sitePrompt";
import {
  cancelPendingStaleChunkReload,
  isChunkLoadFailure,
  isStaleChunkReloading,
  reloadForStaleChunk,
  subscribeStaleChunkReloading,
  triggerManualChunkReload,
  withOptionalChunkImport,
} from "../../lib/staleChunkReload";
import { ScreenShell } from "./ScreenShell";
import { primaryButton } from "./shellTokens";

type BootBoundaryState = {
  hasError: boolean;
  chunkFailure: boolean;
  chunkReloading: boolean;
  chunkOffline: boolean;
  message: string;
};

const INITIAL_STATE: BootBoundaryState = {
  hasError: false,
  chunkFailure: false,
  chunkReloading: false,
  chunkOffline: false,
  message: "",
};

type WebBootErrorBoundaryTag = "web_boot" | "web_boot_async" | "web_root_async";

/**
 * Lazily initializes Sentry and reports persistent web boot errors once
 * automatic stale-chunk reload recovery is exhausted (or for non-chunk crashes).
 * Offline chunk failures stay silent so browser disconnects never flood Sentry.
 */
export function reportWebBootError(
  error: unknown,
  options: { boundary: WebBootErrorBoundaryTag; componentStack?: string | null },
): void {
  const isGuardedChunk = isChunkLoadFailure(error);
  if (isGuardedChunk && typeof navigator !== "undefined" && navigator.onLine === false) {
    return;
  }
  // A prompt from daex.dev is no route, and never leaves this browser.
  const { hash, pathname } = window.location;
  const route = hash && !hasSitePromptHash(hash) ? hash : pathname;
  void withOptionalChunkImport(() => import("../sentry"))
    .then((sentryMod) => {
      sentryMod.initWebClientSentry();
      if (isGuardedChunk) {
        captureError(error, {
          handled: true,
          level: "warning",
          fingerprint: ["web", "stale_chunk_after_reload"],
          tags: {
            boundary: options.boundary,
            route,
            chunk_reload_guarded: "true",
          },
        });
      } else {
        captureError(error, {
          handled: options.boundary !== "web_boot",
          level: options.boundary === "web_boot" ? "fatal" : "error",
          tags: {
            boundary: options.boundary,
            route,
          },
          ...(options.componentStack !== undefined ? { extra: { componentStack: options.componentStack } } : {}),
        });
      }
    })
    .catch(() => undefined);
}

/**
 * Minimal ErrorBoundary around `WebClientBoot` (signed-out & pre-workspace tree).
 *
 * Kept strictly entry-budget-safe: imports only `ScreenShell`, `primaryButton`,
 * `BRAND`, `captureError`, and `staleChunkReload` (all already in the entry
 * chunk) and loads `@sentry/react` lazily only when a real crash or post-guard
 * exhausted chunk failure occurs.
 */
export class WebBootErrorBoundary extends React.Component<
  { children: React.ReactNode },
  BootBoundaryState
> {
  state: BootBoundaryState = INITIAL_STATE;
  private ownsChunkReload = false;
  private captured = false;
  private unsubscribeReloading: (() => void) | null = null;

  static getDerivedStateFromError(error: unknown): BootBoundaryState {
    const chunkFailure = isChunkLoadFailure(error);
    const chunkOffline = chunkFailure && typeof navigator !== "undefined" && navigator.onLine === false;
    const chunkReloading = chunkFailure && !chunkOffline && isStaleChunkReloading();
    return {
      hasError: true,
      chunkFailure,
      chunkReloading,
      chunkOffline,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  componentDidMount(): void {
    this.unsubscribeReloading = subscribeStaleChunkReloading((active) => {
      if (!this.state.hasError || !this.state.chunkFailure) return;
      if (active) {
        this.setState({ chunkReloading: true, chunkOffline: false });
        return;
      }
      const offline = typeof navigator !== "undefined" && navigator.onLine === false;
      this.setState({ chunkReloading: false, chunkOffline: offline });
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
    if (reloadForStaleChunk(error, { allowDelayed: true })) {
      this.ownsChunkReload = true;
      this.setState({ chunkReloading: true, chunkOffline: false });
      return;
    }
    if (isChunkLoadFailure(error) && typeof navigator !== "undefined" && navigator.onLine === false) {
      this.setState({ chunkOffline: true, chunkReloading: false });
      return;
    }
    if (this.captured) return;
    this.captured = true;
    reportWebBootError(error, {
      boundary: "web_boot",
      componentStack: info.componentStack ?? null,
    });
  }

  private handleReload = (): void => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      this.ownsChunkReload = false;
      cancelPendingStaleChunkReload();
      this.setState((prev) => ({
        chunkOffline: true,
        chunkReloading: false,
        message: prev.chunkFailure
          ? prev.message
          : `You're offline. Reconnect to the internet to load ${BRAND.NAME}.`,
      }));
      return;
    }
    triggerManualChunkReload();
  };

  render(): React.ReactNode {
    if (!this.state.hasError) return this.props.children;

    if (this.state.chunkFailure) {
      if (this.state.chunkReloading || isStaleChunkReloading()) {
        return (
          <ScreenShell title={`Updating ${BRAND.NAME}…`} subtitle="Loading the latest version now.">
            <button type="button" style={primaryButton({ height: 36 })} onClick={this.handleReload}>
              Reload now
            </button>
          </ScreenShell>
        );
      }
      if (this.state.chunkOffline) {
        return (
          <ScreenShell title="You're offline" subtitle={`Reconnect to the internet to load ${BRAND.NAME}.`}>
            <button type="button" style={primaryButton({ height: 36 })} onClick={this.handleReload}>
              Try again
            </button>
          </ScreenShell>
        );
      }
      return (
        <ScreenShell
          title={`A new version of ${BRAND.NAME} is available`}
          subtitle="Reload this tab to continue."
        >
          <button type="button" style={primaryButton({ height: 36 })} onClick={this.handleReload}>
            Reload
          </button>
        </ScreenShell>
      );
    }

    return (
      <ScreenShell
        title={`${BRAND.NAME} Web couldn't start`}
        subtitle={this.state.message || "Reload this tab to try again."}
      >
        <button type="button" style={primaryButton({ height: 36 })} onClick={this.handleReload}>
          Reload
        </button>
      </ScreenShell>
    );
  }
}
