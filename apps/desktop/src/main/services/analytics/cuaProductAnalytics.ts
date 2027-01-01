/**
 * Computer-use telemetry for every screen DAEX drives, to PostHog and Sentry.
 *
 * The brain's action endpoint calls `trackCuaCall` around each agent call, so
 * every surface reports `cua_observe` and `cua_action` with no code of its own.
 * A layer that knows more (a replay, a Jev route, a capture fallback) calls the
 * `record*` helpers. All of them are cheap, never throw, and do nothing until
 * `connectCuaAnalytics` runs.
 *
 * PostHog gets rollups, not calls: an agent makes hundreds of calls an hour,
 * and each capture takes a file lock. Calls with the same closed dimensions
 * become one event per window, with `call_count`, the mean of each number and
 * `p95_ms`. Weight a mean by `call_count` when you add rollups together.
 *
 * Sentry gets storms, not failures: one closed tab is the agent's business, and
 * the action endpoint already reports defects. Here, half of a surface's calls
 * failing the same way within ten minutes is one issue, at most every six hours.
 *
 * Never screen text, labels, URLs, titles, app names, paths, or error messages.
 */
import { captureProblem } from "../../../shared/sentry/capture";
import { safeErrorCode } from "./productAnalyticsPolicy";
import { jsonRpcCodeName } from "./reliabilityTelemetry";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import {
  CUA_EFFECT_STATUSES,
  type CuaActionKind,
  type CuaBackend,
  type CuaEffectStatus,
  type CuaExecutionTier,
  type CuaFallbackKind,
  type CuaJevCapReason,
  type CuaJevMode,
  type CuaJevRoute,
  type CuaReplayOutcome,
  type CuaSurface,
} from "../../../shared/types/cuaTelemetry";
import type { ProductAnalyticsCapture, ProductAnalyticsCaptureResult, ProductAnalyticsSurface } from "../../../shared/types/productAnalytics";

type CuaAnalytics = {
  captureInternal(input: ProductAnalyticsCapture): ProductAnalyticsCaptureResult;
  getExportConsentSince(onBusy?: () => void): string | null;
};
type CuaEventName = "cua_observe" | "cua_action" | "cua_replay" | "cua_jev_route";
type Dimensions = Record<string, string | boolean | undefined>;
type Numbers = Record<string, number | null | undefined>;

const ROLLUP_WINDOW_MS = 30 * 60_000;
const MAX_ROLLUPS = 100;
const MAX_LATENCIES = 200;

type Rollup = {
  event: CuaEventName;
  startedAt: number;
  dimensions: Dimensions;
  count: number;
  sums: Map<string, { total: number; count: number }>;
  /** An even sample of the window's calls. */
  latencies: number[];
};

let sink: CuaAnalytics | null = null;
let client: ProductAnalyticsSurface = "api";
let rollups = new Map<string, Rollup>();
let timer: ReturnType<typeof setTimeout> | null = null;

/** Where this process sends the rollups: its shared product analytics service. */
export function connectCuaAnalytics(analytics: CuaAnalytics, surface: ProductAnalyticsSurface): void {
  sink = analytics;
  client = surface;
}

function add(event: CuaEventName, dimensions: Dimensions, numbers: Numbers): void {
  if (!sink) return;
  const key = JSON.stringify([event, Object.entries(dimensions).sort(([a], [b]) => (a < b ? -1 : 1))]);
  let rollup = rollups.get(key);
  if (!rollup) {
    if (rollups.size >= MAX_ROLLUPS) flushCuaAnalytics();
    // Still full: PostHog refuses to take more right now, and the oldest are the least useful.
    if (rollups.size >= MAX_ROLLUPS) rollups.clear();
    rollup = { event, startedAt: Date.now(), dimensions, count: 0, sums: new Map(), latencies: [] };
    rollups.set(key, rollup);
  }
  rollup.count += 1;
  for (const [name, value] of Object.entries(numbers)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
    const sum = rollup.sums.get(name) ?? { total: 0, count: 0 };
    sum.total += value;
    sum.count += 1;
    rollup.sums.set(name, sum);
    if (name !== "duration_ms" && name !== "latency_ms") continue;
    const slot = rollup.latencies.length < MAX_LATENCIES ? rollup.latencies.length : Math.floor(Math.random() * sum.count);
    if (slot < MAX_LATENCIES) rollup.latencies[slot] = value;
  }
  if (!timer) {
    timer = setTimeout(flushCuaAnalytics, ROLLUP_WINDOW_MS);
    timer.unref?.();
  }
}

