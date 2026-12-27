import type { ReflexServices } from "./cuaGoal";
import { createHash, randomBytes } from "node:crypto";
import { normalizeDragPoints } from "../lib/cliDragPath";
import { APP_CONTROL_SCROLL_MAX_PX } from "../../../desktop/src/shared/types/appControl";

type Fields = Record<string, unknown>;
type Invoke = (args: Fields) => Promise<unknown>;
type CuaRuntime = { sessionService?: { get(id: string): { laneId?: string | null } | null | undefined } };
const record = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
// Native JSON encoders need not preserve dictionary order between walks.
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value, (_, item: unknown) =>
  record(item) ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item)).digest("base64url").slice(0, 16);

const methods: Record<string, Record<string, string>> = {
  built_in_browser: {
    drag: "drag", click: "click", fill: "fill", type: "typeText", key: "dispatchKey",
    clear: "clear", scroll: "scroll", wait: "wait", settle: "settle",
  },
  app_control: {
    drag: "agentClick", click: "agentClick", fill: "agentFill", type: "agentType",
    key: "agentPress", clear: "agentClear", scroll: "agentScroll", wait: "agentWait", settle: "settle",
  },
  mac_desktop: {
    drag: "drag", click: "click", type: "type", key: "press", press: "press",
    scroll: "scroll", wait: "wait", settle: "settle",
  },
  ios_simulator: {
    drag: "drag", tap: "tap", "tap-element": "tapElement", fill: "fillElement",
    type: "typeText", key: "pressKey", scroll: "scroll", wait: "waitForElement", touchPath: "touchPath",
  },
  android_emulator: {
    drag: "swipe", tap: "tap", "tap-element": "tapElement", fill: "fillElement",
    type: "sendText", key: "pressKey", scroll: "scroll", wait: "waitForElement", touchPath: "touchPath", settle: "settle",
  },
};

const DRAG_STEP_ACTIONS = new Set(["drag", "touchPath", "swipe"]);
const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);
const SUPPORTED_BATCH_ACTIONS = [
  "click", "tap", "tap-element", "fill", "type", "press", "key",
  "drag", "touchPath", "swipe", "scroll", "wait", "settle", "clear",
] as const;

