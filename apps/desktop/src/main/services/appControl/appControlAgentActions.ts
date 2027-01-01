import {
  checkAndSetStructuredInputValueExpression,
  editableFocus,
  requireEditingFocus,
  viewportMetrics,
  webGeometry,
  dragPath,
  drawPath,
  finishWheelScroll,
  scrollEffect,
  scrollProbeAnswer,
  scrollProbeSource,
  type ScrollProbeAnswer,
  type ScrollProbePhase,
} from "../builtInBrowser/webInput";
import { pageGuard, settleDomPage, settlePage, validatePageGuardValue } from "../builtInBrowser/builtInBrowserSettle";
import { normalizeDomSettleQuietMs } from "../cua/watch/domSettle";
import { AdeExpectedError } from "../../../shared/expectedError";
import { isProgrammingError } from "../../../shared/sentry/expectedFailure";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  AppControlActionTraceEntry,
  AppControlAgentActionArgs,
  AppControlAgentActionResult,
  AppControlAgentClearArgs,
  AppControlAgentClickArgs,
  AppControlAgentFillArgs,
  AppControlAgentHoverArgs,
  AppControlAgentPressArgs,
  AppControlAgentScrollArgs,
  AppControlAgentTypeArgs,
  AppControlAgentWaitArgs,
  AppControlSettleArgs,
  AppControlSettleResult,
  AppControlCoordinateSpace,
  AppControlDiagnostics,
  AppControlDomSnapshot,
  AppControlElementSnapshot,
  AppControlElementTargetArgs,
  AppControlObservation,
  AppControlObservationElementMap,
  AppControlObservationArgs,
  AppControlScreencastFrame,
  AppControlScreenshot,
  AppControlSession,
  AppControlSessionTargetArgs,
  AppControlTraceArgs,
  AppControlTraceResult,
} from "../../../shared/types";
import { APP_CONTROL_SCROLL_MAX_PX } from "../../../shared/types/appControl";
import {
  AGENT_DOM_COLLECTOR_FUNCTION,
  AGENT_ELEMENT_MAP_OVERLAY_FUNCTION,
  agentWaitPollIntervalMs,
  isWindowCloseKeyEvents,
  keyEventsForAgentInput,
  observedTargetBindingForCollector,
  parseObservationElementHandle,
  sanitizeObservationPathSegment,
  verifyAgentElementTarget,
  type ObservedHandleBinding,
} from "../../../shared/agentObservation";
// Aliased at the import, not re-exported through `appControlObservations`, so
// the shared origin is visible at the use site — same idiom the browser service
// uses for the same three symbols.
import {
  agentActionEffect,
  agentHasElementTarget as hasElementTarget,
  applyAgentObservationHandles as applyObservationHandles,
  createAgentActionEffectTracker,
  noteAgentActionBaseline,
  noteAgentActionResolved,
  resolveAgentElementLocator,
  type AgentActionEffectTracker,
} from "../../../shared/agentObservationNormalizers";
import {
  pruneAgentObservationCacheRoot as pruneObservationCacheRoot,
  pruneAgentObservationDirectory as pruneObservationDirectory,
} from "../shared/agentObservationCache";
import {
  APP_CONTROL_OBSERVATION_CACHE_DIR,
  APP_CONTROL_OBSERVATION_MAX_AGE_MS,
  MAX_APP_CONTROL_TRACE_ENTRIES,
  MAX_ELEMENT_MAP_ELEMENTS,
  actionTargetForTrace,
  decodeObservationDataUrl,
  finiteNumber,
  isRecord,
  normalizeActionObserveDelayMs,
  normalizeDomSnapshot,
  normalizeElementSnapshot,
  normalizeNetworkIdleMs,
  normalizeObservationKeepCount,
  normalizeObservationMaxElements,
  normalizePositiveInteger,
  normalizeTraceLimit,
  normalizeWaitTimeoutMs,
  observationDirectory,
  optionalFiniteNumber,
  stringOrNull,
} from "./appControlObservations";
import type { Logger } from "../logging/logger";
import { nowIso, secureMkdirWithinRoot, secureWriteFileWithinRoot, readFileWithinRootSecure } from "../shared/utils";
import type { DemoTrackEventKind } from "../../../shared/demoVideo/demoContract";
import {
  demoElementLabel,
  demoTypedLabel,
  noteDemoPageAction,
  type DemoPageActionTarget,
} from "../demoVideo/demoTrackTargets";
import { demoTypingPlan, typeDemoText } from "../demoVideo/demoPacing";
import { appControlRecordingKey } from "./appControlRecording";
import { isAtOwnPlace, resolveProjectAdeDir } from "../../../shared/adeDirNames";
import {
  keyMayBuy,
  purchaseProbeExpression,
  purchaseStepOfProbe,
  withPurchaseGuard,
  type PurchaseStep,
} from "../../../shared/purchaseGuard";

/**
 * App Control's agent action model.
 *
 * Mirrors the built-in browser: `observe` returns optional pixels and a bounded
 * element list carrying stable `obs-…:e:N` handles, and every action resolves
 * its target, scrolls it into view, focuses it, refuses disabled targets,
 * records a bounded per-session trace entry, and answers with a fresh
 * post-action observation, the element it hit, and whether anything changed.
 *
 * The legacy `click` / `typeText` / `scroll` / `dispatchKey` primitives stay in
 * `appControlService` for the renderer's live-frame input; these are the agent
 * surface. It lives in its own module because it is one coherent
 * responsibility that talks to the session machinery through the narrow
 * {@link AppControlAgentActionDeps} seam — the same split the directory already
 * uses for `appControlLaunchCommand` and `appControlObservations`, and the one
 * `appControlAgentActions.test.ts` was already named after.
 */

/** The slice of the service's CDP client this surface uses. */
export type AppControlAgentCdpClient = {
  send: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
  on?: (method: string, listener: (params: unknown) => void) => () => void;
};

type CdpRuntimeEvaluateResponse<T> = {
  result?: { type?: string; value?: T; description?: string };
  exceptionDetails?: unknown;
};

type CdpScreenshotResponse = { data: string };

/** Everything the agent surface needs from the session machinery around it. */
export type AppControlAgentActionDeps<TClient extends AppControlAgentCdpClient = AppControlAgentCdpClient> = {
  logger: Logger;
  /** The session's project root, falling back to the service's. */
  resolveProjectRoot: (sessionProjectRoot: string | null | undefined) => string;
  getActiveSession: () => AppControlSession | null;
  updateSession: (patch: Partial<AppControlSession>) => AppControlSession | null;
  /** Runs `fn` against a connected CDP client, reusing the screencast socket when it fits. */
  withCdp: <T>(fn: (client: TClient, session: AppControlSession) => Promise<T>) => Promise<T>;
  enablePageDomain: (client: TClient) => Promise<void>;
  /** Only App Control windows need an initial frame. Leave attached browser tabs alone. */
  paintHiddenWindow?: boolean;
  normalizeViewportPoint: (
    client: TClient,
    point: { x: number; y: number; scale?: number | null; coordinateSpace?: AppControlCoordinateSpace | null },
  ) => Promise<{ x: number; y: number }>;
  /** Current console/network error tallies, snapshotted for an observation. */
  snapshotDiagnostics: () => AppControlDiagnostics;
  /** True when no request is in flight and none finished within `idleMs`. */
  isNetworkIdle: (idleMs: number) => boolean;
  /**
   * Most recent screencast frame, used only as a fallback when a full-fidelity
   * `Page.captureScreenshot` is unavailable. Owned by the service because the
   * live-frame pipeline writes it.
   */
  getLastScreencastFrame: () => AppControlScreencastFrame | null;
  imageDimensions: (buffer: Buffer) => { width: number; height: number } | null;
  /**
   * Project-relative directory for scratch observations. Defaults to App
   * Control's own; the user-browser attachment keeps its observations apart.
   */
  observationCacheDir?: string;
  secureObservationRoot?: string;
};

