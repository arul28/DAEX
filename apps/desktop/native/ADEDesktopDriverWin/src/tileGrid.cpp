#include "tileGrid.h"

#include "capture.h"

#include <algorithm>
#include <cstring>

namespace ade {

uint32_t hashTile(const Frame& frame, int col, int row) {
  constexpr uint32_t prime = 0x01000193u;
  uint32_t h = 0x811c9dc5u;
  const int x0 = col * kTileSize, x1 = std::min(frame.width, x0 + kTileSize);
  const int y0 = row * kTileSize, y1 = std::min(frame.height, y0 + kTileSize);
  for (int y = y0; y < y1; ++y) {
    const uint8_t* line = frame.bgra.data() + (static_cast<size_t>(y) * frame.width + x0) * 4;
    for (int x = x0; x < x1; ++x, line += 4) {
      uint32_t px;
      std::memcpy(&px, line, 4);
      h = (h ^ (px & 0x00ffffffu)) * prime;
    }
  }
  return h;
}

int TileGrid::update(const Frame& frame, const std::vector<RECT>* dirty) {
  if (frame.empty()) return 0;
  ++updatesSinceReport;
  const int nextCols = (frame.width + kTileSize - 1) / kTileSize;
  const int nextRows = (frame.height + kTileSize - 1) / kTileSize;
  if (frame.width != width || frame.height != height || hashes.empty()) {
    width = frame.width;
    height = frame.height;
    cols = nextCols;
    rows = nextRows;
    hashes.assign(static_cast<size_t>(cols) * rows, 0);
    for (int row = 0; row < rows; ++row)
      for (int col = 0; col < cols; ++col) hashes[static_cast<size_t>(row) * cols + col] = hashTile(frame, col, row);
    unreported = cols * rows;
    ++frameSeq;
    return cols * rows;
  }
  std::vector<uint8_t> touched;
  if (dirty) {
    touched.assign(hashes.size(), 0);
    for (const auto& r : *dirty) {
      const int c0 = std::max(0, static_cast<int>(r.left) / kTileSize);
      const int r0 = std::max(0, static_cast<int>(r.top) / kTileSize);
      const int c1 = std::min(cols, (static_cast<int>(r.right) + kTileSize - 1) / kTileSize);
      const int r1 = std::min(rows, (static_cast<int>(r.bottom) + kTileSize - 1) / kTileSize);
      for (int row = r0; row < r1; ++row)
        for (int col = c0; col < c1; ++col) touched[static_cast<size_t>(row) * cols + col] = 1;
    }
  }
  int changed = 0;
  for (int row = 0; row < rows; ++row) {
    for (int col = 0; col < cols; ++col) {
      const size_t index = static_cast<size_t>(row) * cols + col;
      if (dirty && !touched[index]) continue;
      const uint32_t h = hashTile(frame, col, row);
      if (h != hashes[index]) {
        hashes[index] = h;
        ++changed;
      }
    }
  }
  unreported = std::min(cols * rows, unreported + changed);
  if (changed > 0) ++frameSeq;
  return changed;
}

std::string TileGrid::base64() const {
  static const char* alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::vector<uint8_t> bytes(hashes.size() * 4);
  for (size_t i = 0; i < hashes.size(); ++i) {
    const uint32_t h = hashes[i];
    bytes[i * 4] = static_cast<uint8_t>(h);
    bytes[i * 4 + 1] = static_cast<uint8_t>(h >> 8);
    bytes[i * 4 + 2] = static_cast<uint8_t>(h >> 16);
    bytes[i * 4 + 3] = static_cast<uint8_t>(h >> 24);
  }
  std::string out;
  out.reserve((bytes.size() + 2) / 3 * 4);
  for (size_t i = 0; i < bytes.size(); i += 3) {
    const uint32_t n = (static_cast<uint32_t>(bytes[i]) << 16) |
                       (i + 1 < bytes.size() ? static_cast<uint32_t>(bytes[i + 1]) << 8 : 0) |
                       (i + 2 < bytes.size() ? static_cast<uint32_t>(bytes[i + 2]) : 0);
    out += alphabet[(n >> 18) & 63];
    out += alphabet[(n >> 12) & 63];
    out += i + 1 < bytes.size() ? alphabet[(n >> 6) & 63] : '=';
    out += i + 2 < bytes.size() ? alphabet[n & 63] : '=';
  }
  return out;
}

}  // namespace ade
