import React from "react";
import { ArrowsClockwise, WifiSlash } from "@phosphor-icons/react";
import { captureError } from "../../../shared/sentry/capture";
import { BRAND } from "../../../shared/brand";
import {
  isChunkLoadFailure,
  isStaleChunkReloading,
  reloadForStaleChunk,
  triggerManualChunkReload,
} from "../../lib/staleChunkReload";
import { isWebClientMode } from "../../lib/webClientMode";
import {
  ERROR_PRIMARY_BUTTON,
  ERROR_SECONDARY_BUTTON,
  ErrorSurfaceCard,
  ErrorSurfaceScreen,
  TechnicalDetailsFold,
} from "./errorSurfaceKit";

export type ChunkErrorState = {
  /** A lazy screen or root chunk failed to load: only a page reload fetches it again. */
  chunkFailure: boolean;
  /** True while an automatic stale-chunk reload (immediate or delayed) is underway. */
  chunkReloading: boolean;
  /** True when the chunk failed because the browser is offline. */
  chunkOffline: boolean;
};

export const CLEAR_CHUNK_ERROR_STATE: ChunkErrorState = {
  chunkFailure: false,
  chunkReloading: false,
  chunkOffline: false,
};

export function deriveChunkErrorState(error: unknown): ChunkErrorState {
  const chunkFailure = isChunkLoadFailure(error);
  return {
    chunkFailure,
    chunkReloading: chunkFailure && isStaleChunkReloading(),
    chunkOffline: chunkFailure && isWebClientMode() && typeof navigator !== "undefined" && navigator.onLine === false,
  };
}

/**
 * Shared chunk-failure catch handler for both root and per-route error
 * boundaries. Allows the single 25 s delayed edge-propagation retry because
 * both boundaries render the visible "Updating DAEX…" screen.
 */
export function handleChunkBoundaryCatch(args: {
  error: unknown;
  boundary: "root" | "page";
  alreadyCaptured: boolean;
}): { handled: true; nextState: Pick<ChunkErrorState, "chunkReloading" | "chunkOffline">; captured?: boolean } | { handled: false } {
  if (reloadForStaleChunk(args.error, { allowDelayed: true })) {
    return { handled: true, nextState: { chunkReloading: true, chunkOffline: false } };
  }
  if (!isWebClientMode() || !isChunkLoadFailure(args.error)) {
    return { handled: false };
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return { handled: true, nextState: { chunkOffline: true, chunkReloading: false } };
  }
  if (!args.alreadyCaptured) {
    captureError(args.error, {
      handled: true,
      level: "warning",
      fingerprint: ["web", "stale_chunk_after_reload"],
      tags: {
        boundary: args.boundary,
        route: window.location.hash || window.location.pathname,
        chunk_reload_guarded: "true",
      },
    });
    return { handled: true, nextState: { chunkReloading: false, chunkOffline: false }, captured: true };
  }
  return { handled: true, nextState: { chunkReloading: false, chunkOffline: false } };
}

/**
 * Shared recovery cards for stale-chunk reloading, offline dynamic imports,
 * and exhausted web chunk reloads. Returns `null` for non-chunk crashes so the
 * caller renders its normal crash screen.
 */
export function renderChunkErrorFallback({
  fill = "pane",
  state,
  message,
  offlineTarget,
  goHomeLabel,
  onGoHome,
}: {
  fill?: "pane" | "window";
  state: ChunkErrorState;
  message: string;
  offlineTarget: string;
  goHomeLabel?: string;
  onGoHome?: () => void;
}) {
  if (!state.chunkFailure) return null;

  if (state.chunkReloading || isStaleChunkReloading()) {
    return (
      <ErrorSurfaceScreen fill={fill}>
        <ErrorSurfaceCard
          tone="neutral"
          icon={<ArrowsClockwise size={14} weight="bold" aria-hidden="true" className="motion-safe:animate-spin" />}
          headline={`Updating ${BRAND.NAME}…`}
          body="Loading the latest version now."
        >
          <div className="mt-4">
            <button
              type="button"
              className={ERROR_SECONDARY_BUTTON}
              onClick={() => triggerManualChunkReload()}
            >
              Reload now
            </button>
          </div>
        </ErrorSurfaceCard>
      </ErrorSurfaceScreen>
    );
  }

  if (state.chunkOffline) {
    return (
      <ErrorSurfaceScreen fill={fill}>
        <ErrorSurfaceCard
          tone="neutral"
          icon={<WifiSlash size={14} weight="bold" aria-hidden="true" />}
          headline="You're offline"
          body={`Reconnect to the internet to load ${offlineTarget}. Your project, chats and files are safe.`}
        >
          <div className="mt-5 flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={ERROR_PRIMARY_BUTTON}
              onClick={() => {
                // Never navigate an offline tab onto the browser's offline error page;
                // once connectivity returns, a full reload clears React.lazy's rejected cache.
                if (typeof navigator !== "undefined" && navigator.onLine === false) return;
                triggerManualChunkReload();
              }}
            >
              <ArrowsClockwise size={13} weight="bold" aria-hidden="true" />
              Try again
            </button>
            {onGoHome && goHomeLabel ? (
              <button
                type="button"
                className={ERROR_SECONDARY_BUTTON}
                onClick={onGoHome}
              >
                {goHomeLabel}
              </button>
            ) : null}
          </div>
        </ErrorSurfaceCard>
      </ErrorSurfaceScreen>
    );
  }

  if (!isWebClientMode()) return null;

  return (
    <ErrorSurfaceScreen fill={fill}>
      <ErrorSurfaceCard
        tone="neutral"
        icon={<ArrowsClockwise size={14} weight="bold" aria-hidden="true" />}
        headline={`A new version of ${BRAND.NAME} is available`}
        body="Reload this tab to get the latest update. Your project, chats and files are safe."
      >
        <div className="mt-5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={ERROR_PRIMARY_BUTTON}
            onClick={() => triggerManualChunkReload()}
          >
            <ArrowsClockwise size={13} weight="bold" aria-hidden="true" />
            Reload
          </button>
          {onGoHome && goHomeLabel ? (
            <button
              type="button"
              className={ERROR_SECONDARY_BUTTON}
              onClick={onGoHome}
            >
              {goHomeLabel}
            </button>
          ) : null}
        </div>
      </ErrorSurfaceCard>

      <TechnicalDetailsFold
        text={message || "No error message was recorded."}
        className="mt-4"
      />
    </ErrorSurfaceScreen>
  );
}
