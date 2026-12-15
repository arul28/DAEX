/**
 * Reads a native driver's `frame.sample` reply.
 *
 * Wire shape (Mac and Windows drivers alike):
 *   `{ capturedAtMs, width, height, changed, tileSize: 64, cols, rows,
 *      tiles?: base64(uint32 LE × cols·rows), dirtyRects?: [{x,y,width,height}],
 *      source, costMs }`
 *
 * A malformed reply is an idle sample, never a throw: a bad grid must not
 * read as "everything changed" and wake every watch.
 */

import {
  CUA_FRAME_SOURCES,
  CUA_FRAME_TILE_SIZE,
  type CuaFrameRect,
  type CuaFrameSample,
  type CuaFrameSource,
} from "../../../../shared/types/cuaFrameRing";
import { tileGridShape } from "./tileGrid";

const SOURCES: ReadonlySet<string> = new Set(CUA_FRAME_SOURCES);
const MAX_DIRTY_RECTS = 64;

const finite = (value: unknown): number | null =>
  (typeof value === "number" && Number.isFinite(value) ? value : null);

function readRects(value: unknown): CuaFrameRect[] | null {
  if (!Array.isArray(value)) return null;
  const rects: CuaFrameRect[] = [];
  for (const entry of value.slice(0, MAX_DIRTY_RECTS)) {
    if (!entry || typeof entry !== "object") continue;
    const r = entry as Record<string, unknown>;
    const x = finite(r.x), y = finite(r.y), width = finite(r.width), height = finite(r.height);
    if (x === null || y === null || width === null || height === null || width <= 0 || height <= 0) continue;
    rects.push({ x, y, width, height });
  }
  return rects;
}

export function decodeTileHashes(base64: string, count: number): Uint32Array | null {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.byteLength !== count * 4) return null;
  const out = new Uint32Array(count);
  for (let i = 0; i < count; i += 1) out[i] = bytes.readUInt32LE(i * 4);
  return out;
}

export function encodeTileHashes(tiles: Uint32Array): string {
  const bytes = Buffer.alloc(tiles.length * 4);
  for (let i = 0; i < tiles.length; i += 1) bytes.writeUInt32LE(tiles[i]!, i * 4);
  return bytes.toString("base64");
}

export function parseDriverFrameSample(reply: unknown, now: () => number = Date.now): CuaFrameSample | null {
  if (!reply || typeof reply !== "object") return null;
  const r = reply as Record<string, unknown>;
  // Busy elsewhere: read nothing, possibly before any grid existed (width 0).
  // Not null, which would pause the sampler.
  if (r.stale === true) {
    return { capturedAtMs: finite(r.capturedAtMs) ?? now(), width: 0, height: 0, changed: false, stale: true, costMs: finite(r.costMs) };
  }
  const width = finite(r.width);
  const height = finite(r.height);
  if (width === null || height === null || width <= 0 || height <= 0) return null;
  const capturedAtMs = finite(r.capturedAtMs) ?? now();
  const source = typeof r.source === "string" && SOURCES.has(r.source) ? r.source as CuaFrameSource : null;
  const costMs = finite(r.costMs);
  const dirtyRects = readRects(r.dirtyRects);
  const idle: CuaFrameSample = { capturedAtMs, width, height, changed: false, source, costMs, dirtyRects };
  if (r.changed !== true || typeof r.tiles !== "string") return idle;
  if ((finite(r.tileSize) ?? CUA_FRAME_TILE_SIZE) !== CUA_FRAME_TILE_SIZE) return idle;
  const shape = tileGridShape(width, height);
  const tiles = decodeTileHashes(r.tiles, shape.cols * shape.rows);
  if (!tiles) return idle;
  return { ...idle, changed: true, tiles };
}
