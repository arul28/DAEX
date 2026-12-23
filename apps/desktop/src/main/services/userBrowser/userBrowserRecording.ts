/**
 * Headless CDP screencast recording for attached browsers (`daex browser record start/stop`).
 *
 * Drives `Page.startScreencast` over the attachment's CDP page channel,
 * streams JPEG frames into the pure-Node `.aderaw` recorder host, and renders
 * the finished demo via `produceDemoVideo` + `createDemoEngineSet` (which
 * prefers Swift -> Chromium -> ffmpeg in strict order).
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isRecord, stringOrNull } from "../../../shared/agentObservationNormalizers";
import {
  DEMO_RAW_FILE_EXTENSION,
  type DemoEngine,
  type DemoTrackEventKind,
} from "../../../shared/demoVideo/demoContract";
import { demoProofSentence, recordingStopSentence } from "../../../shared/demoVideo/demoProofText";
import {
  BUILT_IN_BROWSER_MAX_RECORDING_MS,
  type BuiltInBrowserRecordingEndedBy,
  type BuiltInBrowserStartRecordingArgs,
  type BuiltInBrowserStartRecordingResult,
  type BuiltInBrowserStatus,
  type BuiltInBrowserStopRecordingArgs,
  type BuiltInBrowserStopRecordingResult,
  type ComputerUseArtifactIngestionRequest,
  type ComputerUseArtifactOwner,
} from "../../../shared/types";
import {
  createAppControlScreencastRecorderHost,
  type AppControlScreencastRecordingFinish,
} from "../appControl/appControlScreencastRecorderHost";
import { normalizeBuiltInBrowserRecordingFps } from "../builtInBrowser/builtInBrowserCapabilities";
import { createComputerUseArtifactPath } from "../computerUse/localComputerUse";
import { createDemoEngineSet } from "../demoVideo/demoEngines";
import { rawPathFor, recordingCapMsFor, watchDemoRecording } from "../demoVideo/demoRecordingGuard";
import { demoLengths, produceDemoVideo } from "../demoVideo/demoRenderService";
import { demoTrackRegistry } from "../demoVideo/demoTrackRegistry";
import type { Logger } from "../logging/logger";
import type { CdpCommandChannel } from "../shared/cdpClient";
import { base64ImageDimensions } from "../shared/imageDimensions";
import { nowIso } from "../shared/utils";
import { withTimeout } from "../shared/withTimeout";

const SCREENCAST_PARAMS = {
  format: "jpeg",
  quality: 80,
  maxWidth: 1920,
  maxHeight: 1200,
  everyNthFrame: 1,
} as const;

export type UserBrowserRecordingTarget = {
  chatSessionId: string;
  targetId: string;
  url: string;
  title: string;
  laneScreenLaneId: string | null;
  page: CdpCommandChannel;
  ensurePageEnabled: () => Promise<void>;
};

export type UserBrowserRecordingDeps = {
  projectRoot: string;
  logger: Logger;
  getChromiumDemoEngine?: (() => DemoEngine | null) | null;
  getChromiumUnavailableReason?: (() => string | null) | null;
  ingestArtifacts?: ((request: ComputerUseArtifactIngestionRequest) =>
    | Promise<{ artifacts?: Array<{ id?: string }> } | null | undefined>
    | { artifacts?: Array<{ id?: string }> }
    | null
    | undefined) | null;
  resolveChatLaneId?: ((chatSessionId: string) => Promise<string | null>) | null;
};

type AutoEndedBy = Extract<BuiltInBrowserRecordingEndedBy, "max_duration" | "idle" | "disk">;
type FinishedRecording = Omit<BuiltInBrowserStopRecordingResult, "status">;

type ActiveRecording = {
  id: string;
  chatSessionId: string;
  targetId: string;
  trackKey: string;
  finalPath: string;
  rawPath: string;
  fps: number;
  caption: string | null;
  plain: boolean;
  laneId: string | null;
  startedAt: string;
  maxDurationMs: number;
  page: CdpCommandChannel;
  unsubscribeFrame: () => void;
  unsubscribeLoadStart: () => void;
  unsubscribeLoadEnd: () => void;
  stopLimitWatch: () => void;
  capTimer: ReturnType<typeof setTimeout> | null;
  finishing: Promise<FinishedRecording> | null;
  aborted: boolean;
};

function optionalFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeRelative(value: string): string {
  return value.replace(/\\/g, "/");
}

function userBrowserRecordingKey(chatSessionId: string, recordingId: string): string {
  return `user-browser:${chatSessionId}:${recordingId}`;
}

function buildAttachedBrowserStatus(
  target: UserBrowserRecordingTarget,
  projectRoot: string,
  recording: { startedAt: string; fps: number } | null,
): BuiltInBrowserStatus {
  const tab = {
    id: target.targetId,
    url: target.url,
    title: target.title,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    ownerLaneId: target.laneScreenLaneId,
    ownerChatSessionId: target.chatSessionId,
    recording,
  };
  return {
    attached: true,
    partition: "user-browser",
    storageProfileKey: "global",
    collectionKey: projectRoot,
    collectionProjectRoot: projectRoot,
    persistentProfile: true,
    visible: true,
    bounds: { x: 0, y: 0, width: 1280, height: 800 },
    activeTabId: target.targetId,
    tabs: [tab as BuiltInBrowserStatus["tabs"][number]],
    tabCount: 1,
    tabLimit: 1,
    url: target.url,
    title: target.title,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    isInspecting: false,
    hasSelection: false,
    ownerLaneId: target.laneScreenLaneId,
    ownerChatSessionId: target.chatSessionId,
    ownerClaimedAt: null,
    ownerLastActiveAt: nowIso(),
    ownerLeaseExpiresAt: null,
  };
}

export function createUserBrowserRecordingController(deps: UserBrowserRecordingDeps) {
  const recorder = createAppControlScreencastRecorderHost({ logger: deps.logger });
  const engineSet = createDemoEngineSet({
    logger: deps.logger,
    getChromiumDemoEngine: deps.getChromiumDemoEngine ?? null,
    getChromiumUnavailableReason: deps.getChromiumUnavailableReason ?? null,
  });

  const activeByChat = new Map<string, ActiveRecording>();
  const startingByChat = new Map<string, { aborted: boolean }>();
  const stoppingByChat = new Map<string, Promise<FinishedRecording>>();
  const uncollectedByChat = new Map<string, FinishedRecording>();
  let disposed = false;

  const pushJpegFrame = (
    trackKey: string,
    target: Pick<UserBrowserRecordingTarget, "targetId" | "laneScreenLaneId">,
    base64Data: string,
    metadata?: { deviceWidth?: number; deviceHeight?: number; pageScaleFactor?: number; timestamp?: number },
  ): void => {
    const dims = base64ImageDimensions(base64Data);
    const viewportWidth = typeof metadata?.deviceWidth === "number" && metadata.deviceWidth > 0
      ? metadata.deviceWidth
      : dims?.width ?? 0;
    const viewportHeight = typeof metadata?.deviceHeight === "number" && metadata.deviceHeight > 0
      ? metadata.deviceHeight
      : dims?.height ?? 0;
    const bitmapWidth = dims?.width ?? viewportWidth;
    const bitmapHeight = dims?.height ?? viewportHeight;
    const scaleX = viewportWidth > 0 && bitmapWidth > 0 ? bitmapWidth / viewportWidth : 1;
    const scaleY = viewportHeight > 0 && bitmapHeight > 0 ? bitmapHeight / viewportHeight : scaleX;
    const devicePixelRatio = typeof metadata?.pageScaleFactor === "number" && metadata.pageScaleFactor > 0
      ? metadata.pageScaleFactor
      : scaleX || 1;
    recorder.pushFrame(trackKey, {
      sessionId: target.targetId,
      laneId: target.laneScreenLaneId ?? "user-browser",
      cdpTargetId: target.targetId,
      data: base64Data,
      mimeType: "image/jpeg",
      width: Math.round(bitmapWidth),
      height: Math.round(bitmapHeight),
      scale: scaleX || 1,
      viewportWidth: Math.round(viewportWidth),
      viewportHeight: Math.round(viewportHeight),
      devicePixelRatio,
      scaleX,
      scaleY,
      capturedAt: typeof metadata?.timestamp === "number"
        ? new Date(metadata.timestamp * 1000).toISOString()
        : nowIso(),
    });
  };

  const cleanupTimersAndStream = (entry: ActiveRecording): void => {
    if (entry.capTimer) {
      clearTimeout(entry.capTimer);
      entry.capTimer = null;
    }
    entry.stopLimitWatch();
    entry.unsubscribeFrame();
    entry.unsubscribeLoadStart();
    entry.unsubscribeLoadEnd();
  };

  const finishRecording = (
    entry: ActiveRecording,
    endedBy: AutoEndedBy | null,
    plainOverride: boolean | null = null,
  ): Promise<FinishedRecording> => {
    if (entry.finishing) return entry.finishing;
    const run = (async (): Promise<FinishedRecording> => {
      if (activeByChat.get(entry.chatSessionId) === entry) {
        activeByChat.delete(entry.chatSessionId);
      }
      cleanupTimersAndStream(entry);
      await withTimeout(entry.page.send("Page.stopScreencast").catch(() => {}), 2_000).catch(() => {});

      let stopped: AppControlScreencastRecordingFinish;
      try {
        stopped = await recorder.stop(entry.trackKey) as AppControlScreencastRecordingFinish;
      } catch (error) {
        demoTrackRegistry.discard(entry.trackKey);
        throw error;
      }

      if (stopped.firstFrameAtMs != null) {
        demoTrackRegistry.markFirstFrame(entry.trackKey, stopped.firstFrameAtMs);
      }
      const track = demoTrackRegistry.end(entry.trackKey, {
        durationSeconds: Math.max(0, stopped.durationMs / 1000),
      });

      const rawFilePath = stopped.rawPath ?? stopped.filePath;
      const plain = plainOverride ?? entry.plain;
      let produced;
      try {
        produced = await produceDemoVideo({
          rawPath: rawFilePath,
          outputPath: entry.finalPath,
          track,
          plain,
          engines: engineSet.engines(),
          missingEngineReason: engineSet.missingEngineReason?.() ?? null,
          logger: deps.logger,
        });
      } catch (error) {
        // `.aderaw` cannot be played directly; never leave an orphaned raw file on disk.
        await fs.promises.rm(rawFilePath, { force: true }).catch(() => {});
        throw error;
      }

      const lengths = demoLengths(produced.metadata);
      const durationMs = lengths.durationMs > 0 ? lengths.durationMs : stopped.durationMs;
      const stopReason: "requested" | "cap" | "idle" | "disk" = endedBy
        ? (endedBy === "max_duration" ? "cap" : endedBy)
        : "requested";

      let proofArtifactId: string | null = null;
      if (endedBy && entry.caption && produced.path && deps.ingestArtifacts) {
        const owners: ComputerUseArtifactOwner[] = [];
        if (entry.laneId) owners.push({ kind: "lane", id: entry.laneId, relation: "attached_to" });
        if (entry.chatSessionId) owners.push({ kind: "chat_session", id: entry.chatSessionId, relation: "attached_to" });
        if (owners.length > 0) {
          try {
            const description = [
              entry.caption,
              demoProofSentence(produced.metadata),
              recordingStopSentence(stopReason, entry.maxDurationMs),
            ].filter(Boolean).join(" ");
            const filed = await deps.ingestArtifacts({
              backend: { name: "ade-browser", style: "manual", toolName: "browser record" },
              callerRoot: deps.projectRoot,
              provenance: {
                source: "ade-recorder",
                recordedFrom: entry.startedAt,
                recordedTo: nowIso(),
              },
              inputs: [{
                kind: "video_recording",
                title: entry.caption,
                description,
                path: produced.path,
                metadata: {
                  durationMs,
                  stopReason,
                  demo: produced.metadata,
                },
              }],
              owners,
            });
            proofArtifactId = filed?.artifacts?.[0]?.id ?? null;
          } catch (error) {
            deps.logger.warn("user_browser.recording_auto_proof_failed", {
              chatSessionId: entry.chatSessionId,
              endedBy,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }

      const relativePath = path.isAbsolute(deps.projectRoot)
        ? normalizeRelative(path.relative(deps.projectRoot, produced.path))
        : null;
      const finished: FinishedRecording = {
        tabId: entry.targetId,
        path: produced.path,
        relativePath,
        durationMs,
        fps: entry.fps,
        frameCount: stopped.frameCount,
        format: "mp4",
        mimeType: "video/mp4",
        caption: entry.caption,
        stopReason,
        ...(proofArtifactId ? { proofArtifactId } : {}),
        manifestPath: null,
        demo: produced.metadata,
      };
      if (endedBy) {
        uncollectedByChat.set(entry.chatSessionId, finished);
      }
      return finished;
    })();
    entry.finishing = run;
    stoppingByChat.set(entry.chatSessionId, run);
    const forget = (): void => {
      if (stoppingByChat.get(entry.chatSessionId) === run) {
        stoppingByChat.delete(entry.chatSessionId);
      }
    };
    run.then(forget, forget);
    return run;
  };

  const startRecording = async (
    target: UserBrowserRecordingTarget,
    input: BuiltInBrowserStartRecordingArgs & { keepIdle?: boolean | null; maxSeconds?: number | null; laneId?: string | null } = {},
  ): Promise<BuiltInBrowserStartRecordingResult> => {
    if (disposed) {
      throw new Error("The browser recording controller has been disposed.");
    }
    if (activeByChat.has(target.chatSessionId) || startingByChat.has(target.chatSessionId)) {
      throw new Error(`Browser tab ${target.targetId} is already recording. Stop the current recording first.`);
    }
    const fps = normalizeBuiltInBrowserRecordingFps(input.fps);
    const caption = stringOrNull(input.caption);
    const plain = input.plain === true || input.keepIdle === true;
    const requestedMaxSeconds = optionalFiniteNumber(input.maxSeconds);
    const maxDurationMs = requestedMaxSeconds != null
      ? Math.min(recordingCapMsFor(requestedMaxSeconds), BUILT_IN_BROWSER_MAX_RECORDING_MS)
      : BUILT_IN_BROWSER_MAX_RECORDING_MS;

    const startToken = { aborted: false };
    startingByChat.set(target.chatSessionId, startToken);
    const checkAborted = (): void => {
      if (startToken.aborted || disposed) {
        throw new Error(`Browser recording for tab ${target.targetId} was cancelled while starting.`);
      }
    };

    const recordingId = `rec-${Date.now()}-${randomUUID()}`;
    const trackKey = userBrowserRecordingKey(target.chatSessionId, recordingId);
    const finalPath = createComputerUseArtifactPath(deps.projectRoot, "browser-recording", "mp4");
    const rawPath = rawPathFor(finalPath, DEMO_RAW_FILE_EXTENSION);
    let laneId = stringOrNull(input.laneId) ?? target.laneScreenLaneId;
    if (!laneId && deps.resolveChatLaneId) {
      laneId = await deps.resolveChatLaneId(target.chatSessionId).catch(() => null);
    }

    let unsubscribeFrame: (() => void) | null = null;
    let unsubscribeLoadStart: (() => void) | null = null;
    let unsubscribeLoadEnd: (() => void) | null = null;
    let recorderStarted = false;
    try {
      checkAborted();
      await target.ensurePageEnabled();
      checkAborted();
      demoTrackRegistry.begin(trackKey, {
        surface: "browser",
        chatSessionId: target.chatSessionId,
        laneId,
      });
      await fs.promises.mkdir(path.dirname(rawPath), { recursive: true });
      const started = await recorder.start({ key: trackKey, filePath: rawPath, fps, keepIdle: true });
      recorderStarted = true;
      checkAborted();
      engineSet.prepare?.();

      unsubscribeFrame = target.page.on("Page.screencastFrame", (params) => {
        if (!isRecord(params)) return;
        const sessionId = typeof params.sessionId === "number" ? params.sessionId : null;
        if (sessionId != null) {
          void target.page.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
        }
        const data = typeof params.data === "string" ? params.data : "";
        if (!data) return;
        const meta = isRecord(params.metadata) ? params.metadata : undefined;
        pushJpegFrame(trackKey, target, data, meta as { deviceWidth?: number; deviceHeight?: number; pageScaleFactor?: number; timestamp?: number });
      });
      unsubscribeLoadStart = target.page.on("Page.frameStartedLoading", () => {
        demoTrackRegistry.noteLoad(trackKey, "start");
      });
      unsubscribeLoadEnd = target.page.on("Page.frameStoppedLoading", () => {
        demoTrackRegistry.noteLoad(trackKey, "end");
      });

      // Seed the first frame immediately so static pages never end with 0 frames.
      const seed = await withTimeout(
        target.page.send<{ data?: string }>("Page.captureScreenshot", { format: "jpeg", quality: SCREENCAST_PARAMS.quality }).catch(() => null),
        5_000,
      ).catch(() => null);
      checkAborted();
      if (seed && typeof seed.data === "string" && seed.data.length > 0) {
        pushJpegFrame(trackKey, target, seed.data);
      }

      await target.page.send("Page.startScreencast", SCREENCAST_PARAMS);
      checkAborted();

      const startedAt = nowIso();
      const entry: ActiveRecording = {
        id: recordingId,
        chatSessionId: target.chatSessionId,
        targetId: target.targetId,
        trackKey,
        finalPath,
        rawPath: started.filePath,
        fps,
        caption,
        plain,
        laneId,
        startedAt,
        maxDurationMs,
        page: target.page,
        unsubscribeFrame,
        unsubscribeLoadStart,
        unsubscribeLoadEnd,
        stopLimitWatch: () => {},
        capTimer: null,
        finishing: null,
        aborted: false,
      };

      entry.stopLimitWatch = watchDemoRecording({
        key: trackKey,
        rawPath: started.filePath,
        logger: deps.logger,
        idleStop: Boolean(target.chatSessionId),
        onLimit: (limit) => {
          void finishRecording(entry, limit).catch((error) => {
            deps.logger.warn("user_browser.recording_limit_stop_failed", {
              chatSessionId: target.chatSessionId,
              limit,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        },
      });
      entry.capTimer = setTimeout(() => {
        void finishRecording(entry, "max_duration").catch((error) => {
          deps.logger.warn("user_browser.recording_max_duration_stop_failed", {
            chatSessionId: target.chatSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }, maxDurationMs);
      entry.capTimer.unref?.();

      uncollectedByChat.delete(target.chatSessionId);
      activeByChat.set(target.chatSessionId, entry);
      const recording = { startedAt, fps };
      return {
        tabId: target.targetId,
        recording,
        status: buildAttachedBrowserStatus(target, deps.projectRoot, recording),
      };
    } catch (error) {
      unsubscribeFrame?.();
      unsubscribeLoadStart?.();
      unsubscribeLoadEnd?.();
      if (recorderStarted) recorder.cancel?.(trackKey);
      demoTrackRegistry.discard(trackKey);
      void target.page.send("Page.stopScreencast").catch(() => {});
      throw error;
    } finally {
      if (startingByChat.get(target.chatSessionId) === startToken) {
        startingByChat.delete(target.chatSessionId);
      }
    }
  };

  const stopRecording = async (
    target: UserBrowserRecordingTarget,
    input: BuiltInBrowserStopRecordingArgs & { keepIdle?: boolean | null } = {},
  ): Promise<BuiltInBrowserStopRecordingResult> => {
    const entry = activeByChat.get(target.chatSessionId);
    if (!entry) {
      const inFlight = stoppingByChat.get(target.chatSessionId);
      if (inFlight) {
        const finished = await inFlight;
        uncollectedByChat.delete(target.chatSessionId);
        return {
          ...finished,
          status: buildAttachedBrowserStatus(target, deps.projectRoot, null),
        };
      }
      const uncollected = uncollectedByChat.get(target.chatSessionId);
      if (uncollected) {
        uncollectedByChat.delete(target.chatSessionId);
        return {
          ...uncollected,
          status: buildAttachedBrowserStatus(target, deps.projectRoot, null),
        };
      }
      throw new Error(`Browser tab ${target.targetId} is not recording.`);
    }
    const plainOverride = typeof input.plain === "boolean"
      ? input.plain
      : (typeof input.keepIdle === "boolean" ? input.keepIdle : null);
    const finished = await finishRecording(entry, null, plainOverride);
    uncollectedByChat.delete(target.chatSessionId);
    return {
      ...finished,
      status: buildAttachedBrowserStatus(target, deps.projectRoot, null),
    };
  };

  const noteAction = (chatSessionId: string, method: string): void => {
    const entry = activeByChat.get(chatSessionId);
    if (!entry) return;
    const kindMap: Record<string, DemoTrackEventKind> = {
      click: "click",
      hover: "hover",
      typeText: "type",
      fill: "type",
      clear: "type",
      signin: "type",
      signup: "type",
      dispatchKey: "key",
      scroll: "scroll",
      navigate: "navigate",
      reload: "navigate",
      goBack: "navigate",
      goForward: "navigate",
    };
    const kind = kindMap[method];
    if (!kind) return;
    demoTrackRegistry.note(entry.trackKey, { kind, by: "agent" });
  };

  const abortForChat = (chatSessionId: string): void => {
    const starting = startingByChat.get(chatSessionId);
    if (starting) starting.aborted = true;
    uncollectedByChat.delete(chatSessionId);
    const entry = activeByChat.get(chatSessionId);
    if (!entry) return;
    activeByChat.delete(chatSessionId);
    if (entry.aborted || entry.finishing) return;
    entry.aborted = true;
    cleanupTimersAndStream(entry);
    void entry.page.send("Page.stopScreencast").catch(() => {});
    recorder.cancel?.(entry.trackKey);
    demoTrackRegistry.discard(entry.trackKey);
  };

  const dispose = (): void => {
    disposed = true;
    for (const token of startingByChat.values()) {
      token.aborted = true;
    }
    for (const chatSessionId of [...activeByChat.keys()]) {
      abortForChat(chatSessionId);
    }
    uncollectedByChat.clear();
    recorder.dispose();
  };

  return {
    startRecording,
    stopRecording,
    noteAction,
    abortForChat,
    isRecording: (chatSessionId: string): boolean => activeByChat.has(chatSessionId),
    dispose,
  };
}
