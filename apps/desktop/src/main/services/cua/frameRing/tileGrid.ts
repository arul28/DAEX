/**
 * 64×64 tile hashing and the bitset helpers the frame ring is built from.
 *
 * The hash is the one every driver uses: 32-bit FNV-1a over each pixel word
 * with the alpha byte masked off, row by row inside the tile. Exact, so a
 * one-pixel caret flips its tile; cheap, so a 4K frame hashes in a few ms.
 */

import { CUA_FRAME_TILE_SIZE, type CuaFrameRect } from "../../../../shared/types/cuaFrameRing";

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

export type TileGridShape = { width: number; height: number; cols: number; rows: number; tileSize: number };

export function tileGridShape(width: number, height: number, tileSize = CUA_FRAME_TILE_SIZE): TileGridShape {
  const w = Math.max(0, Math.floor(width));
  const h = Math.max(0, Math.floor(height));
  return { width: w, height: h, cols: Math.ceil(w / tileSize), rows: Math.ceil(h / tileSize), tileSize };
}

/**
 * Hashes a 32-bit-per-pixel frame (BGRA or RGBA, top-down) into row-major
 * tile hashes. `stride` is bytes per row and defaults to `width * 4`.
 */
export function computeTileHashes(
  pixels: Uint8Array,
  width: number,
  height: number,
  stride = width * 4,
  tileSize = CUA_FRAME_TILE_SIZE,
): Uint32Array {
  const shape = tileGridShape(width, height, tileSize);
  if (stride < shape.width * 4 || pixels.byteLength < stride * Math.max(0, shape.height - 1) + shape.width * 4) {
    throw new RangeError("frame buffer is smaller than its size");
  }
  const out = new Uint32Array(shape.cols * shape.rows).fill(FNV_OFFSET);
  // Every supported host is little-endian, so an aligned buffer is read as
  // words directly; an unaligned one goes through a DataView.
  const aligned = pixels.byteOffset % 4 === 0 && stride % 4 === 0;
  const words = aligned ? new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength >>> 2) : null;
  const view = aligned ? null : new DataView(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  const rowWords = stride >>> 2;
  for (let y = 0; y < shape.height; y += 1) {
    const rowBase = (y / tileSize | 0) * shape.cols;
    for (let col = 0; col < shape.cols; col += 1) {
      const x0 = col * tileSize;
      const x1 = Math.min(shape.width, x0 + tileSize);
      let h = out[rowBase + col]!;
      if (words) {
        const base = y * rowWords;
        for (let x = x0; x < x1; x += 1) h = Math.imul(h ^ (words[base + x]! & 0x00ffffff), FNV_PRIME);
      } else {
        const base = y * stride;
        for (let x = x0; x < x1; x += 1) h = Math.imul(h ^ (view!.getUint32(base + x * 4, true) & 0x00ffffff), FNV_PRIME);
      }
      out[rowBase + col] = h >>> 0;
    }
  }
  return out;
}

/** A bitset sized for `count` tiles. */
export function newTileBits(count: number): Uint32Array {
  return new Uint32Array(Math.ceil(count / 32));
}

export function setTileBit(bits: Uint32Array, index: number): void {
  bits[index >>> 5]! |= 1 << (index & 31);
}

export function hasTileBit(bits: Uint32Array, index: number): boolean {
  return (bits[index >>> 5]! & (1 << (index & 31))) !== 0;
}

export function countTileBits(bits: Uint32Array): number {
  let total = 0;
  for (let i = 0; i < bits.length; i += 1) {
    let v = bits[i]! - ((bits[i]! >>> 1) & 0x55555555);
    v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
    total += Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
  }
  return total;
}

export function forEachTileBit(bits: Uint32Array, visit: (index: number) => void): void {
  for (let word = 0; word < bits.length; word += 1) {
    let v = bits[word]!;
    while (v !== 0) {
      const low = v & -v;
      visit(word * 32 + (31 - Math.clz32(low)));
      v ^= low;
    }
  }
}

