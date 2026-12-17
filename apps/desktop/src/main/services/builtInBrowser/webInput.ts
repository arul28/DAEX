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
