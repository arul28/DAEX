import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { desktopTarget, recordCuaError, recordCuaFallback, recordCuaObserve } from "../../../desktop/src/main/services/analytics/cuaProductAnalytics";
import { runReflexGoal, type ReflexGoal, type ReflexFrame, type ReflexModelFallback, type ReflexObservation,
  type ReflexRect, type ReflexSurfaceDriver } from "../../../desktop/src/main/services/cua/reflex";
import { checkedOf, isDisabled } from "../../../desktop/src/main/services/cua/muscleMemory/stepFingerprint";
import { reflexMemory, type ReplayScreen } from "../../../desktop/src/main/services/cua/reflex/memory";
import { reflexPerception } from "../../../desktop/src/main/services/cua/reflex/perception";
import { readFrame } from "../../../desktop/src/main/services/cua/perception/image";
import { localPerceptionService } from "../../../desktop/src/main/services/cua/perception";
import { redactSecrets } from "../../../desktop/src/main/utils/redaction";
import { asRecord } from "../../../desktop/src/main/services/shared/utils";
import type { CuaSurface } from "../../../desktop/src/shared/types/cuaTelemetry";

type Fields = Record<string, unknown>;
export type ReflexServices = {
  projectId: string;
  scout: boolean;
  jev?: ReflexGoal["jev"];
  chatId: string | null;
  fallback?: (chat: string, lane: string) => Promise<ReflexModelFallback | null>;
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
  describe(observation: Fields): { revision: string; treeRevision: string; elements: Fields[]; guard: { dialogs: unknown[] } };
};

const text = (...values: unknown[]) => values.find((v): v is string => typeof v === "string" && !!v.trim())?.trim() ?? "";
const roleOf = (node: Fields) => text(node.role, node.elementType, node.tagName);
const labelOf = (node: Fields) => text(node.label, node.title, node.text, node.ariaLabel, node.identifier);