function send(rollup: Rollup): ProductAnalyticsCaptureResult | undefined {
  const properties: Record<string, string | number | boolean> = { call_count: rollup.count };
  for (const [name, value] of Object.entries(rollup.dimensions)) if (value !== undefined) properties[name] = value;
  for (const [name, { total, count }] of rollup.sums) properties[name] = total / count;
  const sorted = rollup.latencies.sort((a, b) => a - b);
  if (sorted.length) properties.p95_ms = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
  const base = { surface: client, properties };
  switch (rollup.event) {
    case "cua_observe": return sink?.captureInternal({ event: "cua_observe", ...base });
    case "cua_action": return sink?.captureInternal({ event: "cua_action", ...base });
    case "cua_replay": return sink?.captureInternal({ event: "cua_replay", ...base });
    case "cua_jev_route": return sink?.captureInternal({ event: "cua_jev_route", ...base });
  }
}

/** Sends the open window now: the timer, and the analytics service before it shuts down. */
export function flushCuaAnalytics(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  const window = rollups;
  rollups = new Map();
  if (!window.size) return;
  let busy = false;
  const consentSince = Date.parse(sink?.getExportConsentSince(() => { busy = true; }) ?? "");
  if (busy) {
    // Keep the bounded window and check consent again before sending anything.
    rollups = window;
  } else {
    for (const [key, rollup] of window) {
      // Exclude calls made before the latest opt-in, including any retained for retry.
      if (!(rollup.startedAt >= consentSince)) continue;
      if (send(rollup)?.reason === "rate_limited") rollups.set(key, rollup);
    }
  }
  if (rollups.size && !timer) {
    timer = setTimeout(flushCuaAnalytics, ROLLUP_WINDOW_MS);
    timer.unref?.();
  }
}

// ── Storms, for Sentry ─────────────────────────────────────────────────────

const STORM_WINDOW_MS = 10 * 60_000;
const STORM_MIN_HITS = 5;
const STORM_REPORT_INTERVAL_MS = 6 * 60 * 60_000;

const STORM_TEXT = {
  timeout: "computer use keeps timing out",
  driver_failure: "the screen driver keeps failing",
  empty_tree: "screen reads keep coming back with no elements",
  capture_fallback: "screen capture keeps falling back",
  tree_fallback: "the element tree keeps falling back",
  jev_fallback: "Jev keeps falling back",
} as const;
type Storm = keyof typeof STORM_TEXT;

type StormWindow = { startedAt: number; calls: number; hits: Partial<Record<Storm, number>> };
const stormWindows = new Map<CuaSurface, StormWindow>();
const stormReportedAt = new Map<string, number>();

function stormWindow(surface: CuaSurface): StormWindow {
  const now = Date.now();
  let window = stormWindows.get(surface);
  if (!window || now - window.startedAt >= STORM_WINDOW_MS) {
    window = { startedAt: now, calls: 0, hits: {} };
    stormWindows.set(surface, window);
  }
  return window;
}

function noteStorm(surface: CuaSurface, storm: Storm, backend: CuaBackend | undefined, code: string | undefined): void {
  const window = stormWindow(surface);
  const hits = window.hits[storm] = (window.hits[storm] ?? 0) + 1;
  if (hits < STORM_MIN_HITS || hits * 2 < window.calls) return;
  const key = `${surface}:${storm}`;
  const now = Date.now();
  if (now - (stormReportedAt.get(key) ?? -Infinity) < STORM_REPORT_INTERVAL_MS) return;
  stormReportedAt.set(key, now);
  captureProblem(`cua.${storm}: ${STORM_TEXT[storm]}`, {
    level: "warning",
    tags: { feature: "computer_use", "cua.surface": surface, "cua.backend": backend, "cua.error_code": code },
    extra: { hits, calls: window.calls },
    fingerprint: ["cua", storm, surface],
  });
}

/** The failures that are the driver's. A missing element, a closed tab or a refusal is an answer to the agent. */
function stormOfCode(code: string): Storm | null {
  if (/time_?out|timed_out/.test(code)) return "timeout";
  return /driver|helper|exited|crash|disconnected|connection_lost|capture_failed|internal_error/.test(code) ? "driver_failure" : null;
}

// ── What surfaces call ─────────────────────────────────────────────────────

type CuaFact = {
  surface: CuaSurface;
  backend?: CuaBackend;
  durationMs: number;
  /** An authored code (`MAC_DESKTOP_NO_DISPLAY`), never a message. */
  errorCode?: string | null;
};

