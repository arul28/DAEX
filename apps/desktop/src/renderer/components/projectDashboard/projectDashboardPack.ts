import { GRID_GAP, ROW_MIN, packLayout, type GridMetrics, type PackResult } from "../home/homeGridPack";
import { layoutCells, type HomeWidgetType } from "../home/homeLayout";
import { asHomeItems, type ProjectWidgetItem, type ProjectWidgetType } from "./projectDashboardLayout";
import { projectWidgetShape } from "./projectWidgetCatalog";

/**
 * The project page packs with the Home page's own engine (`homeGridPack.ts`):
 * even rows, no gaps, cards that fill their cells, and widgets with no room
 * hidden behind a note instead of a scrolling page.
 *
 * The page is narrower than Home (the Work sidebar sits beside it), so its
 * columns may be narrower than Home's: a column here is at least 260px.
 */

const PAGE_COL_MIN = 260;
const PAGE_MAX_COLUMNS = 4;

export function projectGridMetrics(width: number, height: number): GridMetrics {
  const columns = Math.max(1, Math.min(PAGE_MAX_COLUMNS, Math.floor((width + GRID_GAP) / (PAGE_COL_MIN + GRID_GAP))));
  const maxRows = Math.max(1, Math.floor((height + GRID_GAP) / (ROW_MIN + GRID_GAP)));
  return { columns, maxRows, width, height };
}

/** The Home engine reads widget types as its own; the project catalog answers for them. */
const projectShapeOf = (type: HomeWidgetType) => projectWidgetShape(type as unknown as ProjectWidgetType);

export function packProjectWidgets(items: readonly ProjectWidgetItem[], metrics: GridMetrics): PackResult {
  return fillTrailing(packLayout(layoutCells(asHomeItems(items)), metrics, projectShapeOf));
}

/**
 * Home leaves empty cells at the end of the last row (its wallpaper shows
 * there). This page has no empty cells: a widget beside an empty cell grows
 * right into it, then one above grows down. Works in half columns, the
 * engine's own unit.
 */
function fillTrailing(result: PackResult): PackResult {
  if (result.placed.length === 0 || (result.trailing === 0 && result.holes === 0)) return result;
  const tracks = result.columns * 2;
  const rows = result.rows;
  const placed = result.placed.map((p) => ({ ...p, x: p.x * 2, w: p.w * 2 }));
  const owner: number[][] = Array.from({ length: rows }, () => Array.from({ length: tracks }, () => -1));
  placed.forEach((p, index) => {
    for (let y = p.y; y < p.y + p.h && y < rows; y += 1) for (let x = p.x; x < p.x + p.w && x < tracks; x += 1) owner[y]![x] = index;
  });
  const freeColumn = (x: number, y0: number, y1: number) => {
    if (x < 0 || x >= tracks) return false;
    for (let y = y0; y < y1; y += 1) if (owner[y]![x] !== -1) return false;
    return true;
  };
  const freeRow = (y: number, x0: number, x1: number) => {
    if (y < 0 || y >= rows) return false;
    for (let x = x0; x < x1; x += 1) if (owner[y]![x] !== -1) return false;
    return true;
  };
  let changed = true;
  while (changed) {
    changed = false;
    placed.forEach((p, index) => {
      // Right first, then left, then down: the card nearest the empty cells takes them.
      while (freeColumn(p.x + p.w, p.y, p.y + p.h)) {
        for (let y = p.y; y < p.y + p.h; y += 1) owner[y]![p.x + p.w] = index;
        p.w += 1;
        changed = true;
      }
      while (freeColumn(p.x - 1, p.y, p.y + p.h)) {
        p.x -= 1;
        p.w += 1;
        for (let y = p.y; y < p.y + p.h; y += 1) owner[y]![p.x] = index;
        changed = true;
      }
      while (freeRow(p.y + p.h, p.x, p.x + p.w)) {
        for (let x = p.x; x < p.x + p.w; x += 1) owner[p.y + p.h]![x] = index;
        p.h += 1;
        changed = true;
      }
    });
  }
  return { ...result, placed: placed.map((p) => ({ ...p, x: p.x / 2, w: p.w / 2 })), trailing: 0 };
}

/** Room the "N hidden" line takes under the grid when some widgets have no room. */
const HIDDEN_NOTE_PX = 26;

/**
 * Packs for the page's box. When widgets have no room, it packs again with
 * room for the "N hidden" line, so the line never sits on a card. (Less room
 * never shows more widgets, so the second pack still hides some.)
 */
export function packForBox(items: readonly ProjectWidgetItem[], width: number, height: number): { result: PackResult; metrics: GridMetrics } {
  const metrics = projectGridMetrics(width, height);
  const full = packProjectWidgets(items, metrics);
  if (full.hidden.length === 0) return { result: full, metrics };
  const tighter = projectGridMetrics(width, Math.max(1, height - HIDDEN_NOTE_PX));
  return { result: packProjectWidgets(items, tighter), metrics: tighter };
}
