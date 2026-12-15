import { createHash, randomBytes } from "node:crypto";

type Fields = Record<string, unknown>;
type Invoke = (args: Fields) => Promise<unknown>;
const record = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 16);

const methods: Record<string, Record<string, string>> = {
  built_in_browser: { click: "click", fill: "fill", type: "typeText", key: "dispatchKey", clear: "clear" },
  app_control: { click: "agentClick", fill: "agentFill", type: "agentType", key: "agentPress", clear: "agentClear" },
  mac_desktop: { click: "click", type: "type", key: "press", press: "press" },
  ios_simulator: { tap: "tap", "tap-element": "tapElement", type: "typeText", key: "pressKey" },
  android_emulator: { tap: "tap", "tap-element": "tapElement", type: "sendText", key: "pressKey" },
};

type Step = { action: string; args: Fields };

// Validate the entire plan before input. Only the outer call chooses a
// surface, device and caller. Steps cannot carry routing or policy options.
function parseSteps(domain: string, steps: unknown): Step[] {
  if (!Array.isArray(steps) || !steps.length || steps.length > 32) throw new Error("Batch needs 1–32 steps.");
  return steps.map((step, index) => {
    const invalid = () => new Error(`Invalid ${domain} batch step ${index + 1}.`);
    if (!record(step) || typeof step.action !== "string" || !Object.hasOwn(methods[domain]!, step.action)) throw invalid();
    const { action, ...args } = step;
    const fields = Object.keys(args);
    const only = (...keys: string[]) => fields.every((key) => keys.includes(key));
    const string = (key: string) => typeof args[key] === "string" && args[key].length > 0;
    const point = () => Number.isFinite(args.x) && Number.isFinite(args.y);
    const make = (payload: Fields) => ({ action: methods[domain]![action]!, args: payload });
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
type Baseline = { generation: number; frameHash: string; entries: Map<string, Entry> };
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
  const added: Fields[] = [], changed: Fields[] = [];
  const seen = new Map<string, number>();
  const next = ++generation;
  for (const element of elements(observation)) {
    const { index, handle, ref, ...data } = element;
    const identity = hash([data.framePath, data.windowId, data.role, data.testId ?? data.selector ?? data.identifier ?? ref ?? data.id ?? index]);
    const occurrence = seen.get(identity) ?? 0;
    seen.set(identity, occurrence + 1);
    const id = identity + ":" + occurrence;
    const old = previous?.entries.get(id);
    const digest = hash(data);
    const live = known?.entries.get(id);
    const alias = live?.digest === digest ? live.ref : `cua-${epoch}-${next}-${entries.size}`;
    entries.set(id, { digest, ref: alias });
    targets.set(alias, element);
    if (old?.digest !== digest) {
      (old ? changed : added).push({ ...data, ...(handle ? { handle: alias } : { ref: alias }) });
    }
  }
  const removed: string[] = [];
  for (const [key, entry] of previous?.entries ?? []) if (!entries.has(key)) removed.push(entry.ref);
  const dom = record(observation.dom) ? observation.dom : {};
  const frameHash = hash([observation.frameHash, observation.windows, observation.url, observation.title, observation.foregroundPackage,
    dom.textKey, dom.scroll, dom.focusKey, dom.viewport, Array.from(entries, ([id, entry]) => [id, entry.digest])]);
  const unchanged = previous?.frameHash === frameHash;
  const baseline = { entries, frameHash, generation: known?.frameHash === frameHash ? known.generation : next };
  const diff = { generation: baseline.generation, frameHash, unchanged, added, changed, removed };
  return { baseline, diff, targets };
}

function guard(observation: Fields, web: boolean) {
  if (web) {
    if (typeof observation.batchGuard !== "string") throw new Error("This target does not support guarded batches.");
    const [document, url, dialogs] = JSON.parse(observation.batchGuard);
    return { document, url, dialogs, target: observation.tabId ?? observation.cdpTargetId };
  }
  if (observation.truncated || (Array.isArray(observation.providers) && observation.providers.some((p) => record(p) && p.truncated))) {
    throw new Error("Incomplete accessibility tree. Observe and continue one step at a time.");
  }
  const nodes = elements(observation);
  if (!nodes.length) throw new Error("Empty accessibility tree. Batch stopped.");
  const dialogs = nodes.filter((node) => /dialog|alert|sheet|popover|modal/i.test(
    [node.role, node.subrole, node.elementType, node.className, node.identifier].join(" "),
  )).map((node) => [node.role, node.title ?? node.label ?? node.text, node.identifier]);
  const windows = Array.isArray(observation.windows)
    ? observation.windows.filter(record).map((win) => [win.id, win.title, win.minimized]) : undefined;
  const navigation = nodes.filter((node) => /navigationbar|toolbar|heading/i.test(String(node.role ?? node.elementType)))
    .map((node) => [node.title ?? node.label ?? node.text, node.identifier]);
  return { dialogs, windows, navigation, target: observation.deviceUdid ?? observation.foregroundPackage, app: observation.foreground };
}

function targetScope(domain: string, observation: Fields): Fields {
  if (domain === "built_in_browser") return { tabId: observation.tabId };
  if (domain === "app_control") return { sessionId: observation.sessionId };
  if (domain === "ios_simulator") return { deviceUdid: observation.deviceUdid };
  return {};
}

/** The callback is the normal RPC path, including per-step authorization,
 * session holds, trace, proof ownership and usage. Never retry a write. */
export async function runCuaAction(runtime: object, caller: string, call: Fields, invoke: Invoke, signal?: AbortSignal): Promise<unknown> {
  const { domain, action } = call;
  if (typeof domain !== "string" || !Object.hasOwn(methods, domain) || typeof action !== "string") return invoke(call);
  const input = record(call.args) ? call.args : {};
  const batch = action === "batch";
  const web = domain === "app_control" || domain === "built_in_browser";
  const mobile = domain === "ios_simulator" || domain === "android_emulator";
  const observe = mobile ? "getScreenSnapshot" : "observe";
  if (!batch && action !== observe && !Object.values(methods[domain]!).includes(action)) return invoke(call);
  if (Array.isArray(call.argsList) || "arg" in call) {
    if (batch) throw new Error("Batch requires object arguments.");
    return invoke(call);
  }
  const start = performance.now();
  const cache = caches.get(runtime) ?? new Map<string, Baseline>();
  caches.set(runtime, cache);
  const key = JSON.stringify([caller, domain, input.laneId, input.tabId, input.sessionId, input.deviceUdid, input.windowId, input.device]);
  const previous = cache.get(key);
  const remember = (baseline: Baseline) => {
    cache.delete(key);
    cache.set(key, baseline);
    if (cache.size > 64) cache.delete(cache.keys().next().value!);
  };
  const base: Fields = {};
  for (const field of ["laneId", "chatSessionId", "sessionId", "tabId", "deviceUdid", "device", "remoteWork", "noRecord"]) {
    if (field in input) base[field] = input[field];
  }
  const send = async (method: string, args: Fields) => {
    const result = await invoke({ ...call, action: method, args });
    // Android's coordinate and keyboard methods return void on success.
    if (domain === "android_emulator" && ["tap", "sendText", "pressKey"].includes(method)
        && record(result) && result.action === method && result.result == null) return { ok: true };
    if (!record(result) || !record(result.result)) throw new Error(`No result from ${domain}.${method}.`);
    return result.result;
  };
  const read = async () => {
    const observation = await send(observe, { ...base, includeScreenshot: false, includeDiagnostics: false,
      ...(web ? { batchGuard: true } : {}), ...(mobile ? { fresh: true } : {}) });
    if (mobile && batch) {
      const app = await send("getForegroundApp", base);
      observation.foreground = [app.bundleId ?? app.packageName, app.activity, app.pid];
    }
    return observation;
  };
  const resolve = (args: Fields, current: ReturnType<typeof screen>) => {
    const query = record(args.query) ? args.query : null;
    const alias = query ? query.ref : args.handle;
    if (typeof alias !== "string" || !alias.startsWith("cua-")) return args;
    const element = current.targets.get(alias);
    if (!element || !(query ? element.ref : element.handle)) throw new Error("Stale element ref. Observe again before acting.");
    return query ? { ...args, query: { ...query, ref: element.ref } } : { ...args, handle: element.handle };
  };
  if (!batch) {
    const ref = record(input.query) ? input.query.ref : input.handle;
    let args = input;
    if (typeof ref === "string" && ref.startsWith("cua-")) {
      if (!previous) throw new Error("Expired element ref. Observe again before acting.");
      const fresh = await read();
      args = { ...resolve(input, screen(fresh, previous)), ...targetScope(domain, fresh) };
    }
    const envelope = await invoke({ ...call, args });
    if (!record(envelope) || !record(envelope.result)) return envelope;
    const result = envelope.result;
    const observation = action === observe ? result : result.observation;
    if (!record(observation) || (!record(observation.dom) && !Array.isArray(observation.elements))) return envelope;
    const current = screen(observation, previous);
    if (input.diff !== true) {
      // Removed elements must name refs the caller actually received.
      for (const entry of current.baseline.entries.values()) {
        const element = current.targets.get(entry.ref);
        const emitted = element?.handle ?? element?.ref;
        if (typeof emitted === "string") entry.ref = emitted;
      }
    }
    remember(current.baseline);
    if (input.diff !== true) return envelope;
    const timing = { durationMs: Math.round(performance.now() - start), outcome: current.diff.unchanged ? "unchanged" : "changed" };
    return { ...envelope, result: action === observe ? { ...current.diff, timing }
      : { ok: result.ok, effect: result.effect, observation: current.diff, timing } };
  }

  const plan = parseSteps(domain, input.steps);
  let observation = await read();
  Object.assign(base, targetScope(domain, observation));
  let current = screen(observation, previous);
  const initial = current.baseline;
  const expected = guard(observation, web);
  let completed = 0;
  const timings: number[] = [];
  const finish = (outcome: string, detail: Fields = {}) => {
    remember(current.baseline);
    const diff = screen(observation, initial, current.baseline).diff;
    return { domain, action, result: {
      ok: outcome === "completed", outcome, completed, ...detail,
      observation: diff,
      timing: { durationMs: Math.round(performance.now() - start), stepsMs: timings },
    } };
  };
  for (const step of plan) {
    const started = performance.now();
    try {
      if (signal?.aborted) return finish("disconnected", { stoppedAt: completed + 1 });
      const args = resolve(step.args, current);
      const result = await send(step.action, { ...base, ...args,
        ...(web ? { batchGuard: observation.batchGuard, includeScreenshot: false, includeDiagnostics: false } : {}) });
      if (result.ok === false || result.success === false || (record(result.effect) && result.effect.status === "waiting_for_approval")) {
        return finish("refused", { stoppedAt: completed + 1 });
      }
      completed++;
      const after = record(result.observation) ? result.observation : await read();
      current = screen(after, current.baseline);
      observation = after;
      timings.push(Math.round(performance.now() - started));
      const check = performance.now();
      const actual = guard(observation, web);
      const changed = JSON.stringify(actual) !== JSON.stringify(expected);
      const guardMs = performance.now() - check;
      if (changed && completed < plan.length) {
        return finish("guard", { stoppedAt: completed + 1, dialogs: actual.dialogs, guardMs });
      }
    } catch (error) {
      // Even a broken observation can follow a successful submit. Never
      // escape to a transport/approval retry after dispatching a step.
      return finish("stopped", { stoppedAt: timings.length + 1, reason: String(error), doNotReplay: true });
    }
  }
  return finish("completed");
}
