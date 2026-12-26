import type { ComputerUseActionEffect } from "../../../shared/types/agentObservation";

// Evaluate in the same CDP session that will receive the text, including
// a child target for an out-of-process iframe.
const EDITABLE_FOCUS_INNER = `
  let el = document.activeElement;
  for (let depth = 0; el && depth < 16; depth++) {
    let child = null;
    if (el.shadowRoot && el.shadowRoot.activeElement) {
      child = el.shadowRoot.activeElement;
    } else {
      try {
        child = el.contentDocument ? el.contentDocument.activeElement : null;
      } catch {
        child = null;
      }
    }
    if (!child || child === el) break;
    el = child;
  }
  const disabled = !el
    || (typeof el.matches === "function" && el.matches(":disabled"))
    || Boolean(el.readOnly)
    || (typeof el.getAttribute === "function" && el.getAttribute("aria-disabled") === "true");
  const ceAttr = el && typeof el.getAttribute === "function" ? el.getAttribute("contenteditable") : null;
  const isCe = Boolean(el && el.isContentEditable) || (ceAttr != null && String(ceAttr).toLowerCase() !== "false");
  const inputType = el && el.localName === "input" ? String(el.type || "text").toLowerCase() : "";
  const editable = !disabled && (
    isCe
    || el.localName === "textarea"
    || (el.localName === "input" && ["text","search","url","email","password","tel","number","date","time","datetime-local","month","week","color"].includes(inputType))
  );
`;

export const editableFocus = `(() => {${EDITABLE_FOCUS_INNER}
  return editable;
})()`;

export function requireEditingFocus(value: unknown) {
  if (value !== true) throw new Error("No editable field has focus. Click a text field or use fill with a target before typing.");
}

export function setStructuredInputValueExpression(value: string): string {
  return `((nextValue) => {${EDITABLE_FOCUS_INNER}
    if (!editable || !el || el.localName !== "input") return false;
    if (!["date","time","datetime-local","month","week","color"].includes(inputType)) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(el, nextValue);
    else el.value = nextValue;
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText", data: nextValue }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })(${JSON.stringify(value)})`;
}

/**
 * Coalesced editable-focus check + structured-input fill in one CDP round-trip.
 * Returns `"not_editable"` when focus is not in an editable control,
 * `"applied"` when a structured `<input>` (`date`, `time`, `color`, …) was
 * updated directly, or `"insert_text"` when the caller should proceed with
 * `Input.insertText`.
 */
export function checkAndSetStructuredInputValueExpression(value: string): string {
  return `((nextValue) => {${EDITABLE_FOCUS_INNER}
    if (!editable) return "not_editable";
    if (el && el.localName === "input" && ["date","time","datetime-local","month","week","color"].includes(inputType)) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      if (setter) setter.call(el, nextValue);
      else el.value = nextValue;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText", data: nextValue }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return "applied";
    }
    return "insert_text";
  })(${JSON.stringify(value)})`;
}

export const viewportMetrics = "({ width: innerWidth, devicePixelRatio: window.devicePixelRatio })";

export function webGeometry(metrics: unknown, pixels?: number | null) {
  const { width, devicePixelRatio, zoomFactor } = (metrics ?? {}) as {
    width?: number;
    devicePixelRatio?: number;
    zoomFactor?: number;
  };
  const ratio = typeof devicePixelRatio === "number" && devicePixelRatio > 0 ? devicePixelRatio : null;
  const zoom = typeof zoomFactor === "number" && Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : null;
  return {
    coordinateSpace: "CSS viewport pixels",
    devicePixelRatio: ratio,
    screenshotScale: pixels && typeof width === "number" && width > 0 ? pixels / width : ratio,
    ...(zoom != null ? { zoomFactor: zoom } : {}),
  };
}

type Point = { x: number; y: number };
export function dragPath(input: object): Point[] | null {
  if (!("dragPath" in input)) return null;
  const points = input.dragPath;
  if (!Array.isArray(points) || points.length < 2 || points.length > 128 ||
      !points.every((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y))) throw new Error("Invalid drag path.");
  return points.map(({ x, y }) => ({ x, y }));
}

// Always release at the last successful move, even on a failed CDP command.
export async function drawPath(points: Point[], send: (event: Point & { type: string; button: string; buttons?: number; clickCount?: number }) => Promise<unknown>) {
  let point = points[0]!;
  await send({ type: "mouseMoved", ...point, button: "none" });
  await send({ type: "mousePressed", ...point, button: "left", clickCount: 1 });
  try {
    for (const end of points.slice(1)) {
      const start = point;
      const steps = points.length === 2 ? 8 : 1;
      for (let step = 1; step <= steps; step++) {
        const x = start.x + (end.x - start.x) * step / steps;
        const y = start.y + (end.y - start.y) * step / steps;
        await send({ type: "mouseMoved", x, y, button: "left", buttons: 1 });
        point = { x, y };
      }
    }
  } finally {
    await send({ type: "mouseReleased", ...point, button: "left", clickCount: 1 });
  }
}

