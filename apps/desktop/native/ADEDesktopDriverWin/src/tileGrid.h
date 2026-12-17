// 64x64 tile hashes for the always-on frame ring (`frame.sample`).
//
// The hash is the one every DAEX driver and the TypeScript ring share: 32-bit
// FNV-1a over each pixel word with the alpha byte masked off, row by row inside
// the tile. Exact, so a one-pixel caret flips its tile. A frame the capture API
// reports dirty rectangles for (DXGI) rehashes only the tiles they touch.

#pragma once

#include "common.h"

#include <cstdint>
#include <string>
#include <vector>

namespace ade {

struct Frame;

constexpr int kTileSize = 64;

struct TileGrid {
  int width = 0;
  int height = 0;
  int cols = 0;
  int rows = 0;
  std::vector<uint32_t> hashes;
  // Tile changes no `frame.sample` has reported yet. A screenshot or observe
  // also moves the grid, so a sample reports what changed since the last
  // sample, not since the last capture.
  int unreported = 0;
  // Grid updates since the last sample. Above zero, DXGI's rectangles for a
  // frame in between were spent elsewhere, so a sample's rectangles are partial.
  int updatesSinceReport = 0;
  // Monotonic per-lane sequence counter incremented only when a new whole-lane
  // frame changes at least one tile (or initializes/resizes the grid).
  uint64_t frameSeq = 0;

  void markReported() {
    unreported = 0;
    updatesSinceReport = 0;
  }
  bool empty() const { return hashes.empty(); }
  void reset() { *this = {}; }
  // Rehashes `frame`. With `dirty` (the capture API's rectangles since the
  // frame this grid last saw, in frame pixels), only the tiles they touch;
  // without it, or on a resize, every tile. Returns how many tiles changed
  // (every tile on a resize or the first frame).
  int update(const Frame& frame, const std::vector<RECT>* dirty);
  // Little-endian uint32 hashes, base64: the `tiles` field of `frame.sample`.
  std::string base64() const;
};

uint32_t hashTile(const Frame& frame, int col, int row);

}  // namespace ade
