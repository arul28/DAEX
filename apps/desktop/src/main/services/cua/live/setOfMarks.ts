// ---------------------------------------------------------------------------
// Set-of-Marks (SoM) interactive badge extraction for CUA vision models.
//
// Selects up to 48 high-priority enabled interactive AX controls from a
// `ScreenControlLook` using the EXACT same `#ref` index numbers as `formatLookContext`,
// so vision models (both Tier 0 `gemini-4-live` and Tier 1 warm sidecars) can
// read a numbered badge `[14]` directly on top of unlabeled icons, tiny color
// swatches, dense links, and toolbar controls and emit `click({ ref: 14 })`
// with 0px coordinate error instead of guessing raw `(x, y)` pixels.
// ---------------------------------------------------------------------------

import type { ScreenControlLook } from "../../../../shared/types/cuaScreenControl";

export type SetOfMarkBadge = {
  ref: number;
  x: number; // center X normalized 0..1000
  y: number; // center Y normalized 0..1000
  w: number; // width normalized 0..1000
  h: number; // height normalized 0..1000
};

export type ImageEncodeOptions = {
  marks?: SetOfMarkBadge[];
  crop?: { x0: number; y0: number; x1: number; y1: number };
};

const INTERACTIVE_SOM_ROLE =
  /button|textfield|textarea|searchfield|combobox|checkbox|radio|popup|menu|tab|link|slider|switch|disclosure|row|cell|outline|incrementor|colorwell|toolbar/i;

function toNorm(px: number, dim: number): number {
  if (!Number.isFinite(px) || !Number.isFinite(dim) || dim <= 0) return 0;
  return Math.max(0, Math.min(1000, Math.round((px / dim) * 1000)));
}

/**
 * Extract Set-of-Marks overlay badges for interactive controls in `look`.
 * Skips giant container frames (>45% of screen area) and tiny noise (<4px),
 * prioritizing unlabeled buttons/icons, checkboxes, popups, links, and inputs.
 */
export function extractSetOfMarks(look: ScreenControlLook, maxMarks = 44): SetOfMarkBadge[] {
  if (!look || !look.elements?.length || look.width <= 0 || look.height <= 0) return [];
  const screenArea = look.width * look.height;
  const candidates: Array<{ badge: SetOfMarkBadge; prio: number; area: number }> = [];

  for (let i = 0; i < look.elements.length; i++) {
    const e = look.elements[i]!;
    if (e.enabled === false) continue;
    if (!INTERACTIVE_SOM_ROLE.test(e.role)) continue;
    if (e.width < 6 || e.height < 6) continue;
    const area = e.width * e.height;
    // Skip giant window/scroll-area containers that would just box the whole page
    if (area > screenArea * 0.42) continue;
    if (e.x < 0 || e.y < 0 || e.x > look.width || e.y > look.height) continue;

    const isUnlabeledIcon = !e.label?.trim() && /button|link|radio|checkbox|popup|colorwell|tab|menu/i.test(e.role);
    const isHighValue = /button|textfield|textarea|searchfield|combobox|checkbox|radio|popup|slider|switch|tab|link|colorwell/i.test(
      e.role,
    );
    const prio = isUnlabeledIcon ? 0 : isHighValue ? 1 : 2;
    candidates.push({
      prio,
      area,
      badge: {
        ref: i,
        x: toNorm(e.x, look.width),
        y: toNorm(e.y, look.height),
        w: Math.max(8, toNorm(e.width, look.width)),
        h: Math.max(8, toNorm(e.height, look.height)),
      },
    });
  }

  candidates.sort((a, b) => a.prio - b.prio || a.badge.ref - b.badge.ref);

  // De-duplicate nearly identical center points so badges stay ultra-crisp
  const out: SetOfMarkBadge[] = [];
  for (const c of candidates) {
    if (out.length >= maxMarks) break;
    const tooClose = out.some((o) => Math.abs(o.x - c.badge.x) < 12 && Math.abs(o.y - c.badge.y) < 12);
    if (tooClose) continue;
    out.push(c.badge);
  }
  return out;
}
