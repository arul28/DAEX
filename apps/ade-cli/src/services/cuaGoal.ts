import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { desktopTarget, recordCuaError, recordCuaFallback, recordCuaObserve } from "../../../desktop/src/main/services/analytics/cuaProductAnalytics";
import { runReflexGoal, type ReflexAction, type ReflexElement, type ReflexGoal, type ReflexFrame, type ReflexModelFallback, type ReflexObservation,
  type ReflexRect, type ReflexResult, type ReflexSurfaceDriver } from "../../../desktop/src/main/services/cua/reflex";
import { checkedOf, isDisabled } from "../../../desktop/src/main/services/cua/muscleMemory/stepFingerprint";
import {
  fingerprintElement,
  hasExactFlow,
  lookupParameterizedFlow,
  matchParameterizedStep,
  recordParameterizedFlow,
  recordParameterizedOutcome,
} from "../../../desktop/src/main/services/cua/muscleMemory/cuaMuscleMemory";
import type { CuaParameterizedStepInput } from "../../../desktop/src/shared/types/cuaMuscleMemory";
import { reflexMemory, type ReplayScreen } from "../../../desktop/src/main/services/cua/reflex/memory";
import { reflexPerception } from "../../../desktop/src/main/services/cua/reflex/perception";
import { readFrame } from "../../../desktop/src/main/services/cua/perception/image";
import { localPerceptionService } from "../../../desktop/src/main/services/cua/perception";
import { redactSecrets } from "../../../desktop/src/main/utils/redaction";
import { asRecord } from "../../../desktop/src/main/services/shared/utils";
import type { CuaSurface } from "../../../desktop/src/shared/types/cuaTelemetry";

type Fields = Record<string, unknown>;
export type ReflexVisualFallbackInput = {
  goal: string;
  surface: CuaSurface;
  frame: ReflexFrame | null;
  observe: ReflexSurfaceDriver["observe"];
  act: ReflexSurfaceDriver["act"];
};
export type ReflexVisualFallbackResult =
  | ReflexResult
  | {
      ok?: boolean;
      status?: ReflexResult["status"];
      steps?: number;
      tier?: ReflexResult["tier"];
      detail?: string;
      cause?: string;
      reason?: string;
      candidateLabel?: string;
    };
export type ReflexServices = {
  projectId: string;
  scout: boolean;
  jev?: ReflexGoal["jev"];
  chatId: string | null;
  fallback?: (chat: string, lane: string) => Promise<ReflexModelFallback | null>;
  /**
   * Optional visual fallback invoked ONLY when `runReflexGoal` escalates with
   * `"uncertain"` on a broken accessibility tree / canvas-only screen (`<= 2`
   * interactive elements). Never called when tree matching succeeds.
   */
  visualFallback?: (
    input: ReflexVisualFallbackInput,
  ) => Promise<ReflexVisualFallbackResult | null | undefined>;
};
type GoalCall = {
  domain: string;
  input: Fields;
  services?: ReflexServices;
  web: boolean;
  mobile: boolean;
  signal?: AbortSignal;
  send(method: string, args: Fields): Promise<Fields>;
  read(capture?: boolean, fresh?: boolean): Promise<Fields>;
  canGuardPress(observation: Fields, node: Fields): boolean;
  describe(observation: Fields): { revision: string; treeRevision: string; elements: Fields[]; guard: { dialogs: unknown[]; windows?: unknown }; incompleteTree?: boolean };
};

const STALE_DISPATCH_ERROR_RE = /Batch page changed before dispatch|The observed control changed|The observed document reloaded|The observed page URL changed|row or container context changed|expired or was pruned|Stale or ambiguous element ref|No matching .* element was found/i;
const STATIC_CONTAINER_ROLE_RE = /^(?:ax)?(?:statictext|text|group|generic|document|window|scrollarea|pane|canvas|img|image|separator|none|presentation)$/i;

function countInteractiveElements(elements: readonly ReflexElement[]): number {
  let count = 0;
  for (const el of elements) {
    if (el.disabled || !el.ref.trim()) continue;
    if (STATIC_CONTAINER_ROLE_RE.test(el.role ?? "") && !el.editable) continue;
    count += 1;
  }
  return count;
}

function splitKeyChord(storedKey: string): { key: string; modifiers: string[] } {
  const parts = storedKey.split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length <= 1) return { key: storedKey.trim(), modifiers: [] };
  return { key: parts[parts.length - 1]!, modifiers: parts.slice(0, -1) };
}

const text = (...values: unknown[]) => values.find((v): v is string => typeof v === "string" && !!v.trim())?.trim() ?? "";
const roleOf = (node: Fields) => text(node.role, node.elementType, node.tagName);
const labelOf = (node: Fields) => text(node.label, node.title, node.text, node.ariaLabel, node.identifier);

// A list can recycle the same "Open" control for a different item. Its parent
// may be just an Actions wrapper. Bind the window's ordered content, excluding
// positions and transient refs. An appointment time is application content.
function itemContext(nodes: Fields[], target: Fields) {
  return nodes.filter((node) => {
    if (node.windowId !== target.windowId) return false;
    if (node === target || node.packageName !== "com.android.systemui" || node.clickable ||
        node.longClickable || node.focusable || node.checked != null) return true;
    const id = text(node.identifier, node.resourceId).split(":id/").pop()!;
    return !/^(?:clock|battery|battery_level|battery_percentage)$/i.test(id);
  }).map((node) => [node === target, roleOf(node), node.packageName, node.identifier, node.resourceId,
    node.testId, node.selector, node.label, node.title, node.ariaLabel, node.text, node.value]);
}