export type CuaObserveFact = CuaFact & {
  elementCount?: number | null;
  payloadBytes?: number | null;
  diff?: boolean;
  unchanged?: boolean;
  cached?: boolean;
  /** A read of the whole tree, so no elements means the read failed quietly. */
  wholeTree?: boolean;
  /** Windows on the screen that was read; null when the surface doesn't say. */
  windowCount?: number | null;
};

export type CuaActionFact = CuaFact & {
  kind: CuaActionKind;
  tier?: CuaExecutionTier;
  settleMs?: number | null;
  batchSize?: number | null;
  effect?: CuaEffectStatus;
  /** 0 to 1; sent as a bucket. */
  confidence?: number | null;
  /** A guardrail, a lease or an approval stopped it. */
  safetyBlocked?: boolean;
};

function noteCall(fact: CuaFact, waits = false): string | undefined {
  stormWindow(fact.surface).calls += 1;
  const code = fact.errorCode ? safeErrorCode(fact.errorCode) ?? "uncoded" : undefined;
  const found = code ? stormOfCode(code) : null;
  // A wait that runs out is the page's answer, not a slow driver.
  const storm = waits && found === "timeout" ? null : found;
  if (storm) noteStorm(fact.surface, storm, fact.backend, code);
  return code;
}

export function recordCuaObserve(fact: CuaObserveFact): void {
  const errorCode = noteCall(fact);
  // A screen with no windows has no elements to miss.
  if (fact.wholeTree && !errorCode && fact.elementCount === 0 && fact.windowCount !== 0) noteStorm(fact.surface, "empty_tree", fact.backend, undefined);
  add("cua_observe", {
    cua_surface: fact.surface,
    backend: fact.backend,
    diff_mode: fact.diff ? "diff" : "full",
    unchanged: fact.unchanged === true,
    cached: fact.cached === true,
    error_code: errorCode,
  }, {
    duration_ms: fact.durationMs,
    element_count: fact.elementCount,
    payload_bytes: fact.payloadBytes,
    // About 4 characters a token, as Jev's own estimate.
    est_tokens: fact.payloadBytes == null ? null : fact.payloadBytes / 4,
  });
}

function confidenceBucket(confidence: number | null | undefined): string | undefined {
  if (typeof confidence !== "number" || !Number.isFinite(confidence)) return undefined;
  return confidence < 0.5 ? "under_50" : confidence < 0.8 ? "50_80" : confidence < 0.95 ? "80_95" : "over_95";
}

export function recordCuaAction(fact: CuaActionFact): void {
  add("cua_action", {
    cua_surface: fact.surface,
    backend: fact.backend,
    action_kind: fact.kind,
    effect_status: fact.effect,
    execution_tier: fact.tier ?? "main_model",
    confidence_bucket: confidenceBucket(fact.confidence),
    safety_blocked: fact.safetyBlocked === true,
    error_code: noteCall(fact, fact.kind === "wait"),
  }, { duration_ms: fact.durationMs, settle_ms: fact.settleMs, batch_size: fact.batchSize });
}

/** A saved action sequence was looked up: it ran, was missing, was repaired, or was dropped. */
export function recordCuaReplay(fact: {
  surface: CuaSurface;
  outcome: CuaReplayOutcome;
  stepCount?: number | null;
  savedMs?: number | null;
  healMs?: number | null;
}): void {
  add("cua_replay", { cua_surface: fact.surface, outcome: fact.outcome }, {
    step_count: fact.stepCount,
    saved_ms: fact.savedMs,
    heal_ms: fact.healMs,
  });
}

/** Where one computer-use question went. A cap or a fallback here is also a `jev_fallback` for Sentry. */
export function recordCuaJevRoute(fact: {
  surface: CuaSurface;
  route: CuaJevRoute;
  mode: CuaJevMode;
  latencyMs?: number | null;
  inputTokens?: number | null;
  capHit?: CuaJevCapReason | null;
}): void {
  const fellBack = fact.route === "fallback_cheap_model" || fact.route === "fallback_rules";
  if (fellBack) noteStorm(fact.surface, "jev_fallback", undefined, fact.capHit ?? undefined);
  add("cua_jev_route", {
    cua_surface: fact.surface,
    route: fact.route,
    mode: fact.mode,
    cap_hit_reason: fact.capHit ?? undefined,
  }, { latency_ms: fact.latencyMs, input_tokens: fact.inputTokens });
}

