import { useCallback, useEffect, useRef, useState } from "react";
import { captureError } from "../../../shared/sentry/capture";
import { plainErrorText } from "../../lib/plainError";
import { withChatPin } from "./chatMachinePin";
import { playVoiceCue } from "./voiceCues";
import type { VoiceBarActivity, VoiceConnection } from "./voiceCallConnection";

const LIVE_WATCH_INTERVAL_MS = 1_000;
const LIVE_WATCH_MAX_DURATION_MS = 5 * 60_000;
const LIVE_WATCH_MAX_CONSECUTIVE_ERRORS = 3;

function cleanWatchError(error: unknown): string {
  return plainErrorText(error, "surface watch unavailable.");
}

/**
 * Toggleable 1 FPS live surface watcher for DAEX Voice (Gemini Live 1).
 *
 * Captures frames from the active lane preview (Browser, App Control, iOS
 * Simulator, Android Emulator), deduplicates unchanged frames, pauses while
 * the document is hidden, caps at 5 minutes, and auto-stops after 3
 * consecutive capture failures or call teardown. The preview of the first
 * frame is the one the person agreed to: a watch never goes on with another.
 */
export function useLiveSurfaceWatch({
  connectionRef,
  mutedRef,
  onActivity,
}: {
  connectionRef: React.MutableRefObject<VoiceConnection | null>;
  mutedRef: React.MutableRefObject<boolean>;
  onActivity: (activity: VoiceBarActivity | null) => void;
}) {
  const [lookingAtSurface, setLookingAtSurface] = useState(false);
  const [watchingSurface, setWatchingSurface] = useState(false);

  const watchRef = useRef<{
    active: boolean;
    timer: number | null;
    startedAt: number;
    surface: string | null;
    surfaceLabel: string | null;
    lastFrameData: string | null;
    /** The brain's name for that frame. Sent back, it spares the image while the screen stands still. */
    frameId: string | null;
    consecutiveFailures: number;
    seq: number;
  }>({
    active: false,
    timer: null,
    startedAt: 0,
    surface: null,
    surfaceLabel: null,
    lastFrameData: null,
    frameId: null,
    consecutiveFailures: 0,
    seq: 0,
  });

  const stopLiveWatch = useCallback((notifyModel = false) => {
    const watch = watchRef.current;
    // Before the first frame the model was never told of a watch.
    const modelKnows = watch.active && watch.lastFrameData !== null;
    watch.active = false;
    watch.seq += 1;
    watch.lastFrameData = null;
    watch.frameId = null;
    watch.consecutiveFailures = 0;
    if (watch.timer != null) {
      window.clearTimeout(watch.timer);
      watch.timer = null;
    }
    setWatchingSurface(false);
    setLookingAtSurface(false);
    if (modelKnows && notifyModel) {
      const conn = connectionRef.current;
      if (conn && !conn.closed && conn.media?.kind === "daex") {
        void conn.media.handle.sendInput("silent", "[DAEX] Live watch paused.").catch((err: unknown) => {
          console.warn("[voice] live watch pause notice failed", err);
        });
      }
    }
  }, [connectionRef]);

  const toggleWatchSurface = useCallback(async () => {
    const watch = watchRef.current;
    if (watch.active) {
      stopLiveWatch(true);
      const conn = connectionRef.current;
      if (conn && !conn.closed) {
        const paused: VoiceBarActivity = {
          kind: "surface",
          label: "Live watch paused",
          running: false,
          ok: true,
          updatedAt: Date.now(),
        };
        conn.activity = paused;
        onActivity(paused);
      }
      return;
    }

    const connection = connectionRef.current;
    const geminiTool = connection?.api.codex.geminiTool;
    const activeToken = connection?.token;
    if (!connection || connection.engine !== "daex" || !activeToken || connection.media?.kind !== "daex" || !geminiTool) return;
    if (lookingAtSurface) return;

    const seq = watch.seq + 1;
    watch.seq = seq;
    watch.active = true;
    watch.startedAt = Date.now();
    watch.surface = null;
    watch.surfaceLabel = null;
    watch.lastFrameData = null;
    watch.frameId = null;
    watch.consecutiveFailures = 0;
    setWatchingSurface(true);
    setLookingAtSurface(true);
    connection.lastActivityAt = Date.now();
    const pending: VoiceBarActivity = { kind: "surface", label: "Starting live watch…", running: true, updatedAt: Date.now() };
    connection.activity = pending;
    onActivity(pending);
    playVoiceCue("lookup", { enabled: connection.soundCues, muted: mutedRef.current });

    const stillWatching = () => watch.active && watch.seq === seq;

    const captureAndStream = async (firstTick: boolean): Promise<boolean> => {
      if (!watch.active || watch.seq !== seq) return false;
      const activeConn = connectionRef.current;
      if (!activeConn || activeConn.closed || activeConn !== connection || !activeConn.token || activeConn.media?.kind !== "daex") {
        stopLiveWatch(false);
        return false;
      }
      if (!firstTick && Date.now() - watch.startedAt >= LIVE_WATCH_MAX_DURATION_MS) {
        stopLiveWatch(true);
        const capped: VoiceBarActivity = {
          kind: "surface",
          label: "Live watch paused (5m cap)",
          running: false,
          ok: true,
          updatedAt: Date.now(),
        };
        activeConn.activity = capped;
        onActivity(capped);
        return false;
      }
      if (!firstTick && (document.visibilityState === "hidden" || activeConn.reconnecting)) {
        return true;
      }
      try {
        const res = await withChatPin(activeConn.pin, (chatPin) => geminiTool({
          sessionId: activeConn.sessionId,
          token: activeConn.token!,
          callId: firstTick ? `eye_${Date.now()}` : `eye_tick_${Date.now()}`,
          name: "look_at_surface",
          arguments: {
            surface: watch.surface ?? "auto",
            ...(firstTick ? {} : { liveWatchTick: true, ...(watch.frameId ? { knownFrameId: watch.frameId } : {}) }),
          },
        }, chatPin));
        if (!watch.active || watch.seq !== seq || activeConn.closed || connectionRef.current !== activeConn) {
          return false;
        }
        if (res.result.unchanged === true) {
          watch.consecutiveFailures = 0;
          return true;
        }
        const frameId = typeof res.result.frameId === "string" ? res.result.frameId : null;
        // An older brain may not name the surface. Then its label tells that
        // the brain picked another one, which the person never chose to show.
        const otherSurface = Boolean(res.videoFrame) && watch.surfaceLabel !== null
          && res.videoFrame?.surfaceLabel !== watch.surfaceLabel;
        if (res.videoFrame && !otherSurface && activeConn.media?.kind === "daex") {
          const frameData = res.videoFrame.dataBase64;
          const isInitialDelivery = watch.lastFrameData === null;
          if (isInitialDelivery || frameData !== watch.lastFrameData) {
            const sent = await activeConn.media.handle.sendVideoFrame({
              mimeType: res.videoFrame.mimeType,
              dataBase64: res.videoFrame.dataBase64,
            }, stillWatching);
            if (!watch.active || watch.seq !== seq || activeConn.closed || connectionRef.current !== activeConn) {
              return false;
            }
            if (!sent) {
              watch.consecutiveFailures += 1;
              if (watch.consecutiveFailures >= LIVE_WATCH_MAX_CONSECUTIVE_ERRORS) {
                stopLiveWatch(true);
                const failed: VoiceBarActivity = {
                  kind: "surface",
                  label: "Surface watch paused",
                  detail: "Voice transport busy",
                  running: false,
                  ok: false,
                  updatedAt: Date.now(),
                };
                activeConn.activity = failed;
                onActivity(failed);
                return false;
              }
              return true;
            }
            watch.consecutiveFailures = 0;
            watch.lastFrameData = frameData;
            watch.frameId = frameId;
            // A changing screen is someone at work, so it keeps the call open.
            activeConn.lastActivityAt = Date.now();
            if (isInitialDelivery) {
              watch.surface = typeof res.result.surface === "string" ? res.result.surface : null;
              watch.surfaceLabel = res.videoFrame.surfaceLabel;
              activeConn.lookupCount += 1;
              await activeConn.media.handle.sendInput(
                "silent",
                `[DAEX] Live watch started on ${res.videoFrame.surfaceLabel}. Fresh frames will stream once per second when the screen changes.`,
              );
              if (!watch.active || watch.seq !== seq || activeConn.closed || connectionRef.current !== activeConn) {
                return false;
              }
              const liveBanner: VoiceBarActivity = {
                kind: "surface",
                label: `Watching ${res.videoFrame.surfaceLabel}`,
                detail: "1 fps · click eye to stop",
                running: false,
                ok: true,
                updatedAt: Date.now(),
              };
              activeConn.activity = liveBanner;
              onActivity(liveBanner);
            }
          } else {
            watch.consecutiveFailures = 0;
            watch.frameId = frameId;
          }
          return true;
        }
        watch.consecutiveFailures += 1;
        if (firstTick || watch.consecutiveFailures >= LIVE_WATCH_MAX_CONSECUTIVE_ERRORS) {
          stopLiveWatch(true);
          const failed: VoiceBarActivity = {
            kind: "surface",
            label: otherSurface ? `${watch.surfaceLabel} closed` : res.lookup.label,
            detail: otherSurface ? undefined : res.lookup.detail,
            running: false,
            ok: false,
            updatedAt: Date.now(),
          };
          activeConn.activity = failed;
          onActivity(failed);
          return false;
        }
        return true;
      } catch (error) {
        if (!watch.active || watch.seq !== seq || activeConn.closed || connectionRef.current !== activeConn) {
          return false;
        }
        watch.consecutiveFailures += 1;
        if (firstTick || watch.consecutiveFailures >= LIVE_WATCH_MAX_CONSECUTIVE_ERRORS) {
          captureError(error, {
            fingerprint: ["daex_voice", "live_watch_failed"],
            tags: { area: "daex_voice", op: "live_watch" },
            handled: true,
          });
          stopLiveWatch(true);
          const failed: VoiceBarActivity = {
            kind: "surface",
            label: "Surface watch failed",
            detail: cleanWatchError(error).slice(0, 48),
            running: false,
            ok: false,
            updatedAt: Date.now(),
          };
          activeConn.activity = failed;
          onActivity(failed);
          return false;
        }
        return true;
      }
    };

    const scheduleNext = () => {
      if (!watch.active || watch.seq !== seq) return;
      watch.timer = window.setTimeout(() => {
        watch.timer = null;
        void captureAndStream(false).then((keepGoing) => {
          if (keepGoing && watch.active && watch.seq === seq) scheduleNext();
        });
      }, LIVE_WATCH_INTERVAL_MS);
    };

    try {
      const ok = await captureAndStream(true);
      if (ok && watch.active && watch.seq === seq) {
        scheduleNext();
      }
    } finally {
      if (watch.seq === seq) {
        setLookingAtSurface(false);
      }
    }
  }, [connectionRef, lookingAtSurface, mutedRef, onActivity, stopLiveWatch]);

  useEffect(() => () => stopLiveWatch(true), [stopLiveWatch]);

  return {
    lookingAtSurface,
    watchingSurface,
    toggleWatchSurface,
    stopLiveWatch,
  };
}