function visibleText(nodes: Fields[], dom?: Fields | null) {
  const messages = new Set<string>();
  const lines = new Set<string>();
  const plain = new Set<string>();
  for (const node of nodes) {
    if (node.password || node.editable || node.hidden || node.visible === false) continue;
    const role = roleOf(node);
    if (/^(?:ax)?(?:status|alert|heading|banner|display|statictext|h[1-6])$/i.test(role)) {
      const value = /statictext|display/i.test(role)
        ? text(node.value, node.text, node.label, node.title)
        : text(node.text, node.label, node.title);
      const group = /status|alert|banner/i.test(role) ? messages : lines;
      if (value) group.add(redactSecrets(value).slice(0, 180));
    } else if (!node.role && /^(?:div|span|p)$/i.test(role) && node.value == null && !node.handle) {
      const label = text(node.label, node.text);
      if (label) plain.add(redactSecrets(label).slice(0, 180));
    }
  }
  const preview = text(dom?.text, dom?.textPreview);
  if (preview) lines.add(redactSecrets(preview));
  return [...messages, ...lines, ...plain].join(" ").replace(/\s+/g, " ").slice(0, 600);
}

function inlineImage(value: unknown) {
  if (typeof value !== "string" || value.length > 134_000_000) return null;
  const prefix = /^data:image\/(?:png|jpe?g|webp);base64,/i.exec(value);
  if (!prefix) return null;
  const data = value.slice(prefix[0].length);
  return /^[a-zA-Z0-9+/]+={0,2}$/.test(data) ? Buffer.from(data, "base64") : null;
}

