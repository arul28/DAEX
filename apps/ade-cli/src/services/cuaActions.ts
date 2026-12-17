import type { ReflexServices } from "./cuaGoal";
import { createHash, randomBytes } from "node:crypto";

type Fields = Record<string, unknown>;
type Invoke = (args: Fields) => Promise<unknown>;
type CuaRuntime = { sessionService?: { get(id: string): { laneId?: string | null } | null | undefined } };
const record = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
// Native JSON encoders need not preserve dictionary order between walks.
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value, (_, item: unknown) =>
  record(item) ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item)).digest("base64url").slice(0, 16);

const methods: Record<string, Record<string, string>> = {
  built_in_browser: { drag: "drag", click: "click", fill: "fill", type: "typeText", key: "dispatchKey", clear: "clear", settle: "settle" },
  app_control: { drag: "agentClick", click: "agentClick", fill: "agentFill", type: "agentType", key: "agentPress", clear: "agentClear", settle: "settle" },
  mac_desktop: { drag: "drag", click: "click", type: "type", key: "press", press: "press" },
  ios_simulator: { drag: "drag", tap: "tap", "tap-element": "tapElement", type: "typeText", key: "pressKey" },
  android_emulator: { drag: "swipe", tap: "tap", "tap-element": "tapElement", type: "sendText", key: "pressKey" },
};

type Step = { action: string; args: Fields };

// Validate the entire plan before input. Only the outer call chooses a
// surface, device and caller. Steps cannot carry routing or policy options.
function parseSteps(domain: string, steps: unknown): Step[] {
  if (!Array.isArray(steps) || !steps.length || steps.length > 64 ||
      (steps.length > 32 && !steps.every((step) => record(step) && step.action === "drag"))) {
    throw new Error("Batch needs 1–32 steps or up to 64 drags.");
  }
  let segmentCount = 0;
  return steps.map((step, index) => {
    const invalid = () => new Error(`Invalid ${domain} batch step ${index + 1}.`);
    if (!record(step) || typeof step.action !== "string" || !Object.hasOwn(methods[domain]!, step.action)) throw invalid();
    const { action, ...args } = step;
    const fields = Object.keys(args);
    const only = (...keys: string[]) => fields.every((key) => keys.includes(key));
    const string = (key: string) => typeof args[key] === "string" && args[key].length > 0;
    const point = () => Number.isFinite(args.x) && Number.isFinite(args.y);
    const make = (payload: Fields) => ({ action: methods[domain]![action]!, args: payload });
    if (action === "drag") {
      const points = only("points") ? args.points : only("fromX", "fromY", "toX", "toY")
        ? [[args.fromX, args.fromY], [args.toX, args.toY]] : null;
      if (!Array.isArray(points) || points.length < 2 || points.length > 128 ||
          !points.every((pair) => Array.isArray(pair) && pair.length === 2 && pair.every(Number.isFinite))) throw invalid();
      segmentCount += points.length - 1;
      if (segmentCount > 256) throw new Error("A batch can draw at most 256 segments.");
      const path = points.map(([x, y]) => ({ x: Number(x), y: Number(y) }));
      const from = path[0]!;
      const to = path.at(-1)!;
      if (domain === "built_in_browser" || domain === "app_control") {
        return make({ ...from, toX: to.x, toY: to.y, dragPath: path, coordinateSpace: "viewport" });
      }
      if (domain === "mac_desktop") {
        const durationMs = Math.max(80, Math.min(2_000, (path.length - 1) * 40));
        return make(path.length > 2 ? { from, to, path, durationMs } : { from, to, durationMs: 80 });
      }
      if (domain === "ios_simulator" || domain === "android_emulator") {
        if (path.length > 2) {
          return { action: "touchPath", args: { points: path, durationMs: Math.max(120, Math.min(2_500, (path.length - 1) * 40)) } };
        }
        return domain === "ios_simulator"
          ? make({ startX: from.x, startY: from.y, endX: to.x, endY: to.y, durationMs: 120 })
          : make({ fromX: from.x, fromY: from.y, toX: to.x, toY: to.y, durationMs: 120 });
      }
    }
    if (action === "settle" && only("quietMs", "timeoutMs", "ignoreNetwork")) {
      const validNum = (key: string) => args[key] == null || (typeof args[key] === "number" && Number.isFinite(args[key]) && args[key] >= 0);
      const validBool = (key: string) => args[key] == null || typeof args[key] === "boolean";
      if (validNum("quietMs") && validNum("timeoutMs") && validBool("ignoreNetwork")) return make(args);
    }
    if (action === "type" && only("text") && string("text")) return make(args);
    if ((action === "key" || action === "press") && only("key") && string("key")) return make(args);
    if ((action === "click" || action === "tap") && only("x", "y") && point()) return make(args);
    if (action === "tap-element" && only("ref", "label", "identifier", "text") && fields.length === 1 && string(fields[0]!)) {
      return make({ query: args });
    }
    if (["click", "fill", "clear"].includes(action)) {
      const target = domain === "mac_desktop" ? ["handle", "text"] : ["handle", "selector", "testId", "text"];
      const fill = action === "fill";
      if (fill && typeof args.value !== "string") throw invalid();
      if (only(...target, ...(fill ? ["value"] : [])) && fields.length === (fill ? 2 : 1) && target.some(string)) return make(args);
    }
    throw invalid();
  });
}

