// From a clean scratch directory under ADEDesktopDriverWin in an x64 MSVC prompt:
// cl /std:c++20 /EHsc /DUNICODE /D_UNICODE ..\tests\frameTiles.cpp ..\src\tileGrid.cpp ..\src\capture.cpp ..\src\desktopCapture.cpp ..\src\common.cpp ..\src\json.cpp /link user32.lib gdi32.lib ole32.lib shell32.lib windowscodecs.lib uuid.lib
// Run frameTiles.exe. No desktop, window or input access is required.
#include "../src/capture.h"
#include "../src/tileGrid.h"

#include <objbase.h>
#include <algorithm>
#undef NDEBUG
#include <cassert>
#include <filesystem>

using namespace ade;

static void paint(Frame& frame, int x, int y, uint8_t value) {
  uint8_t* px = frame.bgra.data() + (static_cast<size_t>(y) * frame.width + x) * 4;
  px[0] = px[1] = px[2] = value;
}

int main() {
  // The hash every driver and the TypeScript ring share (frameRing.test.ts):
  // FNV-1a over pixel words with alpha masked off.
  Frame pair;
  pair.resize(2, 1);
  const uint8_t bytes[] = {1, 2, 3, 255, 4, 5, 6, 0};
  std::copy(std::begin(bytes), std::end(bytes), pair.bgra.begin());
  assert(hashTile(pair, 0, 0) == 0x651aa218u);

  // 130x70: 3x2 tiles, the right and bottom ones partial.
  Frame frame;
  frame.resize(130, 70);
  std::fill(frame.bgra.begin(), frame.bgra.end(), uint8_t{200});
  TileGrid grid;
  assert(grid.frameSeq == 0);
  assert(grid.update(frame, nullptr) == 6 && grid.cols == 3 && grid.rows == 2 && grid.frameSeq == 1);
  assert(grid.update(frame, nullptr) == 0 && grid.frameSeq == 1);

  // A one-pixel caret in the bottom-right edge tile flips exactly that tile.
  paint(frame, 129, 69, 0);
  assert(grid.update(frame, nullptr) == 1 && grid.frameSeq == 2);

  // With DXGI's rectangles, only the tiles they touch are rehashed: a change
  // outside them is not looked at (DXGI is the authority), one inside is.
  paint(frame, 10, 10, 1);
  paint(frame, 70, 10, 1);
  std::vector<RECT> dirty = {RECT{64, 0, 65, 1}};
  assert(grid.update(frame, &dirty) == 1 && grid.frameSeq == 3);
  assert(grid.update(frame, nullptr) == 1 && grid.frameSeq == 4);

  // A resize rehashes everything.
  Frame bigger;
  bigger.resize(200, 70);
  assert(grid.update(bigger, &dirty) == 8 && grid.frameSeq == 5);
  assert(grid.base64().size() == ((8 * 4 + 2) / 3) * 4);
  grid.reset();
  assert(grid.frameSeq == 0 && grid.empty());

  HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  assert(SUCCEEDED(hr));
  {
    // A sample adopts the frame without a PNG; the observe after it reuses
    // the same frame, fingerprint and all.
    StillCapture ring;
    Json sampled, observed, direct;
    std::string error;
    const auto dir = std::filesystem::path(L"tile-test-" + std::to_wstring(GetCurrentProcessId()));
    assert(std::filesystem::create_directory(dir));
    ring.next.resize(130, 70);
    std::fill(ring.next.bgra.begin(), ring.next.bgra.end(), uint8_t{90});
    assert(ring.adopt(nullptr, false, sampled) && ring.changedTiles == 6 && ring.png.empty());
    ring.next = ring.latest;
    assert(!ring.adopt(nullptr, false, sampled) && ring.changedTiles == 0);
    assert(ring.save(nullptr, true, dir / "a.png", observed, error));
    assert(observed["unchanged"].asBool() && !observed["frameHash"].str().empty());

    StillCapture other;
    other.next = ring.latest;
    assert(other.save(nullptr, false, dir / "b.png", direct, error));
    assert(direct["frameHash"].str() == observed["frameHash"].str());

    // A single-window still never moves the whole-lane tile grid.
    const uint64_t seqBeforeWindow = ring.tiles.frameSeq;
    ring.next.resize(40, 40);
    assert(ring.adopt(HWND_MESSAGE, false, sampled) && ring.changedTiles == 0 && ring.tiles.cols == 3 &&
           ring.tiles.frameSeq == seqBeforeWindow);

    // A screenshot between two samples moves the grid, but the change stays
    // unreported until a sample takes it: a watch never misses it.
    ring.tiles.markReported();
    ring.next.resize(130, 70);
    std::fill(ring.next.bgra.begin(), ring.next.bgra.end(), uint8_t{90});
    paint(ring.next, 5, 5, 7);
    assert(ring.save(nullptr, false, dir / "c.png", observed, error));
    assert(ring.tiles.unreported == 1 && ring.tiles.updatesSinceReport == 1);
    ring.next = ring.latest;
    assert(!ring.adopt(nullptr, false, sampled) && ring.tiles.unreported == 1);
    ring.tiles.markReported();
    assert(ring.tiles.unreported == 0 && ring.tiles.updatesSinceReport == 0);
    std::filesystem::remove_all(dir);
  }
  CoUninitialize();
}