function rectangle(value: unknown): ReflexRect | undefined {
  const box = asRecord(value);
  if (!box) return;
  const { x, y, width, height } = box;
  if (typeof x === "number" && typeof y === "number" && typeof width === "number" && typeof height === "number"
      && [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0) return { x, y, width, height };
}

// Match visible state across sessions, excluding transient handles, window IDs
// and document generations. Only the digest enters the local flow cache.
function stateHash(observation: Fields, elements: Fields[]) {
  const dom = asRecord(observation.dom);
  const state = [observation.url, observation.title, dom?.textKey ?? dom?.text ?? dom?.textPreview,
    Array.isArray(observation.foreground) ? observation.foreground[1] : null,
    elements.map((node) => [roleOf(node), labelOf(node), node.context, node.identifier, node.text, node.value,
      node.checked, node.selected, node.expanded, node.disabled, node.enabled])];
  return createHash("sha256").update(JSON.stringify(state)).digest("hex");
}

function application(observation: Fields) {
  if (Array.isArray(observation.windows)) {
    return observation.windows.map((w) => text(w.bundleId, w.appName)).sort().join("|");
  }
  if (Array.isArray(observation.foreground)) return text(observation.foreground[0], observation.foregroundPackage);
  if (observation.foregroundPackage) return text(observation.foregroundPackage);
  const url = URL.parse(text(observation.url));
  if (url?.protocol === "file:") return url.pathname;
  return url && url.origin !== "null" ? url.origin : text(observation.cdpTargetId, observation.tabId);
}

export async function runCuaGoal(call: GoalCall) {
  const { domain, services, input, web, mobile, signal, send, describe } = call;
  const { goal, maxSteps = 8, noReplay = false } = input;
  if (typeof goal !== "string" || !goal.trim() || goal.length > 2000 || typeof noReplay !== "boolean"
      || typeof maxSteps !== "number" || !Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 32) {
    throw new Error("Expected a goal and a limit of 1–32 steps.");
  }
  const surface: CuaSurface = domain === "built_in_browser" ? "browser" : domain === "app_control" ? "app_control"
    : domain === "android_emulator" ? "android" : domain === "ios_simulator" ? "ios_sim" : desktopTarget(services?.scout ?? false).surface;
  const read = async (capture = false, fresh = true) => {
    signal?.throwIfAborted();
    const start = performance.now();
    const result = await call.read(capture, fresh);
    recordCuaObserve({ surface, durationMs: performance.now() - start, cached: result.cached === true });
    if (mobile && fresh && result.cached === true) throw new Error("Expected a fresh mobile observation.");
    return result;
  };
  const initial = await read(false, false);
  const app = application(initial);
  const lane = text(initial.laneId, initial.ownerLaneId, input.laneId);
  const scopeKey = JSON.stringify([services?.projectId, lane, app, initial.deviceUdid]);
  const sameTarget = (o: Fields) => application(o) === app && o.deviceUdid === initial.deviceUdid &&
    o.tabId === initial.tabId && o.sessionId === initial.sessionId && o.cdpTargetId === initial.cdpTargetId;
  let pending: Fields | undefined = initial;
  let lastClickHash: string | undefined;
  let current: ReplayScreen = { nodes: [], dialogs: [] };
  let view: ReflexObservation;
  let lastObservedView: ReflexObservation | null = null;
  let observed: Fields;
  type DescribedObservation = ReturnType<GoalCall["describe"]>;
  let snapshot: DescribedObservation;
  let pendingSnapshot: DescribedObservation | undefined;
  let frame: ReflexFrame | null = null;
  let viewport: ReflexRect | undefined;
  const describeObservation = (observation: Fields): DescribedObservation => describe(observation);
  const context = (visible: string) => JSON.stringify({
    visible,
    switches: view.elements.filter((el) => el.checked != null && el.label).slice(0, 12)
      .map((el) => [redactSecrets(el.label).slice(0, 60), el.checked]),
  });
  const controlLabel = (node: Fields) =>
    labelOf(node) || (mobile && /statictext/i.test(roleOf(node)) ? text(node.value) : "");
  const control = (node: Fields, index: number) => {
    const role = roleOf(node);
    const label = controlLabel(node);
    const tagName = text(node.tagName) || undefined;
    const context = text(node.context) || undefined;
    const placeholder = text(node.placeholder) || undefined;
    const editable = node.editable === true ? true : undefined;
    const rawOptions = Array.isArray(node.options)
      ? node.options
          .map((opt) => asRecord(opt))
          .filter((opt): opt is Fields => Boolean(opt))
          .map((opt) => ({ value: typeof opt.value === "string" ? opt.value : "", label: typeof opt.label === "string" ? opt.label : "" }))
          .filter((opt) => opt.value.length > 0 || opt.label.length > 0)
      : undefined;
    const toggle = /switch|toggle|checkbox/i.test(role + " " + text(node.elementType)) || typeof node.checked === "boolean";
    const checked = toggle ? checkedOf(node) ?? undefined : undefined;
    const metadata = asRecord(node.metadata);
    const unplaced = metadata?.ADEUnplaced || asRecord(metadata?.accessibility)?.ADEUnplaced;
    return {
      ref: String(index),
      role,
      label,
      ...(tagName ? { tagName } : {}),
      ...(context ? { context } : {}),
      ...(placeholder ? { placeholder } : {}),
      ...(editable ? { editable } : {}),
      ...(rawOptions && rawOptions.length > 0 ? { options: rawOptions } : {}),
      checked,
      bounds: rectangle(node.frame ?? node.bounds),
      disabled: node.mixed === true || isDisabled(node) || node.covered === true || node.fadingOut === true || node.password === true || !!unplaced ||
        node.hidden === true || node.visible === false || (/^tab$/i.test(role) && node.selected === true) ||
        (toggle && checked == null) || !text(mobile ? node.ref : node.handle),
    };
  };
  const valid = (observation: Fields, live = describeObservation(observation), ref = false) =>
    !live.guard.dialogs.length && sameTarget(observation) && observation.url === observed.url &&
    (ref ? isDeepStrictEqual(live.guard, snapshot.guard) : live.treeRevision === snapshot.treeRevision);
  const captureFrame = async (revision: string) => {
    signal?.throwIfAborted();
    if (revision !== view.revision || !viewport) return null;
    const captured = mobile ? await send("frame", {}) : await read(true);
    // Frame capture only needs the same target/URL/dialog/guard scope (`ref = true`),
    // so benign dynamic ticks (clocks, spinners) do not block OCR/vision fallback.
    if ((!mobile && !valid(captured, undefined, true)) || captured.screenshotWarning || captured.captureError ||
        (captured.deviceUdid != null && captured.deviceUdid !== observed.deviceUdid) ||
        (captured.laneId != null && captured.laneId !== lane)) return null;
    const path = text(captured.screenshotPath, captured.filePath);
    const source = path || inlineImage(captured.dataUrl);
    if (!source) return null;
    const size = await readFrame(source).catch(() => {
      recordCuaError({ surface, errorCode: "cua_frame_invalid" });
      return null;
    });
    if (!size) return null;
    const confirming = frame != null;
    frame = size;
    // The core compares overlapping labels in full-frame pixels.
    for (const node of view.elements) {
      const b = node.bounds;
      if (!confirming && b) node.bounds = {
        x: (b.x - viewport.x) * size.width / viewport.width, y: (b.y - viewport.y) * size.height / viewport.height,
        width: b.width * size.width / viewport.width, height: b.height * size.height / viewport.height,
      };
    }
    return frame;
  };
  const driver: ReflexSurfaceDriver = {
    captureFrame,
    async readContext() {
      // Agent observations on Electron contain only controls and a text
      // digest. Ask the same session for visible non-interactive labels.
      if (domain !== "app_control" || !observed.sessionId || !observed.cdpTargetId) return view.context!;
      signal?.throwIfAborted();
      // This is supplemental context. Never mix labels from another target
      // into the decision. The mandatory pre-click read still authorizes it.
      const extra = await send("getSnapshot", { includeScreenshot: false }).catch(() => null);
      signal?.throwIfAborted();
      if (!extra) {
        recordCuaFallback({ surface, backend: "cdp", kind: "tree", reason: "cua_context_unavailable" });
        return view.context!;
      }
      const session = asRecord(extra.session);
      if (session?.id !== observed.sessionId || session?.cdpTargetId !== observed.cdpTargetId || extra.url !== observed.url) {
        return view.context!;
      }
      const interactive = new Set(snapshot.elements.map((el) => el.selector).filter(Boolean));
      const labels = Array.isArray(extra.elements)
        ? visibleText(extra.elements.filter((el) => !interactive.has(el.selector))) : "";
      return labels ? context(labels) : view.context!;
    },
    async observe() {
      const observation = pending ?? await read();
      observed = observation;
      pending = undefined;
      frame = null;
      snapshot = pendingSnapshot ?? describeObservation(observation);
      pendingSnapshot = undefined;
      const { elements, revision, guard, incompleteTree } = snapshot;
      const dialogs = guard.dialogs.map((d) => Array.isArray(d) ? text(web ? d[2] : d[1]) : text(d));
      const dom = asRecord(observation.dom);
      const timeOrigin = typeof dom?.timeOrigin === "number" && Number.isFinite(dom.timeOrigin)
        ? dom.timeOrigin
        : undefined;
      current = { nodes: elements, dialogs, ...(timeOrigin != null ? { timeOrigin } : {}) };
      const screen = asRecord(observation.screen) ?? observation;
      const targetWindow = input.windowId != null && Array.isArray(observation.windows)
        ? observation.windows.find((w) => asRecord(w)?.id === input.windowId)
        : null;
      viewport = rectangle({ x: 0, y: 0, ...asRecord(dom?.viewport) })
        ?? rectangle(asRecord(targetWindow)?.bounds)
        ?? rectangle(asRecord(observation.display)?.bounds)
        ?? rectangle({ x: 0, y: 0, ...asRecord(observation.viewport) })
        ?? rectangle(screen.bounds)
        ?? rectangle({ x: 0, y: 0, width: screen.width, height: screen.height });
      view = {
        revision,
        blocked: dialogs.length > 0 || !sameTarget(observation),
        ...(incompleteTree ? { incompleteTree: true } : {}),
        ...(timeOrigin != null ? { timeOrigin } : {}),
        elements: elements.map(control),
      };
      view.context = context(visibleText(elements, dom));
      lastObservedView = view;
      return view;
    },
    async act(action, revision, consecutiveReplay) {
      // Model latency is unbounded relative to UI changes. Re-read the same
      // authorized target and bind the click to its new handle, never an index.
      const index = "ref" in action ? Number(action.ref) : -1;
      const button = snapshot.elements[index];
      const guardedPress = action.kind === "click" && consecutiveReplay && button && view.elements[index]?.checked == null &&
        call.canGuardPress(observed, button);
      const before = guardedPress ? observed : await read();
      const fresh = guardedPress ? snapshot : describeObservation(before);
      const observedTimeOrigin = asRecord(observed.dom)?.timeOrigin;
      const beforeTimeOrigin = asRecord(before.dom)?.timeOrigin;
      const documentReloaded = typeof observedTimeOrigin === "number"
        && typeof beforeTimeOrigin === "number"
        && observedTimeOrigin !== beforeTimeOrigin;
      if (revision !== snapshot.revision || documentReloaded || !valid(before, fresh, "ref" in action)) {
        if (fresh.guard.dialogs.length || !sameTarget(before) || before.url !== observed.url) {
          return "blocked";
        }
        if ("ref" in action && isDeepStrictEqual(fresh.guard.windows, snapshot.guard.windows)) {
          pending = before;
          pendingSnapshot = fresh;
          return "stale";
        }
        return "blocked";
      }
      let args: Fields;
      let method = mobile ? "tapElement" : web && domain === "app_control" ? "agentClick" : "click";
      if (action.kind === "fill") {
        if (web) method = domain === "app_control" ? "agentFill" : "fill";
        else if (mobile) method = "fillElement";
        else if (domain === "mac_desktop") method = "type";
        else return "blocked";
      } else if (action.kind === "select") {
        if (domain !== "built_in_browser") return "blocked";
        method = "selectOption";
      }
      let toggle: boolean | undefined;
      if ("ref" in action) {
        const target = view.elements[index];
        if (!button || !target || target.disabled) return "blocked";
        // A clock tick can change the tree and shift every index. Resolve
        // identity before using the new ref, including row `context` so a
        // recycled row at the same slot is rejected cleanly.
        const unchanged = fresh.treeRevision === snapshot.treeRevision;
        const matches = fresh.elements.filter((item) =>
          (!unchanged || !isDisabled(item)) && roleOf(item) === target.role && controlLabel(item) === target.label &&
          (item.context ?? null) === (button.context ?? null) &&
          item.identifier === button.identifier && item.selector === button.selector &&
          item.testId === button.testId && item.windowId === button.windowId &&
          item.resourceId === button.resourceId && item.packageName === button.packageName &&
          isDeepStrictEqual(item.framePath, button.framePath));
        const node = matches[0];
        if (matches.length !== 1 || !node) return "blocked";
        if (!unchanged && !isDeepStrictEqual(itemContext(snapshot.elements, button), itemContext(fresh.elements, node))) {
          return "blocked";
        }
        const live = control(node, index);
        if (live.disabled || live.checked !== target.checked ||
            node.enabled !== button.enabled || node.selected !== button.selected) return "blocked";
        toggle = action.kind === "click" ? target.checked : undefined;
        const key = mobile ? "ref" : "handle";
        if (!node[key] || fresh.elements.filter((item) => item[key] === node[key]).length !== 1) return "blocked";
        if (action.kind === "fill") {
          typed.push(action.value);
          args = web
            ? { handle: node.handle, value: action.value }
            : mobile
              ? { query: { ref: node.ref }, text: action.value }
              : { target: { handle: node.handle }, text: action.value, clear: true };
        } else if (action.kind === "select") {
          args = {
            handle: node.handle,
            ...(action.optionValue != null ? { value: action.optionValue } : {}),
            label: action.option,
          };
        } else {
          args = mobile ? { query: { ref: node.ref } } : { handle: node.handle, ...(guardedPress ? { guardedPress: true } : {}) };
        }
      } else {
        if (!frame || !viewport) return "blocked";
        const { point } = action;
        const original = frame;
        const live = await captureFrame(revision);
        if (!live || original.width !== live.width || original.height !== live.height ||
            await localPerceptionService.compareTarget(original.bytes, live.bytes, point.x, point.y) !== "stable" ||
            !valid(await read())) return "blocked";
        if (mobile) method = "tap";
        const x = Math.round(viewport.x + point.x * viewport.width / live.width);
        const y = Math.round(viewport.y + point.y * viewport.height / live.height);
        if (x < viewport.x || y < viewport.y || x >= viewport.x + viewport.width || y >= viewport.y + viewport.height) return "blocked";
        args = { x, y };
        if (domain === "app_control") args.coordinateSpace = "viewport";
      }
      signal?.throwIfAborted();
      let result: Fields;
      try {
        result = await send(method, { ...args, ...(web ? { batchGuard: before.batchGuard, waitAfterMs: 0,
          includeScreenshot: false, includeDiagnostics: false } : {}) });
      } catch (error) {
        if (!signal?.aborted && error instanceof Error && STALE_DISPATCH_ERROR_RE.test(error.message)) {
          const latest = await read().catch(() => null);
          if (!latest) throw error;
          const latestSnap = describeObservation(latest);
          if (latestSnap.guard.dialogs.length || !sameTarget(latest) || latest.url !== observed.url) {
            return "blocked";
          }
          pending = latest;
          pendingSnapshot = latestSnap;
          return "stale";
        }
        throw error;
      }
      if ((guardedPress && result.silent !== true) || result.focus === "none" || result.ok === false || result.success === false || asRecord(result.effect)?.status === "waiting_for_approval"
        || (Array.isArray(result.batchDialogs) && result.batchDialogs.length)) return "blocked";
      pending = (!mobile && asRecord(result.observation)) || await read();
      const after = describeObservation(pending);
      pendingSnapshot = after;
      if (after.guard.dialogs.length || !sameTarget(pending)) return "blocked";
      if ("point" in action && snapshot.treeRevision === after.treeRevision) {
        // A canvas can repaint without changing a single accessibility node.
        // Only a clear change at the dispatched point confirms the tap.
        const beforeTap = frame;
        const painted = await captureFrame(revision);
        if (!beforeTap || !painted || beforeTap.width !== painted.width || beforeTap.height !== painted.height ||
            await localPerceptionService.compareTarget(beforeTap.bytes, painted.bytes, action.point.x, action.point.y) !== "changed") {
          return "unconfirmed";
        }
        if (mobile && !valid(await read())) return "blocked";
      } else if (fresh.revision === after.revision) {
        if (action.kind === "click") return "unconfirmed";
        // For unchanged fill/select revisions, confirm either via the driver's
        // own effect check (covers redacted/password fields) or by verifying
        // the live control actually holds the requested value/option.
        const driverObserved = asRecord(result.effect)?.status === "observed";
        if (!driverObserved) {
          const was = button;
          const afterMatches = was
            ? after.elements.filter((el) =>
              roleOf(el) === roleOf(was)
              && (was.context ?? null) === (el.context ?? null)
              && (was.selector ? el.selector === was.selector : was.identifier ? el.identifier === was.identifier : labelOf(el) === labelOf(was)))
            : [];
          const liveEl = afterMatches.length === 1 ? afterMatches[0] : null;
          if (!liveEl) return "unconfirmed";
          if (action.kind === "fill") {
            if (typeof liveEl.value !== "string" || liveEl.value !== action.value) return "unconfirmed";
          } else {
            const norm = (s: unknown) => (typeof s === "string" ? s.trim().toLowerCase() : "");
            const liveVal = norm(liveEl.value);
            const liveText = norm(liveEl.text);
            const wantedVal = norm(action.optionValue);
            const wantedOpt = norm(action.option);
            const selectedOptionMatches = Array.isArray(liveEl.options) && liveEl.options.some((opt) => {
              const rec = asRecord(opt);
              if (!rec) return false;
              const optVal = norm(rec.value);
              const optLabel = norm(rec.label);
              return optVal === liveVal && ((wantedVal && optVal === wantedVal) || (wantedOpt && (optVal === wantedOpt || optLabel === wantedOpt)));
            });
            const matched = (wantedVal && liveVal === wantedVal)
              || (wantedOpt && (liveVal === wantedOpt || liveText === wantedOpt))
              || selectedOptionMatches;
            if (!matched) return "unconfirmed";
          }
        }
      }
      lastClickHash = undefined;
      if (toggle != null) {
        const was = button!;
        const matches = after.elements.filter((el) => roleOf(el) === roleOf(was) &&
          (was.selector ? el.selector === was.selector : was.identifier ? el.identifier === was.identifier : labelOf(el) === labelOf(was)));
        if (matches.length !== 1 || checkedOf(matches[0]!) !== !toggle) return "unconfirmed";
      } else if (cache && "ref" in action) {
        const hash = stateHash(pending, after.elements);
        if (hash !== stateHash(before, fresh.elements)) {
          lastClickHash = hash;
          if (cache.confirmsFinalClick(hash)) {
            if (recordCapturedStep && button) {
              capturedSteps.push({
                stepAction: action.kind === "fill" ? "fill" : action.kind === "select" ? "select" : "click",
                node: button,
                nodes: current.nodes,
                dialogs: current.dialogs,
              });
            }
            return "done";
          }
        }
      }
      if (recordCapturedStep && "ref" in action && button) {
        capturedSteps.push({
          stepAction: toggle != null ? "toggle" : action.kind === "fill" ? "fill" : action.kind === "select" ? "select" : "click",
          ...(toggle != null ? { toggleTo: !toggle } : {}),
          node: button,
          nodes: current.nodes,
          dialogs: current.dialogs,
        });
      }
      return "observed";
    },
  };
  type CapturedActionStep = {
    stepAction: "click" | "fill" | "select" | "toggle";
    toggleTo?: boolean;
    node: Fields;
    nodes: Fields[];
    dialogs: string[];
  };
  const capturedSteps: CapturedActionStep[] = [];
  let recordCapturedStep = false;
  const restorePendingObservation = () => {
    pending = observed;
    pendingSnapshot = snapshot;
  };
  const getObservedState = (): { view: ReflexObservation | null; observed: Fields | undefined } => ({
    view: lastObservedView,
    observed,
  });
  // Keep the typed-value exclusion list shared by fingerprinting, healing,
  // exact replay, and parameterized template replay.
  const typed: string[] = [];
  let cache: ReturnType<typeof reflexMemory> | null = null;

  const canFillSurface = web || mobile || domain === "mac_desktop";
  const canPressSurface = web || mobile || domain === "mac_desktop";
  const paramMatch = !noReplay && app && !hasExactFlow({ surface, scopeKey, goalKey: goal })
    ? lookupParameterizedFlow({ surface, scopeKey, goal })
    : null;

  if (
    paramMatch
    && paramMatch.steps.length > 0
    && paramMatch.steps.length <= maxSteps
    && paramMatch.steps.every((step) =>
      step.action === "click"
      || step.action === "toggle"
      || (step.action === "fill" && canFillSurface)
      || (step.action === "press" && canPressSurface))
  ) {
    if (mobile && initial.cached === true && paramMatch.steps[0]?.action === "toggle") pending = undefined;
    let boundTimeOrigin: number | null = null;
    let executedSteps = 0;
    const replayStartedAt = performance.now();
    let replayOutcome: (ReflexResult & { ok: boolean; doNotReplay?: true }) | null = null;
    let fellThrough = false;

    for (let stepIndex = 0; stepIndex < paramMatch.steps.length; stepIndex += 1) {
      const step = paramMatch.steps[stepIndex]!;
      let staleRetries = 0;
      let stepDone = false;

      while (!stepDone) {
        const obs = await driver.observe();
        if (!obs.revision.trim()) {
          replayOutcome = {
            status: "escalate",
            reason: "invalid_input",
            steps: executedSteps,
            tier: "replay",
            detail: "Driver returned an empty observation revision.",
            ok: false,
            doNotReplay: true,
          };
          break;
        }
        if (obs.blocked) {
          recordParameterizedOutcome({ templateId: paramMatch.templateId, outcome: "miss" });
          replayOutcome = {
            status: "blocked_safety",
            reason: "driver_blocked",
            candidateLabel: "",
            steps: executedSteps,
            tier: "replay",
            ok: false,
            doNotReplay: true,
          };
          break;
        }
        const liveTimeOrigin = typeof obs.timeOrigin === "number" && Number.isFinite(obs.timeOrigin)
          ? obs.timeOrigin
          : (typeof current.timeOrigin === "number" && Number.isFinite(current.timeOrigin) ? current.timeOrigin : null);
        if (stepIndex === 0 && liveTimeOrigin != null) boundTimeOrigin = liveTimeOrigin;

        const matched = matchParameterizedStep(step, current.nodes, {
          surface,
          dialogs: current.dialogs,
          timeOrigin: liveTimeOrigin,
          expectedTimeOrigin: stepIndex > 0 ? boundTimeOrigin : null,
          incompleteTree: obs.incompleteTree === true,
          slots: paramMatch.slots,
        });

        if (!matched.matched) {
          if (matched.reason !== "incomplete_tree" && matched.reason !== "dialogs_unknown") {
            recordParameterizedOutcome({ templateId: paramMatch.templateId, outcome: "miss" });
          }
          if (executedSteps === 0) {
            restorePendingObservation();
            fellThrough = true;
          } else if (matched.reason === "unexpected_modal" || matched.reason === "sensitive_target") {
            replayOutcome = {
              status: "blocked_safety",
              reason: "driver_blocked",
              candidateLabel: "",
              steps: executedSteps,
              tier: "replay",
              ok: false,
              doNotReplay: true,
            };
          } else {
            replayOutcome = {
              status: "escalate",
              reason: "uncertain",
              steps: executedSteps,
              tier: "replay",
              detail: `Parameterized replay stopped: ${matched.reason}`,
              ok: false,
              doNotReplay: true,
            };
          }
          break;
        }

        if (step.action === "toggle") {
          if (matched.toggle === "unknown") {
            recordParameterizedOutcome({ templateId: paramMatch.templateId, outcome: "miss" });
            if (executedSteps === 0) {
              restorePendingObservation();
              fellThrough = true;
            } else {
              replayOutcome = {
                status: "blocked_safety",
                reason: "driver_blocked",
                candidateLabel: "",
                steps: executedSteps,
                tier: "replay",
                ok: false,
                doNotReplay: true,
              };
            }
            break;
          }
          if (matched.toggle === "already_set") {
            stepDone = true;
            continue;
          }
        }

        if (step.action === "press") {
          signal?.throwIfAborted();
          const keyMethod = domain === "built_in_browser"
            ? "dispatchKey"
            : domain === "app_control"
              ? "agentPress"
              : mobile
                ? "pressKey"
                : "press";
          const chord = splitKeyChord(step.key);
          const keyArgs: Fields = web
            ? {
                key: step.key,
                batchGuard: getObservedState().observed?.batchGuard,
                waitAfterMs: 0,
                includeScreenshot: false,
                includeDiagnostics: false,
              }
            : {
                key: chord.key,
                ...(chord.modifiers.length > 0 ? { modifiers: chord.modifiers } : {}),
              };
          const keyResult = await send(keyMethod, keyArgs);
          if (
            keyResult.ok === false
            || keyResult.success === false
            || asRecord(keyResult.effect)?.status === "waiting_for_approval"
            || (Array.isArray(keyResult.batchDialogs) && keyResult.batchDialogs.length)
          ) {
            recordParameterizedOutcome({ templateId: paramMatch.templateId, outcome: "miss" });
            replayOutcome = {
              status: "blocked_safety",
              reason: "driver_blocked",
              candidateLabel: step.key,
              steps: executedSteps,
              tier: "replay",
              ok: false,
              doNotReplay: true,
            };
            break;
          }
          pending = (!mobile && asRecord(keyResult.observation)) || await read();
          pendingSnapshot = describeObservation(pending);
          if (pendingSnapshot.guard.dialogs.length || !sameTarget(pending)) {
            recordParameterizedOutcome({ templateId: paramMatch.templateId, outcome: "miss" });
            replayOutcome = {
              status: "blocked_safety",
              reason: "driver_blocked",
              candidateLabel: step.key,
              steps: executedSteps,
              tier: "replay",
              ok: false,
              doNotReplay: true,
            };
            break;
          }
          executedSteps += 1;
          stepDone = true;
          continue;
        }

        const nodeIndex = matched.element ? current.nodes.indexOf(matched.element) : -1;
        const target = obs.elements[nodeIndex];
        const savedContext = step.target.context ?? "";
        const liveObsContext = (target?.context ?? "").replace(/\s+/g, " ").trim().toLowerCase();
        const liveNodeContext = (matched.element?.context ?? "").replace(/\s+/g, " ").trim().toLowerCase();
        if (
          !target
          || target.disabled
          || !target.label
          || (step.action === "toggle") !== (target.checked != null)
          || liveObsContext !== liveNodeContext
          || (savedContext && liveObsContext !== savedContext)
        ) {
          recordParameterizedOutcome({ templateId: paramMatch.templateId, outcome: "miss" });
          if (executedSteps === 0) {
            restorePendingObservation();
            fellThrough = true;
          } else {
            replayOutcome = {
              status: "blocked_safety",
              reason: "driver_blocked",
              candidateLabel: target?.label ?? "",
              steps: executedSteps,
              tier: "replay",
              ok: false,
              doNotReplay: true,
            };
          }
          break;
        }

        const replayAction: ReflexAction = step.action === "fill"
          ? { kind: "fill", ref: target.ref, value: matched.fillValue! }
          : { kind: "click", ref: target.ref };
        const effect = await driver.act(replayAction, obs.revision, executedSteps > 0);
        if (effect === "stale" && staleRetries < 2) {
          staleRetries += 1;
          continue;
        }
        if (effect === "blocked") {
          recordParameterizedOutcome({ templateId: paramMatch.templateId, outcome: "miss" });
          replayOutcome = {
            status: "blocked_safety",
            reason: "driver_blocked",
            candidateLabel: target.label,
            steps: executedSteps,
            tier: "replay",
            ok: false,
            doNotReplay: true,
          };
          break;
        }
        if (effect !== "observed" && effect !== "done") {
          recordParameterizedOutcome({ templateId: paramMatch.templateId, outcome: "miss" });
          if (executedSteps === 0) {
            restorePendingObservation();
            fellThrough = true;
          } else {
            replayOutcome = {
              status: "escalate",
              reason: "unconfirmed",
              steps: executedSteps,
              tier: "replay",
              detail: "The replayed parameterized action produced no observable screen change.",
              ok: false,
              doNotReplay: true,
            };
          }
          break;
        }
        executedSteps += 1;
        stepDone = true;
      }

      if (fellThrough || replayOutcome) break;
    }

    if (replayOutcome) return replayOutcome;
    if (!fellThrough) {
      recordParameterizedOutcome({
        templateId: paramMatch.templateId,
        outcome: "hit",
        savedMs: Math.round(performance.now() - replayStartedAt),
      });
      return { status: "done", steps: executedSteps, tier: "replay", ok: true };
    }
  }

  recordCapturedStep = !noReplay && Boolean(app);
  cache = noReplay || !app ? null : reflexMemory({ surface, scopeKey, goalKey: goal }, () => current, typed);
  // A satisfied toggle can advance or finish replay without going through
  // act's fresh guard. Use the cache for scope only in that case.
  if (mobile && initial.cached === true && cache?.startsWithToggle) pending = undefined;
  const result = await runReflexGoal({
    surface, scopeKey, goal, maxSteps, driver, memory: cache?.memory, perception: reflexPerception,
    jev: services?.jev, modelFallback: services?.chatId && services.fallback
      ? () => services.fallback!(services.chatId!, lane) : undefined,
  });
  cache?.finish(result, lastClickHash);

  if (result.status === "done" && !noReplay && app && typed.length > 0 && capturedSteps.length === result.steps) {
    const paramSteps: CuaParameterizedStepInput[] = [];
    let allFingerprinted = true;
    for (const captured of capturedSteps) {
      const fp = fingerprintElement(captured.stepAction, captured.node, captured.nodes, {
        surface,
        dialogs: captured.dialogs,
        typed,
      });
      if (!fp.ok) {
        allFingerprinted = false;
        break;
      }
      if (captured.stepAction === "toggle") {
        paramSteps.push({ action: "toggle", to: captured.toggleTo ?? false, target: fp.fingerprint, risky: 0 });
      } else {
        paramSteps.push({ action: captured.stepAction, target: fp.fingerprint, risky: 0 });
      }
    }
    if (allFingerprinted && paramSteps.length > 0) {
      recordParameterizedFlow({ surface, scopeKey, goal, typed, steps: paramSteps });
    }
  }

  let finalResult: ReflexResult = result;
  const finalView = getObservedState().view;
  if (
    result.status === "escalate"
    && result.reason === "uncertain"
    && services?.visualFallback
    && finalView
    && !finalView.blocked
    && countInteractiveElements(finalView.elements) <= 2
  ) {
    try {
      const fallbackFrame = frame ?? await captureFrame(finalView.revision).catch(() => null);
      const fallbackResult = await services.visualFallback({
        goal,
        surface,
        frame: fallbackFrame,
        observe: driver.observe,
        act: driver.act,
      });
      if (fallbackResult) {
        if (fallbackResult.status === "done" || (!fallbackResult.status && fallbackResult.ok === true)) {
          finalResult = {
            status: "done",
            steps: typeof fallbackResult.steps === "number" ? fallbackResult.steps : result.steps,
            tier: fallbackResult.tier ?? "jev_vision",
            ...(fallbackResult.detail ? { detail: fallbackResult.detail } : {}),
          };
        } else if (fallbackResult.status === "blocked_safety") {
          finalResult = {
            status: "blocked_safety",
            reason: fallbackResult.reason === "risky" || fallbackResult.reason === "destructive_mismatch"
              ? fallbackResult.reason
              : "driver_blocked",
            candidateLabel: typeof fallbackResult.candidateLabel === "string" ? fallbackResult.candidateLabel : "",
            steps: typeof fallbackResult.steps === "number" ? fallbackResult.steps : result.steps,
            ...(fallbackResult.tier ? { tier: fallbackResult.tier } : {}),
            ...(fallbackResult.detail ? { detail: fallbackResult.detail } : {}),
          };
        } else if (fallbackResult.status === "escalate") {
          finalResult = {
            status: "escalate",
            reason: fallbackResult.reason === "invalid_input"
              || fallbackResult.reason === "unconfirmed"
              || fallbackResult.reason === "driver_failed"
              || fallbackResult.reason === "step_limit"
              ? fallbackResult.reason
              : "uncertain",
            steps: typeof fallbackResult.steps === "number" ? fallbackResult.steps : result.steps,
            ...(fallbackResult.tier ? { tier: fallbackResult.tier } : {}),
            ...(fallbackResult.detail ? { detail: fallbackResult.detail } : {}),
            ...(fallbackResult.cause ? { cause: fallbackResult.cause } : {}),
          };
        }
      }
    } catch (error) {
      recordCuaError({ surface, errorCode: "cua_visual_fallback_failed" });
      const cause = redactSecrets(error instanceof Error ? error.message : String(error ?? ""))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 240);
      finalResult = {
        ...result,
        ...(cause ? { cause } : {}),
      };
    }
  }

  return { ...finalResult, ok: finalResult.status === "done", ...(finalResult.status !== "done" ? { doNotReplay: true } : {}) };
}