type Entry = { digest: string; ref: string };
type Baseline = { document?: number; surface: string; generation: number; frameHash: string; entries: Map<string, Entry> };
const caches = new WeakMap<object, Map<string, Baseline>>();
const epoch = randomBytes(6).toString("hex");
let generation = 0;

function elements(observation: Fields): Fields[] {
  const source = record(observation.dom) ? observation.dom : observation;
  if (!Array.isArray(source.elements) || !source.elements.every(record)) throw new Error("No element snapshot available.");
  return source.elements;
}

function screen(observation: Fields, previous?: Baseline, known = previous) {
  const entries = new Map<string, Entry>();
  const targets = new Map<string, Fields>();
  const rawHandles = new Map<string, Fields | null>();
  const added: Fields[] = [], changed: Fields[] = [];
  const seen = new Map<string, number>();
  const next = ++generation;
  const document = typeof observation.batchGuard === "string" ? JSON.parse(observation.batchGuard)[0] : undefined;
  const surface = hash([observation.tabId, observation.cdpTargetId, observation.sessionId, observation.url,
    observation.deviceUdid, observation.foregroundPackage]);
  for (const element of elements(observation)) {
    const { index, handle, ref, ...data } = element;
    const stableRef = typeof ref === "string" && /^obs-.*:e:\d+$/.test(ref) ? undefined : ref;
    const identity = hash([data.framePath, data.windowId, data.role, data.testId ?? data.selector ?? data.identifier ?? stableRef ?? data.id ?? index]);
    const occurrence = seen.get(identity) ?? 0;
    seen.set(identity, occurrence + 1);
    const id = identity + ":" + occurrence;
    const old = previous?.entries.get(id);
    const digest = hash(data);
    const live = known?.surface === surface && (known.document == null || known.document === document)
      ? known.entries.get(id) : undefined;
    const alias = live?.digest === digest ? live.ref : `cua-${epoch}-${next}-${entries.size}`;
    entries.set(id, { digest, ref: alias });
    targets.set(alias, element);
    if (typeof handle === "string" && handle) {
      rawHandles.set(handle, rawHandles.has(handle) ? null : element);
    }
    if (old?.digest !== digest || old.ref !== alias) {
      (old ? changed : added).push({ ...(old ? { previousRef: old.ref } : {}), ...data, ...(handle ? { handle: alias } : { ref: alias }) });
    }
  }
  const removed: string[] = [];
  for (const [key, entry] of previous?.entries ?? []) if (!entries.has(key)) removed.push(entry.ref);
  const dom = record(observation.dom) ? observation.dom : {};
  const windows = Array.isArray(observation.windows) ? observation.windows.filter(record)
    .map(({ iconPng: _icon, ...window }) => window) : undefined;
  const frameHash = hash([surface, observation.frameHash, windows, observation.url, observation.title, observation.foregroundPackage,
    dom.textKey, dom.scroll, dom.focusKey, dom.viewport, Array.from(entries, ([id, entry]) => [id, entry.digest])]);
  const unchanged = previous?.frameHash === frameHash && !changed.length;
  const baseline = { entries, surface, document, frameHash, generation: known?.frameHash === frameHash && known.document === document ? known.generation : next };
  const diff = {
    ...(observation.screenshotScale != null ? {
      screenshotScale: observation.screenshotScale, coordinateSpace: observation.coordinateSpace,
      displayBounds: observation.displayBounds, screenshotSize: observation.screenshotSize,
    } : {}),
    generation: baseline.generation, frameHash, unchanged, added, changed, removed,
    ...(observation.cached === true ? { cached: true, capturedAt: observation.capturedAt } : {}) };
  return { baseline, diff, targets, rawHandles };
}