/** A quiet step down (a window capture that became a screen grab, a tree that became OCR): Sentry only, when it keeps happening. */
export function recordCuaFallback(fact: { surface: CuaSurface; kind: CuaFallbackKind; backend?: CuaBackend; reason?: string | null }): void {
  noteStorm(fact.surface, `${fact.kind}_fallback`, fact.backend, safeErrorCode(fact.reason) ?? undefined);
}

/** A driver failure outside an observe or an action (a helper that exited): Sentry only, when it keeps happening. */
export function recordCuaError(fact: { surface: CuaSurface; backend?: CuaBackend; errorCode: string }): void {
  const code = safeErrorCode(fact.errorCode) ?? "uncoded";
  noteStorm(fact.surface, stormOfCode(code) ?? "driver_failure", fact.backend, code);
}

// ── Every agent call, at the brain's action endpoint ───────────────────────

/** `true` marks a read of the whole element tree. */
const OBSERVE_ACTIONS: Record<string, Record<string, boolean>> = {
  mac_desktop: { observe: true, screenshot: false },
  app_control: { observe: true, getSnapshot: true, inspectPoint: false, screenshot: false },
  built_in_browser: { observe: true, readText: false, captureScreenshot: false },
  ios_simulator: { getScreenSnapshot: true, getInspectorSnapshot: true, findElement: false, assertVisible: false, inspectPoint: false, screenshot: false },
  android_emulator: { getScreenSnapshot: true, findElement: false, assertVisible: false, screenshot: false },
  cloud_phone: { look: false, screenshot: false },
};

const MOBILE_ACTIONS: Record<string, CuaActionKind> = {
  tap: "click", tapElement: "click", longPress: "long_press", pressKey: "press", fillElement: "fill", drag: "drag",
  swipe: "swipe", scroll: "scroll", waitForElement: "wait", openUrl: "navigate", launch: "open", launchApp: "open",
  relaunchApp: "open", rotate: "rotate", batch: "batch",
};
const ACT_ACTIONS: Record<string, Record<string, CuaActionKind>> = {
  mac_desktop: {
    click: "click", type: "type", press: "press", scroll: "scroll", drag: "drag", move: "hover", wait: "wait", open: "open",
    focusWindow: "other", minimizeWindow: "other", closeWindow: "other", batch: "batch",
  },
  app_control: {
    agentClick: "click", agentHover: "hover", agentFill: "fill", agentClear: "clear", agentType: "type", agentPress: "press",
    agentScroll: "scroll", agentWait: "wait", settle: "wait", click: "click", typeText: "type", scroll: "scroll", dispatchKey: "press",
    launch: "open", switchWindow: "other", batch: "batch",
  },
  built_in_browser: {
    click: "click", typeText: "type", dispatchKey: "press", scroll: "scroll", fill: "fill", clear: "clear", wait: "wait", settle: "wait",
    hover: "hover", drag: "drag", selectOption: "select", uploadFile: "upload", dropFiles: "upload", paste: "paste",
    navigate: "navigate", createTab: "navigate", reload: "navigate", goBack: "navigate", goForward: "navigate", batch: "batch",
  },
  ios_simulator: { ...MOBILE_ACTIONS, typeText: "type", pressButton: "press" },
  android_emulator: { ...MOBILE_ACTIONS, sendText: "type", sendKey: "press" },
  cloud_phone: { act: "batch", launch: "open" },
};

/** This machine's screen. A call for another machine runs in that machine's brain, which answers for itself. */
export function desktopTarget(scout: boolean): { surface: CuaSurface; backend: CuaBackend } {
  const cloud = isAdeCloudComputer();
  const [surface, backend]: [CuaSurface, CuaBackend] = process.platform === "win32"
    ? ["windows_desktop", "uia"]
    : process.platform === "darwin"
      ? [cloud ? "cloud_mac" : "mac_desktop", "ax"]
      : [cloud ? "cloud_linux" : "linux_desktop", "atspi"];
  return { surface: scout ? "scout_screen" : surface, backend };
}

const APP_TARGETS: Record<string, { surface: CuaSurface; backend: CuaBackend }> = {
  built_in_browser: { surface: "browser", backend: "cdp" },
  app_control: { surface: "app_control", backend: "cdp" },
  ios_simulator: { surface: "ios_sim", backend: "sim_helper" },
  android_emulator: { surface: "android", backend: "uiautomator" },
  cloud_phone: { surface: "cloud_iphone", backend: "cloud_phone" },
};

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | null => (
  value && typeof value === "object" && !Array.isArray(value) ? value as Fields : null
);
const entry = <T,>(table: Record<string, T> | undefined, key: string): T | undefined => (
  table && Object.hasOwn(table, key) ? table[key] : undefined
);

