// Evaluate in the same CDP session that will receive the text, including
// a child target for an out-of-process iframe.
export const editableFocus = `(() => {
  let el = document.activeElement;
  for (let depth = 0; el && depth < 16; depth++) {
    const child = el.shadowRoot?.activeElement || el.contentDocument?.activeElement;
    if (!child) break;
    el = child;
  }
  if (!el || el.matches(":disabled") || el.readOnly) return false;
  return el.isContentEditable || el.localName === "textarea" ||
    (el.localName === "input" && ["text","search","url","email","password","tel","number"].includes(el.type));
})()`;

export function requireEditingFocus(value: unknown) {
  if (value !== true) throw new Error("No editable field has focus. Click a text field or use fill with a target before typing.");
}

export const viewportMetrics = "({ width: innerWidth, devicePixelRatio: window.devicePixelRatio })";

export function webGeometry(metrics: unknown, pixels?: number | null) {
  const { width, devicePixelRatio } = (metrics ?? {}) as { width?: number; devicePixelRatio?: number };
  const ratio = typeof devicePixelRatio === "number" && devicePixelRatio > 0 ? devicePixelRatio : null;
  return {
    coordinateSpace: "CSS viewport pixels",
    devicePixelRatio: ratio,
    screenshotScale: pixels && typeof width === "number" && width > 0 ? pixels / width : ratio,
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