function guard(observation: Fields, web: boolean, allowEmpty = false, allowIncomplete = false) {
  if (web) {
    if (typeof observation.batchGuard !== "string") throw new Error("This target does not support guarded batches.");
    const [document, url, dialogs] = JSON.parse(observation.batchGuard);
    return { document, url, dialogs, target: observation.tabId ?? observation.cdpTargetId };
  }
  const incomplete = Boolean(
    observation.truncated
    || (Array.isArray(observation.stalledApps) && observation.stalledApps.length)
    || (Array.isArray(observation.providers) && observation.providers.some((p) => record(p) && p.truncated)),
  );
  if (incomplete && !allowIncomplete) {
    throw new Error("Incomplete accessibility tree. Observe and continue one step at a time.");
  }
  const nodes = elements(observation);
  if (!nodes.length && !allowEmpty) throw new Error("Empty accessibility tree. Batch stopped.");
  const dialogs = nodes.filter((node) => /dialog|alert|sheet|popover|modal/i.test(
    [node.role, node.subrole, node.elementType, node.className, node.identifier].join(" "),
  )).map((node) => [node.role, node.title ?? node.label ?? node.text, node.identifier]);
  const windows = Array.isArray(observation.windows) ? observation.windows.filter(record).map((win) => {
    if (win.sheetOf != null || win.layer === 8) dialogs.push(["window", win.title, win.id]);
    return [win.id, win.pid, win.title, win.minimized, win.sheetOf, win.layer];
  }) : undefined;
  const navigation = nodes.filter((node) => /navigationbar|toolbar|heading/i.test(String(node.role ?? node.elementType)))
    .map((node) => [node.title ?? node.label ?? node.text, node.identifier]);
  return { dialogs, windows, navigation, target: observation.deviceUdid ?? observation.foregroundPackage, app: observation.foreground };
}

// Only a driver advertising live AX checks may reuse an initial walk.
// Other batches retain the full per-step observation and navigation guard.
function guardedButtons(observation: Fields) {
  if (observation.guardedPress !== true || !Array.isArray(observation.windows)
      || observation.windows.length !== 1 || !record(observation.windows[0])) return null;
  const window = observation.windows[0];
  const nodes = elements(observation);
  // Navigation-bearing windows require a full observation between clicks.
  // An unnamed title-bar toolbar alone (e.g. Calculator) is checked in AX.
  if (nodes.some((node) => /heading|navigationbar|webarea|tabgroup/i.test(String(node.role))
    || (node.role === "AXToolbar" && (node.title || node.label || node.identifier)))) return null;
  return nodes.filter((node) => node.windowId === window.id
    && node.enabled === true && node.role === "AXButton" && Array.isArray(node.actions) && node.actions.includes("AXPress"));
}

function pressTargets(plan: Step[], observation: Fields, current: ReturnType<typeof screen>) {
  const buttons = plan.length >= 2 && guardedButtons(observation);
  if (!buttons) return null;
  const handles: string[] = [];
  for (const { action, args } of plan) {
    if (action !== "click") return null;
    const label = typeof args.text === "string" ? args.text.trim().toLowerCase() : null;
    const node = typeof args.handle === "string" ? current.targets.get(args.handle) : undefined;
    const matches = buttons.filter((button) => node ? button === node : label &&
      [button.title, button.label, button.value, button.identifier].some((v) => typeof v === "string" && v.trim().toLowerCase() === label));
    const handle = matches[0]?.handle;
    if (matches.length !== 1 || typeof handle !== "string") return null;
    handles.push(handle);
  }
  return handles;
}