// A list can recycle the same "Open" control for a different document.
// Android paths locate the containing group, but its position isn't identity.
// With a flat tree, conservatively bind the surrounding window's labels.
function itemContext(nodes: Fields[], target: Fields) {
  const parent = text(target.path).split(".").slice(0, -1).join(".");
  const windowNodes = nodes.filter((node) => node.windowId === target.windowId);
  const group = parent ? windowNodes.filter((node) =>
    node.path === parent || text(node.path).startsWith(parent + ".")) : [];
  // An unlabelled wrapper around the button gives no evidence about its item.
  const labelled = group.some((node) => node !== target && text(node.label, node.title, node.text, node.value));
  return (labelled ? group : windowNodes).filter((node) => {
    if (node === target || (labelled && node.packageName !== "com.android.systemui")) return true;
    // Exclude passive status readings, never an actionable time or percentage.
    return node.clickable || !/^(?:textview|(?:ax)?statictext|status|text)$/i.test(roleOf(node)) ||
      !/^(?:\d{1,2}:\d\d(?::\d\d)?(?:\s*[ap]m)?|\d{1,3}\s*%)$/i.test(text(node.text, node.value, labelOf(node)));
  }).map((node) => [node === target, roleOf(node), node.identifier, node.resourceId, node.testId,
    labelOf(node), node.text, node.value]);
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
    elements.map((node) => [roleOf(node), labelOf(node), node.identifier, node.text, node.value,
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
  let observed: Fields;
  let snapshot: ReturnType<GoalCall["describe"]>;
  let pendingSnapshot: typeof snapshot | undefined;
  let acted = false;
  let frame: ReflexFrame | null = null;
  let viewport: ReflexRect | undefined;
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
    const toggle = /switch|toggle|checkbox/i.test(role + " " + text(node.elementType)) || typeof node.checked === "boolean";
    const checked = toggle ? checkedOf(node) ?? undefined : undefined;
    const metadata = asRecord(node.metadata);
    const unplaced = metadata?.ADEUnplaced || asRecord(metadata?.accessibility)?.ADEUnplaced;
    return { ref: String(index), role, label, checked, bounds: rectangle(node.frame ?? node.bounds),
      disabled: node.mixed === true || isDisabled(node) || node.password === true || !!unplaced ||
        node.hidden === true || node.visible === false || (/^tab$/i.test(role) && node.selected === true) ||
        (toggle && checked == null) || !text(mobile ? node.ref : node.handle) };
  };
  const valid = (observation: Fields, live = describe(observation), ref = false) =>
    !live.guard.dialogs.length && sameTarget(observation) && observation.url === observed.url &&
    (ref ? isDeepStrictEqual(live.guard, snapshot.guard) : live.treeRevision === snapshot.treeRevision);
  const captureFrame = async (revision: string) => {
    signal?.throwIfAborted();
    if (input.windowId != null || revision !== view.revision || !viewport) return null;
    const captured = mobile ? await send("frame", {}) : await read(true);
    if ((!mobile && !valid(captured)) || captured.screenshotWarning || captured.captureError ||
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
      if (domain !== "app_control" || !acted || !observed.sessionId || !observed.cdpTargetId) return view.context!;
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
      snapshot = pendingSnapshot ?? describe(observation);
      pendingSnapshot = undefined;
      const { elements, revision, guard } = snapshot;
      const dialogs = guard.dialogs.map((d) => Array.isArray(d) ? text(web ? d[2] : d[1]) : text(d));
      current = { nodes: elements, dialogs };
      const screen = asRecord(observation.screen) ?? observation;
      const dom = asRecord(observation.dom);
      viewport = rectangle({ x: 0, y: 0, ...asRecord(dom?.viewport) }) ?? rectangle(asRecord(observation.display)?.bounds)
        ?? rectangle({ x: 0, y: 0, ...asRecord(observation.viewport) })
        ?? rectangle(screen.bounds) ?? rectangle({ x: 0, y: 0, width: screen.width, height: screen.height });
      view = {
        revision,
        blocked: dialogs.length > 0 || !sameTarget(observation),
        elements: elements.map(control),
      };
      view.context = context(visibleText(elements, dom));
      return view;
    },
    async act(action, revision, consecutiveReplay) {
      // Model latency is unbounded relative to UI changes. Re-read the same
      // authorized target and bind the click to its new handle, never an index.
      const index = "ref" in action ? Number(action.ref) : -1;
      const button = snapshot.elements[index];
      const guardedPress = consecutiveReplay && button && view.elements[index]?.checked == null &&
        call.canGuardPress(observed, button);
      const before = guardedPress ? observed : await read();
      const fresh = guardedPress ? snapshot : describe(before);
      if (revision !== snapshot.revision || !valid(before, fresh, "ref" in action)) return "blocked";
      let args: Fields;
      let method = mobile ? "tapElement" : web && domain === "app_control" ? "agentClick" : "click";
      let toggle: boolean | undefined;
      if ("ref" in action) {
        const target = view.elements[index];
        if (!button || !target || target.disabled) return "blocked";
        // A clock tick can change the tree and shift every index. Resolve
        // identity before using the new ref. Only an unchanged tree lets us
        // distinguish a pre-existing disabled namesake from a swapped target.
        const unchanged = fresh.treeRevision === snapshot.treeRevision;
        const matches = fresh.elements.filter((item) =>
          (!unchanged || !isDisabled(item)) && roleOf(item) === target.role && controlLabel(item) === target.label &&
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
        toggle = target.checked;
        const key = mobile ? "ref" : "handle";
        if (!node[key] || fresh.elements.filter((item) => item[key] === node[key]).length !== 1) return "blocked";
        args = mobile ? { query: { ref: node.ref } } : { handle: node.handle, ...(guardedPress ? { guardedPress: true } : {}) };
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
      const result = await send(method, { ...args, ...(web ? { batchGuard: before.batchGuard, waitAfterMs: 0,
        includeScreenshot: false, includeDiagnostics: false } : {}) });
      if ((guardedPress && result.silent !== true) || result.focus === "none" || result.ok === false || result.success === false || asRecord(result.effect)?.status === "waiting_for_approval"
        || (Array.isArray(result.batchDialogs) && result.batchDialogs.length)) return "blocked";
      pending = (!mobile && asRecord(result.observation)) || await read();
      acted = true;
      const after = describe(pending);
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
      } else if (fresh.revision === after.revision) return "unconfirmed";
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
          if (cache.confirmsFinalClick(hash)) return "done";
        }
      }
      return "observed";
    },
  };
  // Reflex currently emits clicks only. Keep the typed-value exclusion list
  // shared by fingerprinting, healing and recording as more verbs are added.
  const typed: string[] = [];
  const cache = noReplay || !app ? null : reflexMemory({ surface, scopeKey, goalKey: goal }, () => current, typed);
  // A satisfied toggle can advance or finish replay without going through
  // act's fresh guard. Use the cache for scope only in that case.
  if (mobile && initial.cached === true && cache?.startsWithToggle) pending = undefined;
  const result = await runReflexGoal({
    surface, scopeKey, goal, maxSteps, driver, memory: cache?.memory, perception: reflexPerception,
    jev: services?.jev, modelFallback: services?.chatId && services.fallback
      ? () => services.fallback!(services.chatId!, lane) : undefined,
  });
  cache?.finish(result, lastClickHash);
  return { ...result, ok: result.status === "done", ...(result.status !== "done" ? { doNotReplay: true } : {}) };
}