/** The tiles whose hash differs, as a bitset, and their count. */
export function diffTileHashes(previous: Uint32Array, next: Uint32Array): { bits: Uint32Array; count: number } {
  const bits = newTileBits(next.length);
  let count = 0;
  for (let i = 0; i < next.length; i += 1) {
    if (previous[i] !== next[i]) {
      setTileBit(bits, i);
      count += 1;
    }
  }
  return { bits, count };
}

/** Every tile a rectangle touches, as a bitset. */
export function rectTileBits(rect: CuaFrameRect, shape: TileGridShape): Uint32Array {
  const bits = newTileBits(shape.cols * shape.rows);
  const x0 = Math.max(0, Math.floor(rect.x / shape.tileSize));
  const y0 = Math.max(0, Math.floor(rect.y / shape.tileSize));
  const x1 = Math.min(shape.cols, Math.ceil((rect.x + rect.width) / shape.tileSize));
  const y1 = Math.min(shape.rows, Math.ceil((rect.y + rect.height) / shape.tileSize));
  for (let row = y0; row < y1; row += 1) {
    for (let col = x0; col < x1; col += 1) setTileBit(bits, row * shape.cols + col);
  }
  return bits;
}

function tileRect(col: number, row: number, spanCols: number, spanRows: number, shape: TileGridShape): CuaFrameRect {
  const x = col * shape.tileSize;
  const y = row * shape.tileSize;
  return {
    x,
    y,
    width: Math.min(shape.width, x + spanCols * shape.tileSize) - x,
    height: Math.min(shape.height, y + spanRows * shape.tileSize) - y,
  };
}

export type TileCluster = { rect: CuaFrameRect; tiles: number[] };

/**
 * Groups set tiles into 4-connected clusters, largest first. Each cluster's
 * rectangle is its bounding box in frame pixels.
 */
export function tileClusters(bits: Uint32Array, shape: TileGridShape): TileCluster[] {
  const seen = newTileBits(shape.cols * shape.rows);
  const clusters: TileCluster[] = [];
  forEachTileBit(bits, (start) => {
    if (hasTileBit(seen, start)) return;
    const tiles: number[] = [];
    const stack = [start];
    setTileBit(seen, start);
    let minCol = Infinity, minRow = Infinity, maxCol = -1, maxRow = -1;
    while (stack.length) {
      const index = stack.pop()!;
      tiles.push(index);
      const col = index % shape.cols;
      const row = (index / shape.cols) | 0;
      minCol = Math.min(minCol, col); maxCol = Math.max(maxCol, col);
      minRow = Math.min(minRow, row); maxRow = Math.max(maxRow, row);
      const neighbours = [
        col > 0 ? index - 1 : -1,
        col < shape.cols - 1 ? index + 1 : -1,
        row > 0 ? index - shape.cols : -1,
        row < shape.rows - 1 ? index + shape.cols : -1,
      ];
      for (const next of neighbours) {
        if (next < 0 || !hasTileBit(bits, next) || hasTileBit(seen, next)) continue;
        setTileBit(seen, next);
        stack.push(next);
      }
    }
    clusters.push({ rect: tileRect(minCol, minRow, maxCol - minCol + 1, maxRow - minRow + 1, shape), tiles });
  });
  return clusters.sort((a, b) => b.tiles.length - a.tiles.length);
}

/**
 * Set tiles as at most `limit` rectangles: one per cluster, and the smallest
 * clusters folded into one bounding box when there are more.
 */
export function tileBitsToRects(bits: Uint32Array, shape: TileGridShape, limit = 16): CuaFrameRect[] {
  const rects = tileClusters(bits, shape).map((cluster) => cluster.rect);
  if (rects.length <= limit) return rects;
  const kept = rects.slice(0, limit - 1);
  const rest = rects.slice(limit - 1);
  const x0 = Math.min(...rest.map((r) => r.x));
  const y0 = Math.min(...rest.map((r) => r.y));
  const x1 = Math.max(...rest.map((r) => r.x + r.width));
  const y1 = Math.max(...rest.map((r) => r.y + r.height));
  kept.push({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
  return kept;
}

export function rectsIntersect(a: CuaFrameRect, b: CuaFrameRect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}