type Step =
  | { kind: "action"; rawAction: string; action: string; args: Fields }
  | { kind: "sleep"; rawAction: string; ms: number }
  | { kind: "settle"; rawAction: string; quietMs: number; timeoutMs: number; ignoreOscillating?: boolean };

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// Validate the entire plan before input. Only the outer call chooses a
// surface, device and caller. Steps cannot carry routing or policy options.
function parseSteps(domain: string, steps: unknown): Step[] {
  if (!Array.isArray(steps) || !steps.length || steps.length > 64 ||
      (steps.length > 32 && !steps.every((step) => record(step) && typeof step.action === "string" && DRAG_STEP_ACTIONS.has(step.action)))) {
    throw new Error("Batch needs 1–32 steps or up to 64 drag/touchPath/swipe steps.");
  }
  const web = domain === "built_in_browser" || domain === "app_control";
  const mobile = domain === "ios_simulator" || domain === "android_emulator";
  let segmentCount = 0;
  return steps.map((step, index): Step => {
    const label = `Invalid ${domain} batch step ${index + 1}`;
    const err = (detail: string) => new Error(`${label}${detail ? ` ${detail}` : "."}`);
    if (!record(step) || typeof step.action !== "string" || !step.action.trim()) {
      throw err(`: expected an object with a string "action" (${SUPPORTED_BATCH_ACTIONS.join(", ")}).`);
    }
    const { action: rawAction, ...args } = step as { action: string } & Fields;
    const fields = Object.keys(args);
    const checkAllowed = (...allowed: string[]) => {
      const unexpected = fields.filter((key) => !allowed.includes(key));
      if (unexpected.length) {
        throw err(`(${rawAction}): unexpected field${unexpected.length > 1 ? "s" : ""} ${unexpected.map((k) => `"${k}"`).join(", ")} (only outer batch call sets routing/policy).`);
      }
    };
    const nonEmptyStr = (key: string) => typeof args[key] === "string" && (args[key] as string).length > 0;
    const finiteNum = (key: string) => typeof args[key] === "number" && Number.isFinite(args[key]);
    const readBoundedNum = (key: string, min: number, max: number, integer = false): number | undefined => {
      if (args[key] === undefined) return undefined;
      if (!finiteNum(key) || (integer && !Number.isInteger(args[key])) || (args[key] as number) < min || (args[key] as number) > max) {
        throw err(`(${rawAction}): "${key}" must be ${integer ? "an integer " : ""}between ${min} and ${max}.`);
      }
      return Number(args[key]);
    };
    const readClickExtras = (allowMiddle: boolean, countField: "count" | "clickCount"): Fields => {
      const extra: Fields = {};
      if (args.button !== undefined) {
        if (args.button !== "left" && args.button !== "right" && (!allowMiddle || args.button !== "middle")) {
          throw err(`(${rawAction}): "button" must be ${allowMiddle ? '"left", "right", or "middle"' : '"left" or "right"'}.`);
        }
        extra.button = args.button;
      }
      const countRaw = args.clickCount ?? args.count;
      if (countRaw !== undefined) {
        if (typeof countRaw !== "number" || !Number.isInteger(countRaw) || countRaw < 1 || countRaw > 3) {
          throw err(`(${rawAction}): "count"/"clickCount" must be 1, 2, or 3.`);
        }
        extra[countField] = countRaw;
      }
      return extra;
    };
    const requireNonEmptyIfPresent = (...keys: string[]) => {
      for (const key of keys) {
        if (args[key] !== undefined && !nonEmptyStr(key)) {
          throw err(`(${rawAction}): "${key}" must be a non-empty string.`);
        }
      }
    };
    const makeAction = (method: string, payload: Fields): Step => ({
      kind: "action", rawAction, action: method, args: payload,
    });

    const extractWebTarget = (): Fields => {
      requireNonEmptyIfPresent("handle", "ref", "selector", "testId", "text", "label");
      if (args.handle !== undefined && args.ref !== undefined) throw err(`(${rawAction}): pass either "handle" or "ref", not both.`);
      if (args.text !== undefined && args.label !== undefined) throw err(`(${rawAction}): pass either "text" or "label", not both.`);
      const target: Fields = {};
      if (nonEmptyStr("handle")) target.handle = args.handle;
      else if (nonEmptyStr("ref")) target.handle = args.ref;
      if (nonEmptyStr("selector")) target.selector = args.selector;
      if (nonEmptyStr("testId")) target.testId = args.testId;
      if (nonEmptyStr("text")) target.text = args.text;
      else if (nonEmptyStr("label")) target.text = args.label;
      return target;
    };

    const extractDesktopTarget = (): Fields => {
      requireNonEmptyIfPresent("handle", "ref", "text", "label");
      if (args.handle !== undefined && args.ref !== undefined) throw err(`(${rawAction}): pass either "handle" or "ref", not both.`);
      if (args.text !== undefined && args.label !== undefined) throw err(`(${rawAction}): pass either "text" or "label", not both.`);
      const target: Fields = {};
      if (nonEmptyStr("handle")) target.handle = args.handle;
      else if (nonEmptyStr("ref")) target.handle = args.ref;
      if (nonEmptyStr("text")) target.text = args.text;
      else if (nonEmptyStr("label")) target.text = args.label;
      return target;
    };

    const extractMobileQuery = (): Fields => {
      requireNonEmptyIfPresent("ref", "handle", "label", "identifier", "text", "role");
      if (args.handle !== undefined && args.ref !== undefined) throw err(`(${rawAction}): pass either "handle" or "ref", not both.`);
      const query: Fields = {};
      if (nonEmptyStr("ref")) query.ref = args.ref;
      else if (nonEmptyStr("handle")) query.ref = args.handle;
      if (nonEmptyStr("label")) query.label = args.label;
      if (nonEmptyStr("identifier")) query.identifier = args.identifier;
      if (nonEmptyStr("text")) query.text = args.text;
      if (nonEmptyStr("role")) query.role = args.role;
      const idx = readBoundedNum("index", 0, 10_000, true);
      if (idx != null) query.index = idx;
      return query;
    };

    // 1. drag / touchPath / swipe
    if (DRAG_STEP_ACTIONS.has(rawAction)) {
      const baseDragKeys = ["path", "points", "fromX", "fromY", "toX", "toY", "startX", "startY", "endX", "endY", "from", "to"];
      if (domain === "built_in_browser") checkAllowed(...baseDragKeys, "steps");
      else if (domain === "app_control") checkAllowed(...baseDragKeys);
      else checkAllowed(...baseDragKeys, "durationMs");
      let path: Array<{ x: number; y: number }>;
      if (args.path !== undefined || args.points !== undefined) {
        if (args.path !== undefined && args.points !== undefined) {
          throw err(`(${rawAction}): pass either "path" or "points", not both.`);
        }
        const geomKeys = ["fromX", "fromY", "toX", "toY", "startX", "startY", "endX", "endY", "from", "to"];
        if (geomKeys.some((k) => args[k] !== undefined)) {
          throw err(`(${rawAction}): do not mix "path"/"points" with from/to coordinates.`);
        }
        path = normalizeDragPoints(args.path ?? args.points, `${label} (${rawAction})`, (msg) => new Error(msg))
          .map(({ x, y }) => ({ x, y }));
      } else if (args.from !== undefined || args.to !== undefined) {
        const fromObj = args.from;
        const toObj = args.to;
        if (!record(fromObj) || !record(toObj)
            || typeof fromObj.x !== "number" || !Number.isFinite(fromObj.x)
            || typeof fromObj.y !== "number" || !Number.isFinite(fromObj.y)
            || typeof toObj.x !== "number" || !Number.isFinite(toObj.x)
            || typeof toObj.y !== "number" || !Number.isFinite(toObj.y)) {
          throw err(`(${rawAction}): "from" and "to" must be { x, y } objects with finite coordinates.`);
        }
        path = [{ x: fromObj.x, y: fromObj.y }, { x: toObj.x, y: toObj.y }];
      } else if (args.startX !== undefined || args.startY !== undefined || args.endX !== undefined || args.endY !== undefined) {
        if (!finiteNum("startX") || !finiteNum("startY") || !finiteNum("endX") || !finiteNum("endY")) {
          throw err(`(${rawAction}): requires finite startX, startY, endX, endY.`);
        }
        path = [{ x: Number(args.startX), y: Number(args.startY) }, { x: Number(args.endX), y: Number(args.endY) }];
      } else if (finiteNum("fromX") && finiteNum("fromY") && finiteNum("toX") && finiteNum("toY")) {
        path = [{ x: Number(args.fromX), y: Number(args.fromY) }, { x: Number(args.toX), y: Number(args.toY) }];
      } else {
        throw err(`(${rawAction}): requires "path"/"points" (2–128 pairs), "from"/"to", or fromX/fromY/toX/toY.`);
      }
      segmentCount += path.length - 1;
      if (segmentCount > 256) throw new Error("A batch can draw at most 256 segments.");
      const from = path[0]!;
      const to = path.at(-1)!;
      if (web) {
        const dragSteps = domain === "built_in_browser" ? readBoundedNum("steps", 1, 100, true) : undefined;
        return makeAction(methods[domain]!.drag!, {
          ...from, toX: to.x, toY: to.y, dragPath: path, coordinateSpace: "viewport",
          ...(dragSteps != null ? { steps: dragSteps } : {}),
        });
      }
      const durationMs = readBoundedNum("durationMs", 1, 10_000);
      if (domain === "mac_desktop") {
        const resolvedDuration = durationMs ?? Math.max(80, Math.min(2_000, (path.length - 1) * 40));
        return makeAction("drag", path.length > 2
          ? { from, to, path, durationMs: resolvedDuration }
          : { from, to, durationMs: durationMs ?? 80 });
      }
      if (mobile) {
        if (path.length > 2 || rawAction === "touchPath") {
          return makeAction("touchPath", {
            points: path,
            durationMs: durationMs ?? Math.max(120, Math.min(2_500, (path.length - 1) * 40)),
          });
        }
        return domain === "ios_simulator"
          ? makeAction("drag", { startX: from.x, startY: from.y, endX: to.x, endY: to.y, durationMs: durationMs ?? 120 })
          : makeAction("swipe", { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y, durationMs: durationMs ?? 120 });
      }
    }
    // 2. click / tap / tap-element
    if (rawAction === "click" || rawAction === "tap" || rawAction === "tap-element") {
      if (rawAction === "tap-element" || mobile) {
        if (mobile && args.x !== undefined && args.y !== undefined && rawAction !== "tap-element") {
          checkAllowed("x", "y", "count");
          if (!finiteNum("x") || !finiteNum("y")) throw err(`(${rawAction}): "x" and "y" must be finite numbers.`);
          const count = readBoundedNum("count", 1, 3);
          return makeAction("tap", { x: Number(args.x), y: Number(args.y), ...(count != null ? { count } : {}) });
        }
        if (mobile) {
          checkAllowed("ref", "handle", "label", "identifier", "text", "role", "index", "holdMs", "count");
          const query = extractMobileQuery();
          if (Object.keys(query).filter((k) => k !== "index").length === 0) {
            throw err(`(${rawAction}): requires x/y or a target (ref, handle, label, identifier, text, or role).`);
          }
          const holdMs = readBoundedNum("holdMs", 1, 10_000);
          const count = readBoundedNum("count", 1, 3);
          return makeAction("tapElement", { query, ...(holdMs != null ? { holdMs } : {}), ...(count != null ? { count } : {}) });
        }
      }
      if (args.x !== undefined || args.y !== undefined) {
        checkAllowed("x", "y", "button", "count", "clickCount");
        if (!finiteNum("x") || !finiteNum("y")) throw err(`(${rawAction}): requires both finite "x" and "y".`);
        const extra = readClickExtras(web, web ? "clickCount" : "count");
        return makeAction(methods[domain]!.click!, { x: Number(args.x), y: Number(args.y), ...extra });
      }
      if (web) {
        checkAllowed("handle", "ref", "selector", "testId", "text", "label", "button", "count", "clickCount");
        const target = extractWebTarget();
        if (Object.keys(target).length !== 1) {
          throw err(`(${rawAction}): requires x/y or exactly one target (handle, ref, selector, testId, text, or label).`);
        }
        return makeAction(methods[domain]!.click!, { ...target, ...readClickExtras(true, "clickCount") });
      }
      if (domain === "mac_desktop") {
        checkAllowed("handle", "ref", "text", "label", "button", "count");
        const target = extractDesktopTarget();
        if (Object.keys(target).length !== 1) {
          throw err(`(${rawAction}): requires x/y or exactly one target (handle, ref, text, or label).`);
        }
        return makeAction("click", { ...target, ...readClickExtras(false, "count") });
      }
    }

    // 3. fill
    if (rawAction === "fill") {
      if (typeof args.value !== "string") {
        throw err(`(fill): requires a string "value".`);
      }
      if (web) {
        checkAllowed("handle", "ref", "selector", "testId", "text", "label", "value");
        const target = extractWebTarget();
        if (Object.keys(target).length !== 1) {
          throw err(`(fill): requires exactly one target (handle, ref, selector, testId, text, or label) and string "value".`);
        }
        return makeAction(methods[domain]!.fill!, { ...target, value: args.value });
      }
      if (domain === "mac_desktop") {
        checkAllowed("handle", "ref", "text", "label", "value", "clear", "submit");
        const target = extractDesktopTarget();
        if (Object.keys(target).length !== 1) {
          throw err(`(fill): requires exactly one target (handle, ref, text, or label) and string "value".`);
        }
        if (args.clear !== undefined && typeof args.clear !== "boolean") throw err(`(fill): "clear" must be a boolean.`);
        if (args.submit !== undefined && typeof args.submit !== "boolean") throw err(`(fill): "submit" must be a boolean.`);
        return makeAction("type", {
          target,
          text: args.value,
          clear: args.clear !== false,
          ...(args.submit === true ? { submit: true } : {}),
        });
      }
      if (mobile) {
        checkAllowed("ref", "handle", "label", "identifier", "text", "role", "index", "value", "focusFirst");
        const query = extractMobileQuery();
        if (Object.keys(query).filter((k) => k !== "index").length === 0) {
          throw err(`(fill): requires a target (ref, handle, label, identifier, text, or role) and string "value".`);
        }
        if (args.focusFirst !== undefined && typeof args.focusFirst !== "boolean") {
          throw err(`(fill): "focusFirst" must be a boolean.`);
        }
        return makeAction("fillElement", {
          query,
          text: args.value,
          ...(args.focusFirst === false ? { focusFirst: false } : {}),
        });
      }
    }

    // 4. type
    if (rawAction === "type") {
      checkAllowed("text", "value", ...(domain === "mac_desktop" ? ["clear", "submit"] : mobile ? ["submit"] : []));
      const rawText = args.text !== undefined ? args.text : args.value;
      if (typeof rawText !== "string" || !rawText.length) {
        throw err(`(type): requires a non-empty string "text" (or "value").`);
      }
      if (args.text !== undefined && args.value !== undefined && args.text !== args.value) {
        throw err(`(type): pass either "text" or "value", not conflicting values.`);
      }
      if (args.submit !== undefined && typeof args.submit !== "boolean") throw err(`(type): "submit" must be a boolean.`);
      if (args.clear !== undefined && typeof args.clear !== "boolean") throw err(`(type): "clear" must be a boolean.`);
      if (domain === "ios_simulator") {
        return makeAction("typeText", { text: args.submit === true ? `${rawText}\n` : rawText });
      }
      if (domain === "android_emulator") {
        return makeAction("sendText", { text: rawText, ...(args.submit === true ? { submit: true } : {}) });
      }
      if (domain === "mac_desktop") {
        return makeAction("type", {
          text: rawText,
          ...(args.clear === true ? { clear: true } : {}),
          ...(args.submit === true ? { submit: true } : {}),
        });
      }
      return makeAction(methods[domain]!.type!, { text: rawText });
    }

    // 5. press / key
    if (rawAction === "press" || rawAction === "key") {
      if (web) {
        checkAllowed("key", "handle", "ref", "selector", "testId", "text", "label");
        if (!nonEmptyStr("key")) throw err(`(${rawAction}): requires a non-empty string "key".`);
        const target = extractWebTarget();
        if (Object.keys(target).length > 1) throw err(`(${rawAction}): pass at most one target field.`);
        return makeAction(methods[domain]!.key!, { key: args.key, ...target });
      }
      checkAllowed("key", "modifiers");
      if (!nonEmptyStr("key")) throw err(`(${rawAction}): requires a non-empty string "key".`);
      let modifiers: string[] | undefined;
      if (args.modifiers !== undefined) {
        if (!Array.isArray(args.modifiers) || !args.modifiers.every((m) => typeof m === "string" && m.length > 0)) {
          throw err(`(${rawAction}): "modifiers" must be an array of non-empty strings.`);
        }
        modifiers = args.modifiers as string[];
      }
      return makeAction(methods[domain]!.key!, { key: args.key, ...(modifiers?.length ? { modifiers } : {}) });
    }

    // 6. clear (web/app-control backwards compat)
    if (rawAction === "clear") {
      if (!web) throw err(`(clear): only supported on built_in_browser and app_control.`);
      checkAllowed("handle", "ref", "selector", "testId", "text", "label");
      const target = extractWebTarget();
      if (Object.keys(target).length !== 1) {
        throw err(`(clear): requires exactly one target (handle, ref, selector, testId, text, or label).`);
      }
      return makeAction(methods[domain]!.clear!, target);
    }

    // 7. scroll
    if (rawAction === "scroll") {
      checkAllowed(
        "direction", "amount", "deltaX", "deltaY", "dx", "dy", "x", "y",
        ...(mobile ? ["anchorX", "anchorY"] : []),
        ...(web ? ["handle", "ref", "selector", "testId", "text", "label"] : []),
        ...(domain === "mac_desktop" ? ["handle", "ref", "text", "label"] : []),
      );
      const dir = typeof args.direction === "string" ? args.direction.toLowerCase() : null;
      if (args.direction !== undefined && (!dir || !SCROLL_DIRECTIONS.has(dir))) {
        throw err(`(scroll): "direction" must be up, down, left, or right.`);
      }
      let amount: number | undefined;
      if (args.amount !== undefined) {
        if (!finiteNum("amount") || (args.amount as number) <= 0) throw err(`(scroll): "amount" must be a positive number.`);
        amount = Number(args.amount);
      }
      const rawDx = args.deltaX ?? args.dx;
      const rawDy = args.deltaY ?? args.dy;
      if (rawDx !== undefined && (typeof rawDx !== "number" || !Number.isFinite(rawDx))) throw err(`(scroll): "deltaX"/"dx" must be finite.`);
      if (rawDy !== undefined && (typeof rawDy !== "number" || !Number.isFinite(rawDy))) throw err(`(scroll): "deltaY"/"dy" must be finite.`);
      if ((args.x !== undefined) !== (args.y !== undefined)) throw err(`(scroll): pass both "x" and "y".`);
      if (args.x !== undefined && (!finiteNum("x") || !finiteNum("y"))) throw err(`(scroll): "x" and "y" must be finite.`);
      if (web) {
        let deltaX = typeof rawDx === "number" ? rawDx : 0;
        let deltaY = typeof rawDy === "number" ? rawDy : 0;
        if (dir) {
          const dist = amount ?? 400;
          if (dir === "down") deltaY = Math.abs(dist);
          else if (dir === "up") deltaY = -Math.abs(dist);
          else if (dir === "right") deltaX = Math.abs(dist);
          else if (dir === "left") deltaX = -Math.abs(dist);
        }
        if (deltaX === 0 && deltaY === 0) {
          throw err(`(scroll): requires "direction" or non-zero "deltaX"/"deltaY".`);
        }
        const target = extractWebTarget();
        if (domain === "app_control") {
          if (args.x !== undefined && Object.keys(target).length) throw err(`(scroll): pass "x" and "y" or an element, not both.`);
          if (Math.max(Math.abs(deltaX), Math.abs(deltaY)) > APP_CONTROL_SCROLL_MAX_PX) {
            throw err(`(scroll): goes at most ${APP_CONTROL_SCROLL_MAX_PX} px at a time.`);
          }
        }
        return makeAction(methods[domain]!.scroll!, {
          deltaX,
          deltaY,
          ...target,
          ...(args.x !== undefined ? { x: Number(args.x), y: Number(args.y) } : {}),
        });
      }
      let direction = dir;
      if (!direction) {
        const dx = typeof rawDx === "number" ? rawDx : 0;
        const dy = typeof rawDy === "number" ? rawDy : 0;
        if (dx === 0 && dy === 0) throw err(`(scroll): requires "direction" (up/down/left/right) or non-zero "deltaX"/"deltaY".`);
        direction = Math.abs(dy) >= Math.abs(dx) ? (dy > 0 ? "down" : "up") : (dx > 0 ? "right" : "left");
        amount ??= Math.round(Math.max(Math.abs(dx), Math.abs(dy)));
      }
      if (domain === "mac_desktop") {
        const target = extractDesktopTarget();
        return makeAction("scroll", {
          direction,
          ...(amount != null ? { amount } : {}),
          ...(args.x !== undefined ? { x: Number(args.x), y: Number(args.y) } : target),
        });
      }
      const anchorX = args.anchorX ?? args.x;
      const anchorY = args.anchorY ?? args.y;
      if (anchorX !== undefined && (typeof anchorX !== "number" || !Number.isFinite(anchorX))) throw err(`(scroll): "anchorX" must be finite.`);
      if (anchorY !== undefined && (typeof anchorY !== "number" || !Number.isFinite(anchorY))) throw err(`(scroll): "anchorY" must be finite.`);
      return makeAction("scroll", {
        direction,
        ...(amount != null ? { amount } : {}),
        ...(anchorX !== undefined ? { anchorX } : {}),
        ...(anchorY !== undefined ? { anchorY } : {}),
      });
    }

    // 8. wait (duration OR surface condition)
    if (rawAction === "wait") {
      if (args.ms !== undefined || args.durationMs !== undefined) {
        checkAllowed("ms", "durationMs");
        if (args.ms !== undefined && args.durationMs !== undefined) {
          throw err(`(wait): pass either "ms" or "durationMs", not both.`);
        }
        const ms = Number(args.ms ?? args.durationMs);
        if (!Number.isFinite(ms) || ms < 0 || ms > 30_000) {
          throw err(`(wait): "ms"/"durationMs" must be between 0 and 30000.`);
        }
        return { kind: "sleep", rawAction, ms };
      }
      const timeoutMs = readBoundedNum("timeoutMs", 1, 120_000);
      if (web) {
        checkAllowed(
          "selector", "text", "label", "testId", "handle", "ref", "url", "loadState", "timeoutMs", "networkIdleMs",
          ...(domain === "built_in_browser" ? ["visible"] : []),
        );
        if (args.visible !== undefined && typeof args.visible !== "boolean") {
          throw err(`(wait): "visible" must be a boolean.`);
        }
        const target = extractWebTarget();
        const url = nonEmptyStr("url") ? args.url : undefined;
        const loadState = nonEmptyStr("loadState") ? args.loadState : undefined;
        if (!url && !loadState && Object.keys(target).length === 0) {
          throw err(`(wait): requires "ms" or a condition (selector, text, label, testId, handle, ref, url, or loadState).`);
        }
        const networkIdleMs = readBoundedNum("networkIdleMs", 0, 30_000);
        return makeAction(methods[domain]!.wait!, {
          ...target,
          ...(url ? { url } : {}),
          ...(loadState ? { loadState } : {}),
          ...(args.visible === true ? { visible: true } : {}),
          ...(timeoutMs != null ? { timeoutMs } : {}),
          ...(networkIdleMs != null ? { networkIdleMs } : {}),
        });
      }
      if (domain === "mac_desktop") {
        checkAllowed("text", "label", "gone", "windowTitle", "timeoutMs");
        const text = nonEmptyStr("text") ? args.text : nonEmptyStr("label") ? args.label : undefined;
        const gone = nonEmptyStr("gone") ? args.gone : undefined;
        const windowTitle = nonEmptyStr("windowTitle") ? args.windowTitle : undefined;
        if (!text && !gone && !windowTitle) {
          throw err(`(wait): requires "ms" or a condition (text, label, gone, or windowTitle).`);
        }
        return makeAction("wait", {
          ...(text ? { text } : {}),
          ...(gone ? { gone } : {}),
          ...(windowTitle ? { windowTitle } : {}),
          ...(timeoutMs != null ? { timeoutMs } : {}),
        });
      }
      if (mobile) {
        checkAllowed("ref", "handle", "label", "identifier", "text", "role", "index", "timeoutMs", "gone");
        const query = extractMobileQuery();
        if (Object.keys(query).filter((k) => k !== "index").length === 0) {
          throw err(`(wait): requires "ms" or a target (ref, handle, label, identifier, text, or role).`);
        }
        if (args.gone !== undefined && typeof args.gone !== "boolean") throw err(`(wait): "gone" must be a boolean.`);
        return makeAction("waitForElement", {
          query,
          ...(timeoutMs != null ? { timeoutMs } : {}),
          ...(args.gone === true ? { state: "gone" } : {}),
        });
      }
    }

    // 9. settle
    if (rawAction === "settle") {
      if (web) {
        checkAllowed("quietMs", "timeoutMs", "ignoreNetwork");
        const quietMs = readBoundedNum("quietMs", 0, 10_000);
        const timeoutMs = readBoundedNum("timeoutMs", 50, 30_000);
        if (args.ignoreNetwork !== undefined && typeof args.ignoreNetwork !== "boolean") {
          throw err(`(settle): "ignoreNetwork" must be a boolean.`);
        }
        return makeAction("settle", {
          ...(quietMs != null ? { quietMs } : {}),
          ...(timeoutMs != null ? { timeoutMs } : {}),
          ...(args.ignoreNetwork === true ? { ignoreNetwork: true } : {}),
        });
      }
      if (domain === "android_emulator") {
        checkAllowed("quietMs", "timeoutMs", "pollMs");
        const quietMs = readBoundedNum("quietMs", 0, 10_000);
        const timeoutMs = readBoundedNum("timeoutMs", 50, 30_000);
        const pollMs = readBoundedNum("pollMs", 10, 5_000);
        return makeAction("settle", {
          ...(quietMs != null ? { quietMs } : {}),
          ...(timeoutMs != null ? { timeoutMs } : {}),
          ...(pollMs != null ? { pollMs } : {}),
        });
      }
      checkAllowed("quietMs", "timeoutMs", "ignoreOscillating");
      const quietMs = readBoundedNum("quietMs", 0, 10_000) ?? 250;
      const timeoutMs = readBoundedNum("timeoutMs", 50, 30_000) ?? 5_000;
      if (args.ignoreOscillating !== undefined && typeof args.ignoreOscillating !== "boolean") {
        throw err(`(settle): "ignoreOscillating" must be a boolean.`);
      }
      if (domain === "mac_desktop") {
        return makeAction("settle", {
          quietMs,
          timeoutMs,
          ...(args.ignoreOscillating === true ? { ignoreOscillating: true } : {}),
        });
      }
      return { kind: "settle", rawAction, quietMs, timeoutMs, ignoreOscillating: args.ignoreOscillating === true };
    }

    throw err(`(action "${rawAction}"): unsupported action. Supported: ${SUPPORTED_BATCH_ACTIONS.join(", ")}.`);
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
    // The rest of a whole page is not what the next read of the screen shows,
    // so it is no baseline for it: a click would report it all as removed.
    if (element.offscreen === true) continue;
    const { index, handle, ref, offscreen: _offscreen, ...data } = element;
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
  const unchangedCount = Math.max(0, entries.size - added.length - changed.length);
  const totalElements = entries.size;
  const baseline = { entries, surface, document, frameHash, generation: known?.frameHash === frameHash && known.document === document ? known.generation : next };
  const diff = {
    ...(observation.screenshotScale != null ? {
      screenshotScale: observation.screenshotScale, coordinateSpace: observation.coordinateSpace,
      displayBounds: observation.displayBounds, screenshotSize: observation.screenshotSize,
    } : {}),
    generation: baseline.generation, frameHash, unchanged, unchangedCount, totalElements, added, changed, removed,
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
  const dialogs = nodes.filter((node) => {
    const roleText = [node.role, node.subrole, node.elementType].filter((v) => typeof v === "string").join(" ");
    if (/(?:^|\b)(?:ax)?(?:dialog|alertdialog|sheet|popover|modal|alert)(?:\b|$)/i.test(roleText)) return true;
    const cls = typeof node.className === "string" ? node.className : "";
    return /(?:AlertDialog|Dialog|PopupWindow|ActionSheet)/i.test(cls);
  }).map((node) => [node.role, node.title ?? node.label ?? node.text, node.identifier]);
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
  for (const step of plan) {
    if (step.kind !== "action" || step.action !== "click") return null;
    const { args } = step;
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
  const synthesizedSettle = action === "settle" && !methods[domain]!.settle;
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
  if (!goal && !batch && !synthesizedSettle && !tracked && !hasAlias) return invoke(call);
  if (Array.isArray(call.argsList) || "arg" in call) {
    if (goal) throw new Error("Goal requires object arguments.");
    if (batch) throw new Error("Batch requires object arguments.");
    if (synthesizedSettle) throw new Error("Settle requires object arguments.");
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
    // Android's coordinate, scroll, and keyboard methods return void on success.
    if (domain === "android_emulator" && ["tap", "sendText", "pressKey", "swipe", "scroll", "drag", "touchPath"].includes(method)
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
  const settleScreen = async (
    quietMs: number,
    timeoutMs: number,
    ignoreOscillating = false,
    initial?: Fields,
  ): Promise<{ settled: boolean; observation: Fields; waitedMs: number }> => {
    const settleStart = performance.now();
    let latest = initial ?? await read();
    let lastHash = screen(latest).baseline.frameHash;
    let seenHashes = new Set<string>([lastHash]);
    // Anchor `stableSince` to the start of the baseline read so slow-capture
    // devices whose single read already exceeds `quietMs` can still settle on
    // two consecutive matching reads instead of failing an impossible cadence.
    let stableSince = initial ? performance.now() : settleStart;
    let comparisons = 0;
    let matchedSinceChange = false;
    const pollMs = Math.min(120, Math.max(40, Math.floor(quietMs / 2) || 40));
    while (!signal?.aborted) {
      const now = performance.now();
      if (
        (quietMs === 0 && comparisons > 0)
        || (matchedSinceChange && now - stableSince >= quietMs)
      ) {
        return { settled: true, observation: latest, waitedMs: Math.round(now - settleStart) };
      }
      // Always perform at least one comparison read before honoring timeout so
      // a slow initial read cannot make `settle` fail with zero comparisons.
      if (comparisons > 0 && now - settleStart >= timeoutMs) {
        return { settled: false, observation: latest, waitedMs: Math.round(now - settleStart) };
      }
      const remaining = Math.min(pollMs, Math.max(10, timeoutMs - (now - settleStart)));
      await abortableSleep(remaining, signal);
      if (signal?.aborted) break;
      latest = await read();
      comparisons += 1;
      const nextHash = screen(latest).baseline.frameHash;
      if (nextHash !== lastHash) {
        lastHash = nextHash;
        if (ignoreOscillating && seenHashes.has(nextHash)) {
          // Bounded 2–3 frame oscillation (e.g. blinking caret): keep stableSince.
          matchedSinceChange = true;
          continue;
        }
        if (ignoreOscillating && seenHashes.size < 3) {
          seenHashes.add(nextHash);
        } else {
          seenHashes = new Set<string>([nextHash]);
        }
        matchedSinceChange = false;
        stableSince = performance.now();
      } else {
        matchedSinceChange = true;
      }
    }
    return { settled: false, observation: latest, waitedMs: Math.round(performance.now() - settleStart) };
  };
  if (synthesizedSettle) {
    const rawQuiet = typeof input.quietMs === "number" && Number.isFinite(input.quietMs) ? input.quietMs : 250;
    const rawTimeout = typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) ? input.timeoutMs : 5_000;
    const ignoreOscillating = input.ignoreOscillating === true;
    if (rawQuiet < 0 || rawQuiet > 10_000) throw new Error("settle: quietMs must be between 0 and 10000.");
    if (rawTimeout < 50 || rawTimeout > 30_000) throw new Error("settle: timeoutMs must be between 50 and 30000.");
    const settled = await settleScreen(rawQuiet, rawTimeout, ignoreOscillating);
    const current = screen(settled.observation, cache.get(keyFor(settled.observation)));
    remember(settled.observation, current.baseline);
    return {
      domain,
      action,
      result: {
        ok: true,
        settled: settled.settled,
        quietMs: rawQuiet,
        waitedMs: settled.waitedMs,
        ...targetScope(domain, settled.observation),
        frameHash: current.baseline.frameHash,
      },
    };
  }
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
    // `observe --full` on a page lists what is below the fold too.
    let args = web && compact ? { ...input, batchGuard: true }
      : action === observe && domain === "built_in_browser" && input.diff === false ? { ...input, wholePage: true } : input;
    if (hasAlias) {
      const fresh = await read();
      const previous = cache.get(keyFor(fresh));
      if (!previous) throw new Error("Expired element ref. Observe again before acting.");
      args = { ...resolve(args, screen(fresh, previous)), ...targetScope(domain, fresh),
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
    const waitFields = domain === "mac_desktop" && action === "wait" ? {
      waitedMs: result.waitedMs, matched: result.matched, reason: result.reason,
      truncated: observation.truncated, truncatedReason: observation.truncatedReason, stalledApps: observation.stalledApps,
    } : {};
    return { ...envelope, result: action === observe ? { ...targetScope(domain, observation), ...current.diff, timing }
      : { ok: result.ok, ...settleFields, ...waitFields, effect: result.effect, resolved: result.resolved, observation: { ...targetScope(domain, observation), ...current.diff }, timing } };
  }

  const plan = parseSteps(domain, input.steps);
  const windowScoped = domain === "mac_desktop" && input.windowId != null;
  if (windowScoped && plan.some((step) => step.kind === "action" && step.action === "press")) {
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
  const defaultStoppedReason = (outcome: string, detail: Fields): string => {
    if (typeof detail.stoppedReason === "string" && detail.stoppedReason) return detail.stoppedReason;
    if (typeof detail.reason === "string" && detail.reason) return detail.reason;
    if (outcome === "guard") return "guard: unexpected dialog or navigation";
    return outcome;
  };
  const finish = (outcome: string, detail: Fields = {}, failedStepIndex?: number) => {
    remember(observation, current.baseline);
    const diff = screen(observation, previous, current.baseline).diff;
    const failureMeta: Fields = {};
    if (outcome !== "completed") {
      const stoppedReason = defaultStoppedReason(outcome, detail);
      const stoppedAt = typeof detail.stoppedAt === "number" ? detail.stoppedAt : Math.min(completed + 1, plan.length);
      const failedIndex = failedStepIndex ?? stoppedAt;
      const stepEntry = plan[failedIndex - 1];
      failureMeta.stoppedReason = stoppedReason;
      failureMeta.failedStep = {
        index: failedIndex,
        action: stepEntry?.rawAction ?? "unknown",
        reason: stoppedReason,
      };
    }
    return { domain, action, result: {
      ok: outcome === "completed", outcome, completed, completedCount: completed, ...detail, ...failureMeta,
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
      let result: Fields = { ok: true };
      let after: Fields;
      if (step.kind === "sleep") {
        await abortableSleep(step.ms, signal);
        if (signal?.aborted) return finish("disconnected", { stoppedAt: stepNumber, doNotReplay: true });
        completed++;
        after = await read();
      } else if (step.kind === "settle") {
        const settled = await settleScreen(step.quietMs, step.timeoutMs, step.ignoreOscillating, observation);
        if (signal?.aborted) return finish("disconnected", { stoppedAt: stepNumber, doNotReplay: true });
        observation = settled.observation;
        current = screen(observation, current.baseline);
        if (!settled.settled) {
          return finish("refused", { stoppedAt: stepNumber, reason: `Screen did not settle within ${step.timeoutMs}ms.` });
        }
        completed++;
        after = settled.observation;
      } else {
        const args: Fields = presses ? { handle: presses[completed], guardedPress: true } : resolve(step.args, current, previous);
        if (windowScoped && step.action === "type") {
          if (record(args.target)) {
            args.target = { ...args.target, windowId: input.windowId };
          } else {
            const focused = elements(observation).find((node) => node.focused && node.windowId === input.windowId);
            if (!focused?.handle) throw new Error("No focused field in the requested window.");
            args.target = { handle: focused.handle, windowId: input.windowId };
          }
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
        result = await send(step.action, { ...base, ...args,
          ...(web ? { batchGuard: observation.batchGuard, includeScreenshot: false, includeDiagnostics: false,
            ...(args.dragPath ? { waitAfterMs: 0 } : {}) } : {}) });
        if (record(result.effect) && result.effect.status === "waiting_for_approval") {
          return finish("waiting_for_approval", { stoppedAt: completed + 1, doNotReplay: true, effect: result.effect,
            approval: result.approval ?? result.navigationApproval, status: result.status });
        }
        if (result.ok === false || result.success === false || result.focus === "none" || (step.action === "settle" && result.settled === false)) {
          if (domain === "mac_desktop" && step.action === "wait" && record(result.observation)) {
            observation = result.observation;
            current = screen(observation, current.baseline);
          }
          return finish("refused", {
            stoppedAt: completed + 1,
            ...(step.action === "wait" && domain === "mac_desktop" ? { waitedMs: result.waitedMs } : {}),
            effect: result.effect,
            reason: result.reason ?? result.message ?? (step.action === "settle" ? "Screen did not settle before timeout." : undefined),
          });
        }
        completed++;
        if (signal?.aborted) return finish("disconnected", { stoppedAt: completed, doNotReplay: true });
        if (presses && result.silent !== true) throw new Error("Driver did not confirm guarded press.");
        if (presses && completed < plan.length) {
          timings.push(Math.round(performance.now() - started));
          continue;
        }
        after = !mobile && record(result.observation) ? result.observation : await read();
      }
      current = screen(after, current.baseline);
      observation = after;
      timings.push(Math.round(performance.now() - started));
      const check = performance.now();
      const actual = guard(observation, web);
      const nativeDialogs = web && Array.isArray(result.batchDialogs) ? result.batchDialogs : [];
      const changed = nativeDialogs.length > 0 || JSON.stringify(actual) !== JSON.stringify(expected);
      const guardMs = performance.now() - check;
      if (changed && completed < plan.length) {
        return finish("guard", { stoppedAt: completed + 1, doNotReplay: true, dialogs: [...newDialogs(actual.dialogs), ...nativeDialogs], guardMs }, completed);
      }
    } catch (error) {
      if (presses && !signal?.aborted) {
        try {
          observation = await read();
          current = screen(observation, current.baseline);
        } catch {
          cache.delete(keyFor(observation));
          const stoppedReason = "Could not confirm the screen after dispatch.";
          return { domain, action, result: {
            ok: false, outcome: "stopped", completed, completedCount: completed, stoppedAt: stepNumber,
            stoppedReason, failedStep: { index: stepNumber, action: step.rawAction, reason: stoppedReason },
            doNotReplay: true, reason: stoppedReason,
          } };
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
