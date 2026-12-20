import type { ScreenControlElement, ScreenControlLook, ScreenControlScreenText } from "../../../../shared/types/cuaScreenControl";
import type { ReflexElement } from "../../../../shared/types/cuaReflex";
import { ScreenControlError } from "./screenControlErrors";

export type Point = { x: number; y: number };
export type Rect = Point & { width: number; height: number };
export type Located = {
  point: Point;
  size: Pick<Rect, "width" | "height"> | null;
  seen: string;
  scale: number;
  enabled?: boolean;
  label?: string;
  owner?: string;
  tree?: { nodes: ScreenControlElement[]; displayId: number | null };
};

export function plain(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Punctuation-tolerant normalization so "DAEX - Cockpit" matches "DAEX · Cockpit" cleanly. */
function loosePlain(text: string): string {
  return plain(text).replace(/[·•—–\-_|/:,]+/g, " ").replace(/\s+/g, " ").trim();
}

export function inside(item: Rect, x: number, y: number): boolean {
  return Math.abs(x - item.x) <= item.width / 2 + 2 && Math.abs(y - item.y) <= item.height / 2 + 2;
}

// Native rectangles use global centers. A web button and its static-text
// descendant often expose the same label. Keep the enclosing control.
export function controls(raw: unknown): ScreenControlElement[] {
  if (!Array.isArray(raw)) return [];
  const nodes = raw.filter((item): item is ScreenControlElement => item && typeof item.label === "string" && item.label.trim()
    && typeof item.role === "string" && typeof item.enabled === "boolean"
    && [item.x, item.y, item.width, item.height].every(Number.isFinite) && item.width > 0 && item.height > 0);
  const rank = (item: ScreenControlElement) => /StaticText|Image|Group/.test(item.role) ? 1 : 0;
  const result: ScreenControlElement[] = [];
  for (const node of nodes.sort((a, b) => rank(a) - rank(b))) {
    const nested = result.some((other) => rank(other) < rank(node) && inside(other, node.x, node.y) && plain(other.label) === plain(node.label));
    if (!nested) result.push(node);
  }
  return result;
}

export function project(nodes: ScreenControlElement[], screen: Rect, width: number, height: number): ScreenControlElement[] {
  const sx = width / screen.width, sy = height / screen.height;
  return nodes.map(({ label, role, enabled, x, y, width, height }) => ({
    label, role, enabled, x: (x - screen.x) * sx, y: (y - screen.y) * sy, width: width * sx, height: height * sy,
  })).filter((item) => item.x >= 0 && item.y >= 0 && item.x < width && item.y < height);
}

export function mergeLabels(elements: ScreenControlElement[], texts: ScreenControlScreenText[]): ScreenControlScreenText[] {
  return [
    ...elements.map(({ label: text, x, y, width, height }) => ({ text, x, y, width, height })),
    ...texts.filter((item) => !elements.some((el) => inside(el, item.x, item.y) && plain(el.label) === plain(item.text))),
  ];
}

export function match(look: ScreenControlLook, text: string, exactOnly = false): ScreenControlScreenText | null {
  const wanted = plain(text);
  const exact = look.texts.filter((item) => plain(item.text) === wanted);
  let found = exactOnly || exact.length ? exact : look.texts.filter((item) => wanted && plain(item.text).includes(wanted));
  if (!exactOnly && found.length === 0) {
    const looseWanted = loosePlain(text);
    if (looseWanted) {
      const looseExact = look.texts.filter((item) => loosePlain(item.text) === looseWanted);
      found = looseExact.length ? looseExact : look.texts.filter((item) => loosePlain(item.text).includes(looseWanted));
    }
  }
  if (exactOnly && found.length > 1) return null;
  if (found.length > 1) {
    const coords = found.slice(0, 4).map((f) => `(${Math.round(f.x)},${Math.round(f.y)})`).join(", ");
    throw new ScreenControlError("screen_control_invalid", `That text is on the screen ${found.length} times at ${coords}. Use a position or ref from the look.`);
  }
  return found[0] ?? null;
}

export function reflexElements(elements: ScreenControlElement[]): ReflexElement[] {
  return elements.map(({ label, role, enabled, x, y, width, height }, index) => ({
    ref: String(index), label, role, disabled: !enabled, bounds: { x: x - width / 2, y: y - height / 2, width, height },
  }));
}