/**
 * A failure's code, or a fixed word for it. Only a code an error object carries
 * or an authored `SOME_CODE:` prefix counts: any other prefix ("Checkout: not
 * found") can be a button on the screen.
 */
function failureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code.trim()) return code;
  const message = error instanceof Error ? error.message : "";
  const prefix = /^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+):/.exec(message)?.[1];
  if (prefix) return prefix;
  if (/\btimed out\b|\btimeout\b|\bdid not \w+.* within \d/i.test(message)) return "timeout";
  return typeof code === "number" ? jsonRpcCodeName(code) : "uncoded";
}

const SAFETY_CODE = /policy_denied|consent|approval|lease|user_has_control|agents_disabled|handoff_active/;

function elementCountOf(observation: Fields | null): number | null {
  if (typeof observation?.elementCount === "number") return observation.elementCount;
  const list = observation?.elements ?? fields(observation?.dom)?.elements;
  return Array.isArray(list) ? list.length : null;
}

/** What the agent reads: the answer without the pictures, which it gets as files. */
function payloadBytes(result: Fields): number {
  return Buffer.byteLength(JSON.stringify(result, (key, value) => (key === "dataUrl" ? undefined : value)));
}

export type CuaCallOutcome = { result: unknown } | { error: unknown };

/**
 * Starts timing one agent call on the action bus; null when it drives no
 * screen. Call the answer once, with the `run_ade_action` envelope or the throw.
 */
export function trackCuaCall(
  call: { domain: string | null; action: string | null; args: unknown; scout: boolean },
): ((outcome: CuaCallOutcome) => void) | null {
  const { domain, action } = call;
  if (!domain || !action) return null;
  const wholeTree = entry(entry(OBSERVE_ACTIONS, domain), action);
  const kind = entry(entry(ACT_ACTIONS, domain), action);
  if (!sink || (wholeTree === undefined && !kind)) return null;
  const startedAt = performance.now();
  return (outcome) => {
    try {
      const target = domain === "mac_desktop" ? desktopTarget(call.scout) : APP_TARGETS[domain]!;
      const durationMs = performance.now() - startedAt;
      const args = fields(call.args);
      const result = "result" in outcome ? fields(fields(outcome.result)?.result) : null;
      let errorCode = "error" in outcome ? failureCode(outcome.error) : null;
      const backend: CuaBackend = result?.source === "android-cli" ? "android_cli" : target.backend;
      const fact = { surface: target.surface, backend, durationMs };
      const observation = kind ? fields(result?.observation) : result;
      // After an action, a failed read is `observation: null` with the reason beside it.
      if (typeof observation?.screenshotUnavailable === "string" || typeof result?.observationError === "string") {
        recordCuaFallback({ ...fact, kind: "capture" });
      }
      if (observation?.truncatedReason === "timeout" || observation?.truncatedReason === "stalled") {
        recordCuaFallback({ ...fact, kind: "tree", reason: observation.truncatedReason });
      }
      if (!kind) {
        const isDiff = args?.diff === true;
        recordCuaObserve({
          ...fact,
          errorCode,
          wholeTree,
          // A diff lists only what changed, so its length is not the screen's.
          elementCount: wholeTree && !isDiff ? elementCountOf(result) : null,
          windowCount: Array.isArray(result?.windows) ? result.windows.length : null,
          payloadBytes: result ? payloadBytes(result) : null,
          diff: isDiff,
          unchanged: result?.unchanged === true,
          cached: result?.cached === true,
        });
        return;
      }
      // A batch that stopped early answers with the reason instead of throwing.
      if (kind === "batch" && typeof result?.outcome === "string" && result.outcome !== "completed") errorCode = `batch_${result.outcome}`;
      const effect = CUA_EFFECT_STATUSES.find((status) => status === fields(result?.effect)?.status);
      recordCuaAction({
        ...fact,
        errorCode,
        kind,
        effect,
        batchSize: kind === "batch" && Array.isArray(args?.steps) ? args.steps.length : 1,
        safetyBlocked: effect === "waiting_for_approval" || (errorCode != null && SAFETY_CODE.test(errorCode.toLowerCase())),
      });
    } catch {
      // Telemetry never costs the agent its answer.
    }
  };
}

export function resetCuaAnalyticsForTesting(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  sink = null;
  rollups = new Map();
  stormWindows.clear();
  stormReportedAt.clear();
}