/** One capture; a page in mid-change never answers it. */
const SCREENSHOT_TIMEOUT_MS = 4_000;
const EPHEMERAL_IMAGE_JPEG_QUALITY = 72;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Two decimal places: CDP coordinates are floats and traces are read by humans. */
function round(value: number): number {
  return Math.round(value * 100) / 100;
}

export function createAppControlAgentActions<TClient extends AppControlAgentCdpClient>(
  deps: AppControlAgentActionDeps<TClient>,
) {
  // Bounded per-session ledger of what the agent did, read by `getTrace`, the
  // Work-tab corner card and `ade app-control proof`.
  let actionTrace: AppControlActionTraceEntry[] = [];
  // Last page identity an observation (or a wait) actually saw. The trace's
  // before/after pair is the only place these are read from.
  let lastObservedUrl: string | null = null;
  let lastObservedTitle: string | null = null;
  let paintedDocument: { targetId: string | null; timeOrigin: number } | null = null;
  const recentObservationsBySession = new Map<string, Map<string, AppControlObservation>>();
  const knownObservationDirs = new Set<string>();

  const agentSessionFor = (input: AppControlSessionTargetArgs = {}): AppControlSession => {
    const activeSession = deps.getActiveSession();
    if (!activeSession) throw new Error("No active App Control session. Launch or connect first.");
    const requested = stringOrNull(input.sessionId);
    if (requested && requested !== activeSession.id) {
      throw new Error(`App Control session '${requested}' is not the active session.`);
    }
    return activeSession;
  };

  const observationRootFor = (session: AppControlSession): string => {
    const projectRoot = deps.resolveProjectRoot(session.projectRoot);
    return path.join(resolveProjectAdeDir(projectRoot), deps.observationCacheDir ?? APP_CONTROL_OBSERVATION_CACHE_DIR);
  };

  const evaluatePage = (client: TClient) => async (expression: string) => {
    const reply = await client.send<CdpRuntimeEvaluateResponse<unknown>>("Runtime.evaluate", {
      expression, returnByValue: true, awaitPromise: true, silent: true,
    });
    if (reply.exceptionDetails) throw new Error("App Control page evaluation failed.");
    return reply.result?.value;
  };

  const evaluateAgentDom = async (
    client: TClient,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const expression = `(${AGENT_DOM_COLLECTOR_FUNCTION})(${JSON.stringify(payload)})`;
    const evaluated = await client.send<CdpRuntimeEvaluateResponse<unknown>>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      silent: true,
    });
    if (evaluated.exceptionDetails) {
      throw new Error("App Control DOM evaluation failed in the controlled app.");
    }
    const value = evaluated.result?.value;
    return isRecord(value) ? value : {};
  };

  const evaluateElementMapOverlay = async (
    client: TClient,
    payload: Record<string, unknown>,
  ): Promise<void> => {
    const expression = `(${AGENT_ELEMENT_MAP_OVERLAY_FUNCTION})(${JSON.stringify(payload)})`;
    await client.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      silent: true,
    });
  };

  const normalizeElementWithContext = (value: unknown): AppControlElementSnapshot | null => {
    const normalized = normalizeElementSnapshot(value);
    if (!normalized) return null;
    const raw = isRecord(value) ? value : {};
    const context = stringOrNull(raw.context);
    const editable = raw.editable === true ? true : undefined;
    const rawOptions = Array.isArray(raw.options) ? raw.options : null;
    const options = rawOptions
      ? rawOptions
          .filter((opt): opt is Record<string, unknown> => isRecord(opt))
          .slice(0, 24)
          .map((opt) => ({
            value: typeof opt.value === "string" ? opt.value.slice(0, 80) : "",
            label: typeof opt.label === "string" ? opt.label.slice(0, 80) : "",
          }))
          .filter((opt) => opt.value.length > 0 || opt.label.length > 0)
      : undefined;
    return {
      ...normalized,
      ...(context ? { context } : {}),
      ...(editable ? { editable } : {}),
      ...(options && options.length > 0 ? { options } : {}),
    };
  };

  const normalizeDomWithContext = (value: unknown): AppControlDomSnapshot | null => {
    const normalized = normalizeDomSnapshot(value);
    if (!normalized) return null;
    const raw = isRecord(value) ? value : {};
    const rawElements = Array.isArray(raw.elements) ? raw.elements : null;
    const elements = rawElements
      ? rawElements
          .map(normalizeElementWithContext)
          .filter((entry): entry is AppControlElementSnapshot => Boolean(entry))
      : normalized.elements;
    const timeOrigin = typeof raw.timeOrigin === "number" && Number.isFinite(raw.timeOrigin)
      ? raw.timeOrigin
      : undefined;
    return {
      ...normalized,
      elements,
      ...(timeOrigin !== undefined ? { timeOrigin } : {}),
    };
  };

  const readAgentDomSnapshotWithMetrics = async (
    client: TClient,
    input: AppControlObservationArgs,
    includePageGuard = false,
  ): Promise<{
    snapshot: AppControlDomSnapshot | null;
    viewportMetrics: Record<string, unknown> | null;
    pageGuard?: unknown;
  }> => {
    const result = await evaluateAgentDom(client, {
      maxElements: normalizeObservationMaxElements(input.maxElements),
      ...(includePageGuard ? { includePageGuard: true } : {}),
    });
    return {
      snapshot: normalizeDomWithContext(result.snapshot),
      viewportMetrics: isRecord(result.viewportMetrics) ? result.viewportMetrics : null,
      ...(includePageGuard ? { pageGuard: result.pageGuard } : {}),
    };
  };

  const captureElementMapScreenshot = async (
    client: TClient,
    session: AppControlSession,
    dom: AppControlDomSnapshot,
  ): Promise<AppControlScreenshot | null> => {
    if (!dom.elements.length) return null;
    await evaluateElementMapOverlay(client, { elements: dom.elements.slice(0, MAX_ELEMENT_MAP_ELEMENTS) });
    try {
      return await capturePageScreenshotForObservation(client, session);
    } finally {
      await evaluateElementMapOverlay(client, { clear: true }).catch(() => {});
    }
  };

  const captureFrame = async (
    client: TClient,
    format: "png" | "jpeg",
    firstPixelOnly = false,
  ): Promise<CdpScreenshotResponse> => {
    await deps.enablePageDomain(client);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopListening: (() => void) | undefined;
    try {
      return await Promise.race([
        client.send<CdpScreenshotResponse>("Page.captureScreenshot", {
          format,
          ...(format === "jpeg" ? { quality: EPHEMERAL_IMAGE_JPEG_QUALITY } : {}),
          fromSurface: true,
          ...(firstPixelOnly ? {
            clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 },
            captureBeyondViewport: false,
          } : {}),
        }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`Page.captureScreenshot timed out after ${SCREENSHOT_TIMEOUT_MS}ms.`)), SCREENSHOT_TIMEOUT_MS);
          stopListening = client.on?.("Page.frameNavigated", (event) => {
            const frame = isRecord(event) && isRecord(event.frame) ? event.frame : null;
            if (frame && !frame.parentId) reject(new Error("The page changed during the screenshot."));
          });
        }),
      ]);
    } finally {
      clearTimeout(timer);
      stopListening?.();
    }
  };

  // Electron can accept pointer commands but drop them if a covered window
  // loaded without painting. Request one pixel before resolving the target.
  // Keep the window covered and discard the result. Never replay the input.
  const ensurePointerFrame = async (client: TClient, session: AppControlSession, input: AppControlAgentClickArgs) => {
    if (!deps.paintHiddenWindow) return;
    const read = evaluatePage(client);
    const identity = "[performance.timeOrigin, location.href]";
    const before = await read(
      `document.hidden && !performance.getEntriesByType('paint').length ? ${identity} : null`,
    );
    if (before === null) return;
    if (!Array.isArray(before) || typeof before[0] !== "number" || typeof before[1] !== "string") {
      throw new Error("Could not identify the page before the pointer action. Observe again.");
    }
    const [timeOrigin, url] = before;
    // Paint timing may be unavailable in a background document.
    if (paintedDocument && paintedDocument.targetId === session.cdpTargetId && paintedDocument.timeOrigin === timeOrigin) return;
    await checkDispatch(client, input);
    const frame = await captureFrame(client, "png", true).catch((error: unknown) => {
      if (error instanceof Error && error.message.includes("timed out")) return null;
      throw error;
    });
    if (!frame?.data) throw new Error("The covered page did not paint. No input was sent. Bring the window forward before clicking.");
    const after = await read(identity);
    if (!Array.isArray(after) || after[0] !== timeOrigin || after[1] !== url) {
      throw new Error("The page changed before the pointer action. Observe again.");
    }
    paintedDocument = { targetId: session.cdpTargetId, timeOrigin };
  };

  /**
   * Observations always want a fresh full-fidelity paint, so this forces
   * `Page.captureScreenshot` rather than reusing the throttled screencast
   * frame; the cached frame is only a fallback when capture is unavailable.
   */
  const capturePageScreenshotForObservation = async (
    client: TClient,
    session: AppControlSession,
    format: "png" | "jpeg" = "png",
  ): Promise<AppControlScreenshot> => {
    const capture = () => captureFrame(client, format);
    // Chromium never answers a capture of a page that is being replaced (a
    // click that opened another one); the page that replaced it answers.
    const response = await capture().catch(async () => {
      await settlePage(evaluatePage(client)).catch(() => {});
      return await capture();
    });
    const buffer = Buffer.from(response.data, "base64");
    const dimensions = deps.imageDimensions(buffer) ?? { width: 0, height: 0 };
    return {
      sessionId: session.id,
      cdpTargetId: session.cdpTargetId,
      capturedAt: nowIso(),
      width: dimensions.width,
      height: dimensions.height,
      dataUrl: `data:image/${format};base64,${response.data}`,
    };
  };

  const snapshotAgentDiagnostics = (): AppControlDiagnostics => deps.snapshotDiagnostics();

  const writeObservation = async (
    session: AppControlSession,
    screenshot: AppControlScreenshot | null,
    input: AppControlObservationArgs,
    dom: AppControlDomSnapshot | null,
    elementMapScreenshot: AppControlScreenshot | null,
    diagnostics: AppControlDiagnostics | null,
    geometry: ReturnType<typeof webGeometry>,
  ): Promise<AppControlObservation> => {
    const projectRoot = deps.resolveProjectRoot(session.projectRoot);
    const rootPath = observationRootFor(session);
    const keepCount = normalizeObservationKeepCount(input.keepCount);
    const id = `obs-${Date.now()}-${randomBytes(9).toString("base64url")}`;
    const dir = observationDirectory(rootPath, session.id);
    if (deps.secureObservationRoot && (!input.ephemeral || elementMapScreenshot)) {
      // Validate before pruning as well as writing. A redirected cache
      // must never turn retention cleanup into deletion of unrelated files.
      const root = deps.secureObservationRoot;
      const actual = secureMkdirWithinRoot(root, dir);
      if (actual !== path.resolve(fs.realpathSync(root), path.relative(root, dir))) {
        throw new Error("The browser observation cache cannot use a symbolic link.");
      }
    }
    const filePath = screenshot && !input.ephemeral ? path.join(dir, `${id}.png`) : null;
    const elementMapPath = path.join(dir, `${id}.map.png`);
    const jsonPath = path.join(dir, `${id}.json`);
    const image = screenshot && decodeObservationDataUrl(screenshot.dataUrl);
    const writeFileEnsuringDir = async (targetPath: string, data: Buffer | string): Promise<void> => {
      if (deps.secureObservationRoot) {
        secureWriteFileWithinRoot(deps.secureObservationRoot, targetPath, data, { mode: 0o600 });
        return;
      }
      if (!knownObservationDirs.has(dir)) {
        await fs.promises.mkdir(dir, { recursive: true });
        knownObservationDirs.add(dir);
      }
      try {
        await fs.promises.writeFile(targetPath, data);
      } catch (error) {
        knownObservationDirs.delete(dir);
        await fs.promises.mkdir(dir, { recursive: true });
        knownObservationDirs.add(dir);
        await fs.promises.writeFile(targetPath, data).catch(() => { throw error; });
      }
    };
    if (filePath && image) await writeFileEnsuringDir(filePath, image.buffer);
    const domWithHandles = dom && !input.ephemeral ? applyObservationHandles(dom, id) : dom;
    let elementMap: AppControlObservationElementMap | null = null;
    if (elementMapScreenshot) {
      const elementMapImage = decodeObservationDataUrl(elementMapScreenshot.dataUrl);
      await writeFileEnsuringDir(elementMapPath, elementMapImage.buffer);
      elementMap = {
        filePath: elementMapPath,
        relativePath: path.relative(projectRoot, elementMapPath),
        width: elementMapScreenshot.width,
        height: elementMapScreenshot.height,
        mimeType: elementMapImage.mimeType,
        elementCount: domWithHandles?.elements.length ?? 0,
        ...(input.includeDataUrl ? { dataUrl: elementMapScreenshot.dataUrl } : {}),
      };
    }
    let cleanup: AppControlObservation["cleanup"] = { keepCount, keptCount: 0, deletedCount: 0 };
    if (!input.ephemeral) {
      // Ordinary attachments can use an existing cache. Never follow a
      // redirected session or cache directory when deleting old observations.
      if (isAtOwnPlace(projectRoot, dir)) {
        const pruned = await pruneObservationDirectory(dir, Math.max(0, keepCount - 1));
        cleanup = { keepCount, keptCount: pruned.keptCount + 1, deletedCount: pruned.deletedCount };
      } else {
        cleanup.keptCount = 1;
      }
      if (isAtOwnPlace(projectRoot, rootPath)) {
        void pruneObservationCacheRoot(rootPath, APP_CONTROL_OBSERVATION_MAX_AGE_MS).catch(() => {});
      }
    }
    const observation: AppControlObservation = {
      ...geometry,
      ...(domWithHandles?.viewport ? { viewport: domWithHandles.viewport } : {}),
      id,
      sessionId: session.id,
      cdpTargetId: session.cdpTargetId,
      url: domWithHandles?.url ?? null,
      title: domWithHandles?.title ?? null,
      capturedAt: screenshot?.capturedAt ?? nowIso(),
      width: screenshot?.width ?? null,
      height: screenshot?.height ?? null,
      mimeType: image?.mimeType ?? null,
      filePath,
      relativePath: filePath && path.relative(projectRoot, filePath),
      ...(input.includeDataUrl && screenshot ? { dataUrl: screenshot.dataUrl } : {}),
      ...(domWithHandles ? { dom: domWithHandles } : {}),
      ...(elementMap ? { elementMap } : {}),
      ...(diagnostics ? { diagnostics } : {}),
      laneId: session.laneId,
      chatSessionId: session.chatSessionId,
      cleanup,
    };
    if (input.ephemeral) return observation;
    await writeFileEnsuringDir(jsonPath, `${JSON.stringify(observation)}\n`);
    let sessionCache = recentObservationsBySession.get(session.id);
    if (!sessionCache) {
      sessionCache = new Map();
      recentObservationsBySession.set(session.id, sessionCache);
    }
    sessionCache.set(id, observation);
    while (sessionCache.size > keepCount) {
      const oldest = sessionCache.keys().next().value;
      if (oldest) sessionCache.delete(oldest);
      else break;
    }
    return observation;
  };

  const observeWithClient = async (
    client: TClient,
    session: AppControlSession,
    input: AppControlObservationArgs,
  ): Promise<AppControlObservation> => {
    const wantsScreenshot = input.includeScreenshot !== false || input.includeElementMap || input.includeDataUrl || input.includeDom === false;
    const wantsBatchGuard = "batchGuard" in input;
    const before = wantsScreenshot && wantsBatchGuard ? await pageGuard(input, evaluatePage(client)) : undefined;
    let screenshot: AppControlScreenshot | null = null;
    if (wantsScreenshot) {
      try {
        screenshot = await capturePageScreenshotForObservation(client, session, input.ephemeral ? "jpeg" : "png");
      } catch (error) {
        const cached = deps.getLastScreencastFrame();
        if (cached?.sessionId === session.id) {
          screenshot = {
            sessionId: session.id,
            cdpTargetId: session.cdpTargetId,
            capturedAt: cached.capturedAt,
            width: cached.width,
            height: cached.height,
            dataUrl: `data:${cached.mimeType};base64,${cached.data}`,
          };
        } else if (input.includeDom === false) {
          throw error;
        } else {
          // The elements still answer what the page shows.
          deps.logger.warn("app_control.observe_screenshot_failed", { sessionId: session.id, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    const domRead = input.includeDom === false
      ? { snapshot: null, viewportMetrics: null, pageGuard: undefined }
      : await readAgentDomSnapshotWithMetrics(client, input, wantsBatchGuard).catch((error) => {
          if (!screenshot) throw new Error(`App Control DOM unavailable: ${error instanceof Error ? error.message : String(error)}`);
          deps.logger.debug?.("app_control.observe_dom_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
          return { snapshot: null, viewportMetrics: null, pageGuard: undefined };
        });
    const dom = domRead.snapshot;
    if (!screenshot && !dom) throw new Error("App Control DOM unavailable: no snapshot returned.");
    const elementMapScreenshot = input.includeElementMap && !input.ephemeral && dom
      ? await captureElementMapScreenshot(client, session, dom).catch((error) => {
          deps.logger.debug?.("app_control.observe_element_map_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
          return null;
        })
      : null;
    const diagnostics = input.includeDiagnostics === false ? null : snapshotAgentDiagnostics();
    const visibility = screenshot && await client
      .send("Runtime.evaluate", { expression: "document.visibilityState", returnByValue: true })
      .then((result) => (result as { result?: { value?: unknown } } | null)?.result?.value)
      .catch(() => null);
    const metrics = domRead.viewportMetrics ?? await evaluatePage(client)(viewportMetrics).catch(() => null);
    const geometry = webGeometry({
      ...(isRecord(metrics) ? metrics : {}),
      ...(dom?.viewport?.width ? { width: dom.viewport.width } : {}),
    }, screenshot?.width);
    const observation = await writeObservation(session, screenshot, input, dom, elementMapScreenshot, diagnostics, geometry);
    if (visibility === "hidden") {
      // Not written into the JSON on disk: it describes this capture's
      // conditions, and the caller reads it from the result.
      observation.warnings = [
        "The page reports document.visibilityState \"hidden\" (its window is covered or minimized). "
          + "The screenshot may be the last frame painted before that, and may not match the DOM. "
          + "Bring the window forward, or relaunch it through App Control, which passes "
          + "--disable-backgrounding-occluded-windows and --disable-renderer-backgrounding.",
      ];
    }
    if (observation.url) lastObservedUrl = observation.url;
    if (observation.title) lastObservedTitle = observation.title;
    const guard = domRead.pageGuard !== undefined
      ? validatePageGuardValue(input, domRead.pageGuard, before)
      : await pageGuard(input, evaluatePage(client), before);
    if (guard) Object.assign(observation, { batchGuard: guard });
    if (!input.ephemeral) deps.updateSession({ lastObservationId: observation.id });
    return observation;
  };

  const observe = async (input: AppControlObservationArgs = {}): Promise<AppControlObservation> => {
    agentSessionFor(input);
    return deps.withCdp((client, session) => observeWithClient(client, session, input));
  };

  const readObservationElementHandle = async (
    session: AppControlSession,
    handle: string,
  ): Promise<ObservedHandleBinding> => {
    const parsed = parseObservationElementHandle(handle);
    if (!parsed) {
      throw new Error("App Control element handle must look like obs-...:e:<index>.");
    }
    const cached = recentObservationsBySession.get(session.id)?.get(parsed.observationId);
    let parsedObservation: unknown = cached;
    if (!parsedObservation) {
      const jsonPath = path.join(
        observationDirectory(observationRootFor(session), session.id),
        `${sanitizeObservationPathSegment(parsed.observationId)}.json`,
      );
      try {
        parsedObservation = JSON.parse(deps.secureObservationRoot
          ? readFileWithinRootSecure(deps.secureObservationRoot, jsonPath).toString("utf8")
          : await fs.promises.readFile(jsonPath, "utf8"));
      } catch {
        throw new Error("App Control element handle expired or was pruned from scratch observations.");
      }
    }
    const record = isRecord(parsedObservation) ? parsedObservation : {};
    if (stringOrNull(record.sessionId) !== session.id) {
      throw new Error("App Control element handle belongs to a different session.");
    }
    // Observations are stored per session, but `switchWindow` moves the session
    // to a different CDP target without changing its id — so the session check
    // alone lets a handle minted in window A resolve against window B's DOM and
    // click whatever `button.danger` matches there, silently, with an `ok`
    // trace entry. Both the docs and the skill promise the handle stops
    // resolving; this is that promise.
    if (stringOrNull(record.cdpTargetId) !== session.cdpTargetId) {
      throw new Error(
        "App Control element handle belongs to a different window. Observe again after switching windows.",
      );
    }
    const dom = isRecord(record.dom) ? record.dom : {};
    const elements = Array.isArray(dom.elements)
      ? dom.elements
          .map(normalizeElementWithContext)
          .filter((entry): entry is AppControlElementSnapshot => Boolean(entry))
      : [];
    const element = elements.find((entry) => entry.index === parsed.index) ?? null;
    if (!element) {
      throw new Error("App Control element handle no longer points to a saved element.");
    }
    return {
      element,
      url: stringOrNull(dom.url) ?? stringOrNull(record.url),
      timeOrigin: typeof dom.timeOrigin === "number" && Number.isFinite(dom.timeOrigin) ? dom.timeOrigin : null,
    };
  };

  const elementLocatorForInput = async (
    session: AppControlSession,
    input: AppControlElementTargetArgs,
  ): Promise<{ locate: Record<string, unknown>; observed: ObservedHandleBinding | null }> => {
    let binding: ObservedHandleBinding | null = null;
    const resolved = await resolveAgentElementLocator(input, async (handle) => {
      binding = await readObservationElementHandle(session, handle);
      return binding.element;
    });
    return { locate: resolved.locate, observed: resolved.observed ? binding : null };
  };

  const checkDispatch = async (client: TClient, input: object) => {
    if ("batchGuard" in input && typeof input.batchGuard === "string") await pageGuard(input, evaluatePage(client));
  };

  const locateElementTarget = async (
    client: TClient,
    session: AppControlSession,
    input: AppControlElementTargetArgs & AppControlObservationArgs,
    options: { pointer?: boolean; focus?: boolean; select?: boolean; clear?: boolean; editableRequired?: boolean } = {},
    tracker: AgentActionEffectTracker | null = null,
  ): Promise<AppControlElementSnapshot> => {
    if (!hasElementTarget(input)) {
      throw new Error("App Control element target requires selector, text, testId, elementIndex, or handle.");
    }
    const { locate, observed } = await elementLocatorForInput(session, input);
    if (options.focus || options.clear) await checkDispatch(client, input);
    const expectedTarget = observedTargetBindingForCollector(observed);
    const runLocate = () => evaluateAgentDom(client, {
      maxElements: normalizeObservationMaxElements(input.maxElements),
      ...(options.pointer ? { pointer: true } : options.focus ? { focus: true } : {}),
      ...(options.select ? { select: true } : {}),
      ...(options.clear ? { clear: true } : {}),
      ...(options.editableRequired ? { editableRequired: true } : {}),
      ...(expectedTarget ? { expectedTarget } : {}),
      locate,
    });
    let result = await runLocate();
    // Wait briefly for a dismissing/fading overlay blocking the pointer target (e2e #1682).
    for (let attempt = 0; attempt < 7 && options.pointer === true && result.targetReachable === false && result.targetBlockerFading === true; attempt += 1) {
      await delay(50);
      result = await runLocate();
    }
    const error = stringOrNull(result.error);
    if (error) throw new Error(error);
    const target = normalizeElementWithContext(result.target);
    if (!target) throw new Error("No matching App Control element was found.");
    const verifiedTarget = normalizeElementWithContext(result.preClearTarget) ?? target;
    const snapRecord = isRecord(result.snapshot) ? result.snapshot : {};
    verifyAgentElementTarget(observed, verifiedTarget, {
      pointer: options.pointer === true,
      reachable: result.targetReachable,
      blocker: stringOrNull(result.targetBlocker),
      currentUrl: stringOrNull(snapRecord.url),
      currentTimeOrigin: typeof snapRecord.timeOrigin === "number" ? snapRecord.timeOrigin : null,
    });
    if (target.disabled) throw new Error("Matching App Control element is disabled.");
    noteAgentActionBaseline(tracker, result);
    noteAgentActionResolved(tracker, target, input.handle);
    return target;
  };

  /**
   * The pre-action state for an action that does not locate anything first
   * (a point, or whatever has focus). One collector pass, no screenshot. A
   * failure only costs the effect check, never the action.
   */
  const captureActionBaseline = async (
    client: TClient,
    input: AppControlAgentActionArgs,
    tracker: AgentActionEffectTracker,
  ): Promise<void> => {
    // No observation after the action means nothing to compare against.
    if (tracker.before || input.observe === false) return;
    try {
      noteAgentActionBaseline(
        tracker,
        await evaluateAgentDom(client, { maxElements: normalizeObservationMaxElements(input.maxElements) }),
      );
    } catch (error) {
      deps.logger.debug?.("app_control.action_baseline_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const pointCoordinates = (input: AppControlAgentClickArgs | AppControlAgentHoverArgs) => {
    const x = optionalFiniteNumber(input.x);
    const y = optionalFiniteNumber(input.y);
    if (x == null && y == null) return null;
    if (x == null || y == null) {
      throw new Error("App Control click requires both x and y when using coordinates.");
    }
    return { x, y };
  };

  const resolveAgentPoint = async (
    client: TClient,
    session: AppControlSession,
    input: AppControlAgentClickArgs | AppControlAgentHoverArgs,
    tracker: AgentActionEffectTracker,
    coordinates = pointCoordinates(input),
  ): Promise<{ x: number; y: number; element: AppControlElementSnapshot | null }> => {
    if (coordinates) {
      const point = await deps.normalizeViewportPoint(client, {
        ...coordinates,
        scale: input.scale ?? null,
        coordinateSpace: input.coordinateSpace ?? null,
      });
      await captureActionBaseline(client, input, tracker);
      return { x: point.x, y: point.y, element: null };
    }
    const element = await locateElementTarget(client, session, input, { pointer: true, focus: true }, tracker);
    return { x: round(element.center.x), y: round(element.center.y), element };
  };

  /** The view's size in CSS pixels, null when the page does not say. */
  const viewportSize = async (client: TClient): Promise<{ width: number; height: number } | null> => {
    const metrics = await client.send<{
      cssVisualViewport?: { clientWidth?: number; clientHeight?: number };
    }>("Page.getLayoutMetrics");
    const width = metrics?.cssVisualViewport?.clientWidth ?? 0;
    const height = metrics?.cssVisualViewport?.clientHeight ?? 0;
    return width > 0 && height > 0 ? { width, height } : null;
  };

  /** Where a scroll turns the wheel: the asked point, the asked element, or the middle of the view. */
  const resolveScrollPoint = async (
    client: TClient,
    session: AppControlSession,
    input: AppControlAgentScrollArgs,
    tracker: AgentActionEffectTracker,
  ): Promise<{ point: { x: number; y: number }; element: AppControlElementSnapshot | null; untargeted: boolean }> => {
    const x = optionalFiniteNumber(input.x);
    const y = optionalFiniteNumber(input.y);
    if ((x == null) !== (y == null)) {
      throw new Error("App Control scroll requires both x and y when using coordinates.");
    }
    if (x != null && hasElementTarget(input)) {
      throw new Error("App Control scroll takes x and y or an element target, not both.");
    }
    if (x != null && y != null) {
      await captureActionBaseline(client, input, tracker);
      const point = await deps.normalizeViewportPoint(client, {
        x,
        y,
        scale: input.scale ?? null,
        coordinateSpace: input.coordinateSpace ?? null,
      });
      return { point: { x: point.x, y: point.y }, element: null, untargeted: false };
    }
    if (hasElementTarget(input)) {
      const element = await locateElementTarget(client, session, input, { pointer: true }, tracker);
      return { point: { x: round(element.center.x), y: round(element.center.y) }, element, untargeted: false };
    }
    await captureActionBaseline(client, input, tracker);
    const size = await viewportSize(client).catch(() => null);
    return {
      point: size ? { x: Math.round(size.width / 2), y: Math.round(size.height / 2) } : { x: 480, y: 300 },
      element: null,
      untargeted: true,
    };
  };

  const beginActionTrace = (
    session: AppControlSession,
    action: string,
    input: Record<string, unknown>,
  ) => ({
    id: `trace-${Date.now()}-${randomUUID()}`,
    action,
    startedAt: nowIso(),
    startedAtMs: Date.now(),
    before: sessionSnapshotForTrace(),
    target: actionTargetForTrace(action, input),
    sessionId: session.id,
    cdpTargetId: session.cdpTargetId,
  });

  const sessionSnapshotForTrace = (): { url: string | null; title: string | null } => ({
    url: lastObservedUrl,
    title: lastObservedTitle,
  });

  const finishActionTrace = (
    draft: ReturnType<typeof beginActionTrace>,
    status: AppControlActionTraceEntry["status"],
    extra: { observationId?: string | null; error?: unknown } = {},
  ): AppControlActionTraceEntry => {
    const endedAtMs = Date.now();
    const entry: AppControlActionTraceEntry = {
      id: draft.id,
      sessionId: draft.sessionId,
      cdpTargetId: draft.cdpTargetId,
      action: draft.action,
      status,
      startedAt: draft.startedAt,
      endedAt: new Date(endedAtMs).toISOString(),
      durationMs: Math.max(0, endedAtMs - draft.startedAtMs),
      before: draft.before,
      after: sessionSnapshotForTrace(),
      target: draft.target,
      observationId: extra.observationId ?? null,
      error: extra.error == null
        ? null
        : extra.error instanceof Error ? extra.error.message : String(extra.error),
    };
    actionTrace = [...actionTrace, entry].slice(-MAX_APP_CONTROL_TRACE_ENTRIES);
    deps.updateSession({ lastTraceEntryId: entry.id });
    return entry;
  };

  const agentActionResult = async (
    client: TClient,
    session: AppControlSession,
    input: AppControlAgentActionArgs,
  ): Promise<AppControlObservation | null> => {
    if (input.observe === false) return null;
    if (input.waitAfterMs == null) {
      // An action that opens a page ends the old one, and its settle with it:
      // the page to settle and to read is then the new one.
      for (let page = 0; page < 3; page += 1) {
        try {
          await settlePage(evaluatePage(client));
          break;
        } catch (error) {
          deps.logger.debug?.("app_control.settle_interrupted", { error: String(error) });
          await delay(50);
        }
      }
    } else {
      const waitMs = normalizeActionObserveDelayMs(input.waitAfterMs);
      if (waitMs > 0) await delay(waitMs);
    }
    return observeWithClient(client, session, { ...input, ...("batchGuard" in input ? { batchGuard: true } : {}) });
  };

  /**
   * An action on a lane that is recording, for its demo track. Noted on every
   * OS (a key with no running recording is a no-op). Costs nothing when the
   * lane is not recording and never fails the action.
   */
  const noteDemoAction = async (
    client: TClient,
    session: AppControlSession,
    kind: DemoTrackEventKind,
    target: DemoPageActionTarget,
  ): Promise<boolean> => {
    if (!session.laneId) return false;
    return noteDemoPageAction({
      key: appControlRecordingKey(session.laneId),
      kind,
      by: "agent",
      target,
      // The screencast shows the visual viewport; element frames and input
      // points are CSS pixels in it.
      readViewport: () => viewportSize(client),
    });
  };

  const runAgentAction = async (
    action: string,
    input: AppControlAgentActionArgs,
    run: (client: TClient, session: AppControlSession, tracker: AgentActionEffectTracker) => Promise<void>,
  ): Promise<AppControlAgentActionResult> => {
    agentSessionFor(input);
    return deps.withCdp(async (client, session) => {
      const draft = beginActionTrace(session, action, input as Record<string, unknown>);
      const tracker = createAgentActionEffectTracker();
      try {
        await run(client, session, tracker);
        // Input has already been dispatched. A failed follow-up read must
        // never invite the caller to repeat a potentially destructive click.
        let observationError: string | undefined;
        const observation = await agentActionResult(client, session, input).catch((error) => {
          observationError = error instanceof Error ? error.message : String(error);
          deps.logger.warn("app_control.action_observation_failed", { sessionId: session.id, error: observationError });
          return null;
        });
        const trace = finishActionTrace(draft, "ok", { observationId: observation?.id ?? null });
        const effect = agentActionEffect(tracker, {
          action,
          observed: observation != null,
          after: observation?.dom,
        });
        return {
          ok: true as const,
          observation,
          session: deps.getActiveSession(),
          trace,
          resolved: tracker.resolved,
          ...(observationError ? { observationError } : {}),
          effect: observationError
            ? { status: "not_checked", reason: `The action ran but the observation failed: ${observationError}. Run daex app-control observe before acting again.` }
            : effect,
        };
      } catch (error) {
        finishActionTrace(draft, "error", { error });
        throw error;
      }
    });
  };

  /** What a click at a point, or a key, would buy on the page (`shared/purchaseGuard.ts`). */
  const purchaseAt = async (
    client: TClient,
    point: { x: number; y: number } | null,
    key: string | null,
    element: AppControlElementSnapshot | null,
  ): Promise<PurchaseStep | null> => {
    const probe = await evaluatePage(client)(purchaseProbeExpression(point, key)).catch((error: unknown) => {
      deps.logger.warn("app_control.purchase_check_failed", { error: error instanceof Error ? error.message : String(error) });
      return null;
    });
    return purchaseStepOfProbe(probe, demoElementLabel(element));
  };

  const agentClick = async (input: AppControlAgentClickArgs): Promise<AppControlAgentActionResult> =>
    withPurchaseGuard(input, (checkPurchase) => runAgentAction("dragPath" in input ? "drag" : "click", input, async (client, session, tracker) => {
      const path = dragPath(input);
      const coordinates = path ? null : pointCoordinates(input);
      if (path || coordinates || hasElementTarget(input)) await ensurePointerFrame(client, session, input);
      if (path) {
        const normalizedPath = input.coordinateSpace === "screenshot"
          ? await (async () => {
              const probe = await deps.normalizeViewportPoint(client, {
                x: 1000,
                y: 1000,
                scale: input.scale ?? null,
                coordinateSpace: "screenshot",
              });
              const sx = probe.x / 1000;
              const sy = probe.y / 1000;
              return path.map((pt) => ({ x: round(pt.x * sx), y: round(pt.y * sy) }));
            })()
          : path;
        await captureActionBaseline(client, input, tracker);
        await noteDemoAction(client, session, "drag", { point: normalizedPath[0]!, to: normalizedPath.at(-1)! });
        await deps.enablePageDomain(client);
        await checkDispatch(client, input);
        return drawPath(normalizedPath, (event) => client.send("Input.dispatchMouseEvent", event));
      }
      const point = await resolveAgentPoint(client, session, input, tracker, coordinates);
      await checkPurchase(() => purchaseAt(client, { x: point.x, y: point.y }, null, point.element));
      await noteDemoAction(client, session, "click", {
        point: { x: point.x, y: point.y },
        element: point.element,
        label: demoElementLabel(point.element),
      });
      const button = input.button === "middle" || input.button === "right" ? input.button : "left";
      const clickCount = Math.max(1, Math.min(3, normalizePositiveInteger(input.clickCount) ?? 1));
      await deps.enablePageDomain(client);
      await checkDispatch(client, input);
      await client.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: point.x,
        y: point.y,
        button,
        clickCount,
      });
      await client.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: point.x,
        y: point.y,
        button,
        clickCount,
      });
    }));

  const agentHover = async (input: AppControlAgentHoverArgs): Promise<AppControlAgentActionResult> =>
    runAgentAction("hover", input, async (client, session, tracker) => {
      const point = await resolveAgentPoint(client, session, input, tracker);
      await noteDemoAction(client, session, "hover", { point: { x: point.x, y: point.y }, element: point.element });
      await deps.enablePageDomain(client);
      await client.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: point.x,
        y: point.y,
        button: "none",
      });
    });

  const agentFill = async (input: AppControlAgentFillArgs): Promise<AppControlAgentActionResult> =>
    runAgentAction("fill", input, async (client, session, tracker) => {
      // `text` doubles as an element-match term, so only an explicit `value`
      // is ever treated as the payload to type.
      const fillValue = typeof input.value === "string" ? input.value : null;
      if (fillValue == null) throw new Error("App Control fill requires a value.");
      const element = await locateElementTarget(client, session, input, {
        focus: true,
        select: true,
        clear: true,
        editableRequired: true,
      }, tracker);
      const typing = demoTypingPlan(fillValue);
      const recording = await noteDemoAction(client, session, "type", {
        element,
        label: demoTypedLabel(fillValue, element),
        seconds: typing.seconds,
      });
      await deps.enablePageDomain(client);
      await checkDispatch(client, input);
      const outcome = await evaluatePage(client)(checkAndSetStructuredInputValueExpression(fillValue));
      if (outcome !== "applied") {
        requireEditingFocus(outcome === "insert_text");
        let firstChunk = true;
        await typeDemoText(fillValue, recording ? typing : null, async (piece) => {
          if (!firstChunk) {
            requireEditingFocus(await evaluatePage(client)(editableFocus));
          }
          await checkDispatch(client, input);
          firstChunk = false;
          return client.send("Input.insertText", { text: piece });
        });
      }
    });

  const agentClear = async (input: AppControlAgentClearArgs): Promise<AppControlAgentActionResult> =>
    runAgentAction("clear", input, async (client, session, tracker) => {
      await locateElementTarget(client, session, input, {
        focus: true,
        select: true,
        clear: true,
        editableRequired: true,
      }, tracker);
    });

  const agentType = async (input: AppControlAgentTypeArgs): Promise<AppControlAgentActionResult> =>
    runAgentAction("type", input, async (client, session, tracker) => {
      const text = typeof input.text === "string" ? input.text : "";
      if (!text.length) throw new Error("App Control type requires text.");
      await captureActionBaseline(client, input, tracker);
      // No label: what had focus is unknown, so the text may be a secret.
      const typing = demoTypingPlan(text);
      const recording = await noteDemoAction(client, session, "type", { seconds: typing.seconds });
      await deps.enablePageDomain(client);
      await typeDemoText(text, recording ? typing : null, async (piece) => {
        requireEditingFocus(await evaluatePage(client)(editableFocus));
        await checkDispatch(client, input);
        return client.send("Input.insertText", { text: piece });
      });
    });

  const agentPress = async (input: AppControlAgentPressArgs): Promise<AppControlAgentActionResult> =>
    withPurchaseGuard(input, (checkPurchase) => runAgentAction("press", input, async (client, session, tracker) => {
      const key = stringOrNull(input.key);
      if (!key) throw new Error("App Control press requires a key.");
      // Parsed before any side effect, so a refused key records nothing.
      const events = keyEventsForAgentInput(key);
      if (isWindowCloseKeyEvents(events) && !("force" in input && (input as { force?: unknown }).force === true)) {
        throw new Error(
          `Refusing to dispatch close-window shortcut (${key}) via keystroke. Use App Control window or session lifecycle commands instead.`,
        );
      }
      let element: AppControlElementSnapshot | null = null;
      if (hasElementTarget(input)) {
        element = await locateElementTarget(client, session, input, { focus: true }, tracker);
      } else {
        await captureActionBaseline(client, input, tracker);
      }
      // The name of a button in a frame the page check cannot read; a text field's name presses nothing.
      const pressed = element && !/^(?:input|textarea|select)$/i.test(element.tagName ?? "") ? element : null;
      if (keyMayBuy(key)) await checkPurchase(() => purchaseAt(client, null, key, pressed));
      await noteDemoAction(client, session, "key", { element, label: key });
      await deps.enablePageDomain(client);
      await checkDispatch(client, input);
      await client.send("Input.dispatchKeyEvent", events.down);
      await client.send("Input.dispatchKeyEvent", events.up);
    }));

  const agentScroll = async (input: AppControlAgentScrollArgs): Promise<AppControlAgentActionResult> => {
    let scroll: ScrollProbeAnswer | null = null;
    const result = await runAgentAction("scroll", input, async (client, session, tracker) => {
      const deltaX = Math.round(finiteNumber(input.deltaX));
      const deltaY = Math.round(finiteNumber(input.deltaY));
      if (deltaX === 0 && deltaY === 0) throw new Error("App Control scroll requires deltaX or deltaY.");
      if (Math.max(Math.abs(deltaX), Math.abs(deltaY)) > APP_CONTROL_SCROLL_MAX_PX) {
        throw new Error(`App Control scroll goes at most ${APP_CONTROL_SCROLL_MAX_PX} px at a time.`);
      }
      const { point, element, untargeted } = await resolveScrollPoint(client, session, input, tracker);
      await noteDemoAction(client, session, "scroll", { point: untargeted ? null : point, element });
      await deps.enablePageDomain(client);
      await checkDispatch(client, input);
      // The page may be too busy to answer the check. That never fails the scroll.
      const probeArgs = { id: randomUUID(), ...point, dx: deltaX, dy: deltaY, ...(untargeted ? { untargeted: true } : {}) };
      const probe = async (phase: ScrollProbePhase) => {
        try {
          return scrollProbeAnswer(await evaluatePage(client)(scrollProbeSource(phase, probeArgs)));
        } catch (error) {
          deps.logger.debug?.("app_control.scroll_probe_failed", {
            phase,
            error: error instanceof Error ? error.message : String(error),
          });
          return null;
        }
      };
      try {
        const container = await probe("begin");
        await client.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: point.x,
          y: point.y,
          deltaX,
          deltaY,
          button: "none",
          modifiers: 0,
        });
        // A window that is covered or minimized drops the wheel: nothing moves.
        const outcome = container?.found ? await finishWheelScroll(probe) : null;
        if (container) scroll = { ...(outcome ?? container), found: container.found };
      } finally {
        await probe("end");
      }
    });
    return result.observationError ? result : { ...result, effect: scrollEffect(scroll, result.effect) };
  };

  const agentWaitConditionMatched = async (
    client: TClient,
    session: AppControlSession,
    input: AppControlAgentWaitArgs,
  ): Promise<boolean> => {
    const loadState = input.loadState ?? null;
    const result = await evaluateAgentDom(client, {
      maxElements: normalizeObservationMaxElements(input.maxElements),
      allowAmbiguousText: true,
      ...(hasElementTarget(input) ? { locate: (await elementLocatorForInput(session, input)).locate } : {}),
    });
    const snapshot = normalizeDomWithContext(result.snapshot);
    if (snapshot?.url) lastObservedUrl = snapshot.url;
    if (snapshot?.title) lastObservedTitle = snapshot.title;

    const expectedUrl = stringOrNull(input.url);
    if (expectedUrl && !(snapshot?.url ?? "").includes(expectedUrl)) return false;

    if (loadState) {
      const readyState = stringOrNull(result.readyState);
      if (loadState === "network-idle") {
        if (!deps.isNetworkIdle(normalizeNetworkIdleMs(input.networkIdleMs))) return false;
      }
      if (loadState === "domcontentloaded" && readyState !== "interactive" && readyState !== "complete") return false;
      if ((loadState === "load" || loadState === "network-idle") && readyState !== "complete") return false;
    }

    if (hasElementTarget(input)) {
      const target = normalizeElementWithContext(result.target);
      return Boolean(target && !target.disabled);
    }
    return true;
  };

  const agentWait = async (input: AppControlAgentWaitArgs): Promise<AppControlAgentActionResult> =>
    runAgentAction("wait", input, async (client, session) => {
      if (!hasElementTarget(input) && !stringOrNull(input.url) && !input.loadState) {
        throw new AdeExpectedError("App Control wait requires selector, text, testId, elementIndex, handle, url, or loadState.", "user");
      }
      if (input.loadState != null && !["domcontentloaded", "load", "network-idle"].includes(input.loadState)) {
        throw new AdeExpectedError("App Control wait loadState must be domcontentloaded, load, or network-idle.", "user");
      }
      const timeoutMs = normalizeWaitTimeoutMs(input.timeoutMs);
      const startedAt = Date.now();
      const deadline = startedAt + timeoutMs;
      let lastError: unknown = null;
      for (;;) {
        try {
          if (await agentWaitConditionMatched(client, session, input)) return;
          // Only a check still failing at the deadline is worth naming.
          lastError = null;
        } catch (error) {
          lastError = error;
        }
        const now = Date.now();
        if (now >= deadline) break;
        await delay(Math.min(agentWaitPollIntervalMs(now - startedAt), Math.max(1, deadline - now)));
      }
      // A bug in the check itself keeps its stack; anything else is the
      // caller's answer, and no stack goes with it.
      if (isProgrammingError(lastError)) throw lastError;
      const failed = lastError ? ` The last check failed: ${lastError instanceof Error ? lastError.message : String(lastError)}` : "";
      throw new AdeExpectedError(`Not there yet: timed out after ${timeoutMs} ms.${failed} Try a longer --timeout-ms.`, "user");
    });

  const settle = async (input: AppControlSettleArgs = {}): Promise<AppControlSettleResult> => {
    let metrics: Awaited<ReturnType<typeof settleDomPage>> | null = null;
    const quietMs = normalizeDomSettleQuietMs(input.quietMs);
    const actionRes = await runAgentAction("settle", { ...input, waitAfterMs: 0 }, async (client) => {
      metrics = await settleDomPage(evaluatePage(client), {
        quietMs: input.quietMs,
        timeoutMs: input.timeoutMs,
        ignoreNetwork: input.ignoreNetwork,
        isHostBusy: () => !deps.isNetworkIdle(quietMs),
      });
    });
    const resolvedMetrics = metrics ?? {
      settled: false,
      reason: "context_destroyed" as const,
      elapsedMs: 0,
      quietMs,
      mutationCount: 0,
      pendingNetworkCount: 0,
      framesPainted: 0,
    };
    return {
      ...actionRes,
      ...resolvedMetrics,
    };
  };

  const getTrace = (input: AppControlTraceArgs = {}): AppControlTraceResult => {
    const session = agentSessionFor(input);
    const limit = normalizeTraceLimit(input.limit);
    return {
      sessionId: session.id,
      entries: actionTrace.filter((entry) => entry.sessionId === session.id).slice(-limit),
    };
  };


  /**
   * A step made of the caller's own input (a saved login's fill): traced, and
   * followed by the same page read as a click. `input` goes into the trace,
   * so it must not hold a value that is typed.
   */
  const agentStep = async (
    action: string,
    input: AppControlAgentActionArgs,
    run: (client: TClient) => Promise<void>,
  ): Promise<AppControlAgentActionResult> =>
    runAgentAction(action, input, async (client, _session, tracker) => {
      await captureActionBaseline(client, input, tracker);
      await run(client);
    });

  return {
    agentSessionFor,
    observationRootFor,
    observe,
    agentStep,
    agentClick,
    agentHover,
    agentFill,
    agentClear,
    agentType,
    agentPress,
    agentScroll,
    agentWait,
    settle,
    getTrace,
    /**
     * Drop the ledger. `switchWindow` calls this: a different window is a
     * different document, so entries from the previous one would read as
     * current.
     */
    resetTrace: (): void => {
      actionTrace = [];
      paintedDocument = null;
      recentObservationsBySession.clear();
    },
  };
}

export type AppControlAgentActions = ReturnType<typeof createAppControlAgentActions>;