/** How long a wheel gets to start moving its container before the script fallback scrolls it. */
const SCROLL_WHEEL_SETTLE_MS = 400;
const SCROLL_WHEEL_POLL_MS = 50;

export type ScrollProbePhase = "begin" | "check" | "script" | "end";
export type ScrollProbeArgs = { id: string; x: number; y: number; dx: number; dy: number; untargeted?: boolean };
export type ScrollProbeAnswer = {
  /** A container under the point can scroll in the asked direction. */
  found: boolean;
  /** `div#feed.panel`, `document` — what the scroll moved, for the effect line. */
  label: string | null;
  /** Pixels the container moved since `begin`. */
  movedX: number;
  movedY: number;
};

/**
 * One step of `scroll`'s check, run in the top frame.
 *
 * `begin` picks the container a wheel at the point would scroll, the way
 * Chromium chains it: the element under the point (inside open shadow roots),
 * then each ancestor in the flat tree (slots, shadow hosts), the first that
 * can still scroll in the asked direction, and the document last. `check`
 * reports how far it has moved since. `script` scrolls it directly: the
 * fallback for a wheel that cannot move it (a tab off screen). It leaves the
 * container alone when the page canceled the wheel: an editor, map or virtual
 * list scrolled itself, and the container around it must not move too. `end`
 * forgets it. Each scroll keys its container by its own `id`, so two scrolls
 * of one tab that overlap never move each other's container.
 */
export function scrollProbeSource(phase: ScrollProbePhase, args: ScrollProbeArgs): string {
  return `(() => {
  const a = ${JSON.stringify({ phase, ...args })};
  const probes = globalThis.__daexScrollProbes || (globalThis.__daexScrollProbes = new Map());
  const forget = (id) => {
    const p = probes.get(id);
    if (p && p.stop) p.stop();
    probes.delete(id);
  };
  if (a.phase === "end") { forget(a.id); return null; }
  const root = document.scrollingElement || document.documentElement;
  const answer = (found, el) => {
    const p = probes.get(a.id);
    const label = !el ? null : el === root ? "document"
      : el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\\s+/)[0] : "");
    return { found, label, movedX: el && p ? el.scrollLeft - p.left : 0, movedY: el && p ? el.scrollTop - p.top : 0 };
  };
  if (a.phase === "begin") {
    // A scroll whose 'end' never ran (its page call failed) must not pile up.
    if (probes.size > 16) for (const id of [...probes.keys()]) forget(id);
    const roomY = (el, h) => (a.dy > 0 && el.scrollTop + h < el.scrollHeight - 1) || (a.dy < 0 && el.scrollTop > 0);
    const roomX = (el, w) => (a.dx > 0 && el.scrollLeft + w < el.scrollWidth - 1) || (a.dx < 0 && el.scrollLeft > 0);
    const canScroll = (el) => {
      if (el === root) return roomY(el, innerHeight) || roomX(el, innerWidth);
      const s = getComputedStyle(el);
      return (/(auto|scroll|overlay)/.test(s.overflowY) && roomY(el, el.clientHeight))
        || (/(auto|scroll|overlay)/.test(s.overflowX) && roomX(el, el.clientWidth));
    };
    let target = null;
    // The document answers with the shadow host; the panel under the point
    // may be inside its (open) shadow root, or one nested in it.
    const deepestAt = (px, py) => {
      let el = document.elementFromPoint(px, py);
      for (let depth = 0; el && el.shadowRoot && depth < 32; depth += 1) {
        const inner = el.shadowRoot.elementFromPoint(px, py);
        if (!inner || inner === el) break;
        el = inner;
      }
      return el;
    };
    // The first box around an element that can scroll that way, in the flat tree; null when only the document is left.
    const scrollContainerOf = (el) => {
      for (let n = el; n && n !== document.body && n !== document.documentElement;) {
        // A page may turn a wheel of its own on a document or a shadow root, which have no box.
        if (n.tagName && canScroll(n)) return n;
        const rootNode = n.getRootNode && n.getRootNode();
        n = n.assignedSlot || n.parentElement || (rootNode && rootNode.host) || null;
      }
      return null;
    };
    const hit = deepestAt(a.untargeted ? Math.round(innerWidth / 2) : a.x, a.untargeted ? Math.round(innerHeight / 2) : a.y);
    // Where the wheel itself lands: an untargeted scroll picks its container by the middle of the view, not by this point.
    const under = a.untargeted ? deepestAt(a.x, a.y) : hit;
    // Over an embedded frame the wheel scrolls inside it, which this document
    // cannot see: report nothing to scroll here, so no fallback moves the outer page.
    if (hit && /^(IFRAME|FRAME|EMBED|OBJECT)$/.test(hit.tagName)) {
      forget(a.id);
      return answer(false, null);
    }
    target = scrollContainerOf(hit);
    if (!target && canScroll(root)) target = root;
    // Untargeted scroll when the outer document has no room (e.g. fixed-viewport
    // apps, virtualized tables, split panes): pick the largest visible scrollable
    // container in the viewport that has room in the requested direction.
    if (!target && a.untargeted) {
      let bestArea = 0;
      const all = document.querySelectorAll("*");
      const maxScan = Math.min(all.length, 1500);
      for (let i = 0; i < maxScan; i += 1) {
        const el = all[i];
        if (el === root || el === document.body || !canScroll(el)) continue;
        const st = getComputedStyle(el);
        if (st.visibility === "hidden" || st.display === "none" || Number(st.opacity || "1") <= 0) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 40 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) continue;
        const area = r.width * r.height;
        if (area > bestArea) { bestArea = area; target = el; }
      }
    }
    forget(a.id);
    if (target) {
      // Kept, not read here: capture runs before the page's own handler cancels the wheel.
      // Only this scroll's wheel: on the element under its point, in its direction.
      // A person or another scroll can turn a wheel elsewhere at the same time,
      // also a pixel away in the panel beside this one.
      const wheels = [];
      const onWheel = (event) => {
        const atPoint = Math.abs(event.clientX - a.x) <= 2 && Math.abs(event.clientY - a.y) <= 2;
        const path = event.composedPath();
        const on = path[0];
        // Around or inside it counts only at the point, and only in the same scroll container: a panel
        // inside this one takes its own wheel. An element the page took away since says nothing.
        const near = () => (path.includes(under) || Boolean(on && on.contains && on.contains(under))) && scrollContainerOf(on) === scrollContainerOf(under);
        const ours = on === under || (atPoint && (!under || !under.isConnected || near()));
        const sameWay = Math.sign(event.deltaX) === Math.sign(a.dx) && Math.sign(event.deltaY) === Math.sign(a.dy);
        if (sameWay && ours && wheels.length < 32) wheels.push(event);
      };
      addEventListener("wheel", onWheel, { capture: true, passive: true });
      probes.set(a.id, {
        el: target, top: target.scrollTop, left: target.scrollLeft, wheels,
        stop: () => removeEventListener("wheel", onWheel, { capture: true }),
      });
    }
    return answer(Boolean(target), target);
  }
  const p = probes.get(a.id);
  if (!p || !p.el.isConnected) return answer(false, null);
  if (a.phase === "script" && !(p.wheels || []).some((event) => event.defaultPrevented)) p.el.scrollBy({ left: a.dx, top: a.dy, behavior: "instant" });
  return answer(true, p.el);
})()`;
}