function targetScope(domain: string, observation: Fields): Fields {
  if (domain === "built_in_browser") return { tabId: observation.tabId };
  if (domain === "app_control") return { sessionId: observation.sessionId };
  if (domain === "ios_simulator") return { deviceUdid: observation.deviceUdid };
  return {};
}

/** The callback is the normal RPC path, including per-step authorization,
 * session holds, trace, proof ownership and usage. Never retry a write. */
export async function runCuaAction(runtime: CuaRuntime, caller: string, call: Fields, invoke: Invoke, signal?: AbortSignal, services?: ReflexServices): Promise<unknown> {
  const { domain, action } = call;
  if (typeof domain !== "string" || !Object.hasOwn(methods, domain) || typeof action !== "string") return invoke(call);
  const input = record(call.args) ? call.args : {};
  if (domain === "mac_desktop" && input.guardedPress != null) {
    throw new Error("Guarded presses are reserved for a resolved desktop batch.");
  }
  const goal = action === "do";
  const batch = action === "batch";
  const web = domain === "app_control" || domain === "built_in_browser";
  const mobile = domain === "ios_simulator" || domain === "android_emulator";
  const observe = mobile ? "getScreenSnapshot" : "observe";
  // Single actions can consume compact refs even when they are deliberately
  // excluded from the batch allowlist (scroll, hover, wait, ...).
  const tracked = action === observe || Object.values(methods[domain]!).includes(action);
  const isAlias = (value: unknown) => typeof value === "string" && value.startsWith("cua-");
  const hasAlias = isAlias(input.handle) || isAlias(input.toHandle)
    || (record(input.query) && isAlias(input.query.ref))
    || [input.target, input.from, input.to].some((target) => record(target) && isAlias(target.handle));
  if (!goal && !batch && !tracked && !hasAlias) return invoke(call);
  if (Array.isArray(call.argsList) || "arg" in call) {
    if (goal) throw new Error("Goal requires object arguments.");
    if (batch) throw new Error("Batch requires object arguments.");
    return invoke(call);
  }
  const start = performance.now();
  const cache = caches.get(runtime) ?? new Map<string, Baseline>();
  caches.set(runtime, cache);
  // A default target and its explicit id share exactly one baseline.
  // Resolve it from the authorized read, never by guessing the active tab.
  const keyFor = (observation: Fields) => JSON.stringify([caller, domain, observation.laneId ?? observation.ownerLaneId ?? input.laneId,
    observation.tabId ?? input.tabId, domain === "app_control" ? observation.sessionId ?? input.sessionId : null,
    observation.deviceUdid ?? input.deviceUdid, input.windowId, input.device, input.here === true, call.callerRoot]);
  const remember = (observation: Fields, baseline: Baseline) => {
    const key = keyFor(observation);
    cache.delete(key);
    cache.set(key, baseline);
    if (cache.size > 64) cache.delete(cache.keys().next().value!);
  };
  const base: Fields = {};
  for (const field of ["laneId", "chatSessionId", "sessionId", "tabId", "deviceUdid", "device", "windowId", "here", "remoteWork", "noRecord"]) {
    if (field in input) base[field] = input[field];
  }
  const send = async (method: string, args: Fields) => {
    const result = await invoke({ ...call, action: method, args });
    // A successful foreground lookup may report the launcher or Home
    // Screen with no foreground app. Missing or failed replies still stop.
    if (method === "getForegroundApp" && record(result) && result.action === method && result.result === null) {
      return { noForegroundApp: true };
    }
    // Android's coordinate and keyboard methods return void on success.
    if (domain === "android_emulator" && ["tap", "sendText", "pressKey", "swipe"].includes(method)
        && record(result) && result.action === method && result.result == null) return { ok: true };
    if (!record(result) || !record(result.result)) throw new Error(`No result from ${domain}.${method}.`);
    return result.result;
  };
  const read = async (capture = false, fresh = true): Promise<Fields> => {
    const observation = await send(observe, { ...base, includeScreenshot: capture, includeDiagnostics: false,
      ...(web ? { batchGuard: true } : {}), ...(mobile && fresh ? { fresh: true } : {}) });
    if (mobile && (batch || goal)) {
      const app = await send("getForegroundApp", { ...base, ...targetScope(domain, observation) });
      return { ...observation, foreground: app.noForegroundApp ? null : [app.bundleId ?? app.packageName, app.activity, app.pid] };
    }
    return observation;
  };
  if (goal) {
    const { runCuaGoal } = await import("./cuaGoal");
    // iOS snapshots carry a device id but no lane. RPC pins the device
    // independently, and the fallback runner requires the bound chat's lane.
    const chatLane = domain === "ios_simulator" && !input.laneId && services?.chatId
      ? runtime.sessionService?.get(services.chatId)?.laneId : undefined;
    const result = await runCuaGoal({
      domain, input, services, web, mobile, signal,
      send: (method, args) => send(method, { ...base, ...args }),
      read: async (capture, fresh) => {
        const observation = await read(capture, fresh);
        Object.assign(base, targetScope(domain, observation));
        return chatLane && !observation.laneId ? { ...observation, laneId: chatLane } : observation;
      },
      canGuardPress: (observation, node) => domain === "mac_desktop" && !!guardedButtons(observation)?.includes(node),
      describe: (observation) => {
        // The desktop frame hash includes every pixel. Keep it for effect
        // detection, but bind coordinate dispatch to the tree and a local patch.
        const frameHash = domain === "mac_desktop" ? observation.frameHash : undefined;
        const tree = frameHash == null ? observation : { ...observation, frameHash: undefined };
        const dom = record(observation.dom) ? observation.dom : undefined;
        const treeRevision = hash([screen(tree).baseline.frameHash, observation.revision, observation.batchGuard,
          observation.foreground, observation.screen, observation.viewport, observation.display, dom?.text, dom?.textPreview,
          mobile && [observation.width, observation.height]]);
        const incompleteTree = Boolean(
          observation.truncated
          || (Array.isArray(observation.stalledApps) && observation.stalledApps.length > 0)
          || (Array.isArray(observation.providers) && observation.providers.some((p) => record(p) && p.truncated === true)),
        );
        return { treeRevision, revision: hash([treeRevision, frameHash]),
          elements: elements(observation), guard: guard(observation, web, true, true), incompleteTree };
      },
    });
    return { domain, action, result };
  }
  const resolve = (args: Fields, current: ReturnType<typeof screen>, prior?: Baseline) => {
    // Validate every endpoint against the same authorized snapshot before
    // dispatching anything. A stale drop target must also prevent drag start.
    const lookup = (alias: unknown, field: "ref" | "handle") => {
      if (typeof alias !== "string") return alias;
      if (isAlias(alias)) {
        const element = current.targets.get(alias);
        if (!element?.[field] || (field === "ref"
            && Array.from(current.targets.values()).filter((node) => node.ref === element.ref).length !== 1)) {
          throw new Error("Stale or ambiguous element ref. Observe again before acting.");
        }
        return element[field];
      }
      if (batch && field === "handle" && alias.startsWith("obs-")) {
        const direct = current.rawHandles.get(alias);
        if (direct && typeof direct.handle === "string") return direct.handle;
        if (direct === null) throw new Error("Stale or ambiguous element ref. Observe again before acting.");
        if (prior && prior.surface === current.baseline.surface
            && (prior.document == null || prior.document === current.baseline.document)) {
          let matchedKey: string | null = null;
          for (const [id, entry] of prior.entries) {
            if (entry.ref === alias) {
              if (matchedKey != null) throw new Error("Stale or ambiguous element ref. Observe again before acting.");
              matchedKey = id;
            }
          }
          if (matchedKey != null) {
            const oldEntry = prior.entries.get(matchedKey)!;
            const liveEntry = current.baseline.entries.get(matchedKey);
            const liveEl = liveEntry ? current.targets.get(liveEntry.ref) : undefined;
            if (!liveEntry || liveEntry.digest !== oldEntry.digest || typeof liveEl?.handle !== "string") {
              throw new Error("Stale or ambiguous element ref. Observe again before acting.");
            }
            return liveEl.handle;
          }
        }
        return alias;
      }
      return alias;
    };
    const resolved = { ...args };
    for (const key of ["handle", "toHandle"]) {
      if (key in args) resolved[key] = lookup(args[key], "handle");
    }
    for (const key of ["target", "from", "to", "query"]) {
      const target = args[key];
      const field = key === "query" ? "ref" : "handle";
      if (record(target) && field in target) resolved[key] = { ...target, [field]: lookup(target[field], field) };
    }
    return resolved;
  };
  if (!batch) {
    const compact = input.diff === true || (action !== observe && input.diff !== false && !mobile
      && input.includeScreenshot !== true && !input.map
      && (!web || input.includeScreenshot === false) && !input.includeElementMap && !input.includeDiagnostics);
    let args = web && compact ? { ...input, batchGuard: true } : input;
    if (hasAlias) {
      const fresh = await read();
      const previous = cache.get(keyFor(fresh));
      if (!previous) throw new Error("Expired element ref. Observe again before acting.");
      args = { ...resolve(input, screen(fresh, previous)), ...targetScope(domain, fresh),
        ...(web ? { batchGuard: fresh.batchGuard } : {}) };
    }
    const envelope = await invoke({ ...call, args });
    if (!tracked || !record(envelope) || !record(envelope.result)) return envelope;
    const result = envelope.result;
    const observation = action === observe ? result : result.observation;
    if (!record(observation) || (!record(observation.dom) && !Array.isArray(observation.elements))) return envelope;
    const current = screen(observation, cache.get(keyFor(observation)));
    if (!compact) {
      // Removed elements must name refs the caller actually received.
      for (const entry of current.baseline.entries.values()) {
        const element = current.targets.get(entry.ref);
        const emitted = element?.handle ?? element?.ref;
        if (typeof emitted === "string") entry.ref = emitted;
      }
    }
    remember(observation, current.baseline);
    if (!compact || (record(result.effect) && result.effect.status === "waiting_for_approval")) return envelope;
    const timing = { durationMs: Math.round(performance.now() - start), outcome: current.diff.unchanged ? "unchanged" : "changed" };
    const settleFields = action === "settle" ? {
      settled: result.settled,
      reason: result.reason,
      elapsedMs: result.elapsedMs,
      quietMs: result.quietMs,
      mutationCount: result.mutationCount,
      pendingNetworkCount: result.pendingNetworkCount,
      framesPainted: result.framesPainted,
    } : {};
    return { ...envelope, result: action === observe ? { ...targetScope(domain, observation), ...current.diff, timing }
      : { ok: result.ok, ...settleFields, effect: result.effect, resolved: result.resolved, observation: { ...targetScope(domain, observation), ...current.diff }, timing } };
  }

  const plan = parseSteps(domain, input.steps);
  const windowScoped = domain === "mac_desktop" && input.windowId != null;
  if (windowScoped && plan.some((step) => step.action === "press")) {
    throw new Error("A key press targets the active window. Use a separate press after verifying focus.");
  }
  let observation = await read();
  Object.assign(base, targetScope(domain, observation));
  const previous = cache.get(keyFor(observation));
  let current = screen(observation, previous);
  const expected = guard(observation, web);
  const newDialogs = (dialogs: unknown[]) => {
    // Keep repeated dialogs distinct, even if their labels are identical.
    const prior = (expected.dialogs as unknown[]).map((item) => JSON.stringify(item));
    return dialogs.filter((item) => {
      const index = prior.indexOf(JSON.stringify(item));
      if (index < 0) return true;
      prior.splice(index, 1);
      return false;
    });
  };
  let completed = 0;
  const timings: number[] = [];
  const finish = (outcome: string, detail: Fields = {}) => {
    remember(observation, current.baseline);
    const diff = screen(observation, previous, current.baseline).diff;
    return { domain, action, result: {
      ok: outcome === "completed", outcome, completed, completedCount: completed, ...detail,
      ...(presses ? { values: elements(observation).filter((el) => el.role === "AXStaticText" && el.value)
        .map((el) => el.value).slice(-3) } : {}),
      observation: { ...targetScope(domain, observation), ...diff },
      timing: { durationMs: Math.round(performance.now() - start), stepsMs: timings },
    } };
  };
  const presses = domain === "mac_desktop" && !expected.dialogs.length ? pressTargets(plan, observation, current) : null;
  for (const step of plan) {
    const started = performance.now();
    const stepNumber = completed + 1;
    try {
      if (signal?.aborted) return finish("disconnected", { stoppedAt: completed + 1 });
      const args: Fields = presses ? { handle: presses[completed], guardedPress: true } : resolve(step.args, current, previous);
      if (windowScoped && step.action === "type") {
        const focused = elements(observation).find((node) => node.focused && node.windowId === input.windowId);
        if (!focused?.handle) throw new Error("No focused field in the requested window.");
        args.target = { handle: focused.handle, windowId: input.windowId };
      }
      if (domain === "mac_desktop") {
        const endpoints: unknown[] = [args];
        if (record(args.from)) endpoints.push(args.from);
        if (record(args.to)) endpoints.push(args.to);
        if (Array.isArray(args.path)) endpoints.push(...args.path);
        for (const endpoint of endpoints) {
          if (!record(endpoint)) continue;
          if (windowScoped && Array.isArray(args.path)) endpoint.windowId = input.windowId;
          if (input.local === true && endpoint.x != null && endpoint.y != null) endpoint.local = true;
        }
        if (input.local === true && Array.isArray(args.path)) args.local = true;
      }
      const result = await send(step.action, { ...base, ...args,
        ...(web ? { batchGuard: observation.batchGuard, includeScreenshot: false, includeDiagnostics: false,
          ...(args.dragPath ? { waitAfterMs: 0 } : {}) } : {}) });
      if (record(result.effect) && result.effect.status === "waiting_for_approval") {
        return finish("waiting_for_approval", { stoppedAt: completed + 1, doNotReplay: true, effect: result.effect,
          approval: result.approval ?? result.navigationApproval, status: result.status });
      }
      if (result.ok === false || result.success === false || result.focus === "none") {
        return finish("refused", { stoppedAt: completed + 1, effect: result.effect, reason: result.reason ?? result.message });
      }
      completed++;
      if (signal?.aborted) return finish("disconnected", { stoppedAt: completed, doNotReplay: true });
      if (presses && result.silent !== true) throw new Error("Driver did not confirm guarded press.");
      if (presses && completed < plan.length) {
        timings.push(Math.round(performance.now() - started));
        continue;
      }
      const after = !mobile && record(result.observation) ? result.observation : await read();
      current = screen(after, current.baseline);
      observation = after;
      timings.push(Math.round(performance.now() - started));
      const check = performance.now();
      const actual = guard(observation, web);
      const nativeDialogs = web && Array.isArray(result.batchDialogs) ? result.batchDialogs : [];
      const changed = nativeDialogs.length > 0 || JSON.stringify(actual) !== JSON.stringify(expected);
      const guardMs = performance.now() - check;
      if (changed && completed < plan.length) {
        return finish("guard", { stoppedAt: completed + 1, doNotReplay: true, dialogs: [...newDialogs(actual.dialogs), ...nativeDialogs], guardMs });
      }
    } catch (error) {
      if (presses && !signal?.aborted) {
        try {
          observation = await read();
          current = screen(observation, current.baseline);
        } catch {
          cache.delete(keyFor(observation));
          return { domain, action, result: { ok: false, outcome: "stopped", completed, completedCount: completed, stoppedAt: stepNumber, doNotReplay: true,
            reason: "Could not confirm the screen after dispatch." } };
        }
        return finish("guard", { stoppedAt: completed + 1, reason: String(error), doNotReplay: true });
      }
      if (web && String(error).includes("Batch page changed before dispatch.") && !signal?.aborted) {
        try {
          const fresh = await read();
          const actual = guard(fresh, true);
          current = screen(fresh, current.baseline);
          observation = fresh;
          return finish("guard", { stoppedAt: completed + 1, doNotReplay: true, dialogs: newDialogs(actual.dialogs) });
        } catch (readError) {
          return finish("stopped", { stoppedAt: completed + 1, reason: String(readError), doNotReplay: true });
        }
      }
      // Even a broken observation can follow a successful submit. Never
      // escape to a transport/approval retry after dispatching a step.
      return finish("stopped", { stoppedAt: stepNumber, reason: String(error), doNotReplay: true });
    }
  }
  return finish("completed");
}