/** A `scrollProbeSource` reply, or null when the page gave none. */
export function scrollProbeAnswer(value: unknown): ScrollProbeAnswer | null {
  if (!value || typeof value !== "object") return null;
  const { found, label, movedX, movedY } = value as Record<string, unknown>;
  return {
    found: found === true,
    label: typeof label === "string" && label ? label : null,
    movedX: typeof movedX === "number" && Number.isFinite(movedX) ? movedX : 0,
    movedY: typeof movedY === "number" && Number.isFinite(movedY) ? movedY : 0,
  };
}

/**
 * After the wheel: give the container a moment to start moving (smooth
 * scrolling animates), then scroll the same container directly, unless the
 * page handled the wheel itself.
 */
export async function finishWheelScroll(
  probe: (phase: "check" | "script") => Promise<ScrollProbeAnswer | null>,
): Promise<ScrollProbeAnswer | null> {
  const deadline = Date.now() + SCROLL_WHEEL_SETTLE_MS;
  do {
    const outcome = await probe("check");
    if (!outcome?.found || outcome.movedX !== 0 || outcome.movedY !== 0) return outcome;
    await new Promise((resolve) => setTimeout(resolve, SCROLL_WHEEL_POLL_MS));
  } while (Date.now() < deadline);
  return probe("script");
}

/**
 * `scroll`'s effect line from what its container did, over the DOM comparison:
 * the fingerprint lists elements, so a panel of plain text that scrolled read
 * as "nothing on screen changed", and a point over nothing scrollable gave no
 * reason at all.
 */
export function scrollEffect(scroll: ScrollProbeAnswer | null, effect: ComputerUseActionEffect): ComputerUseActionEffect {
  if (!scroll || effect.status === "waiting_for_approval") return effect;
  if (scroll.movedX !== 0 || scroll.movedY !== 0) {
    if (effect.status === "observed") return effect;
    const part = (px: number, plus: string, minus: string): string | null =>
      px ? `${Math.abs(Math.round(px))} px ${px > 0 ? plus : minus}` : null;
    const moved = [part(scroll.movedY, "down", "up"), part(scroll.movedX, "right", "left")].filter(Boolean).join(", ");
    return { status: "observed", reason: `${scroll.label ?? "the page"} scrolled ${moved}` };
  }
  if (!scroll.found && effect.status === "unconfirmed") {
    return {
      ...effect,
      reason: "nothing under that point can scroll further in that direction (it is at its end, or the point is over a frame or nothing scrollable)",
    };
  }
  return effect;
}
