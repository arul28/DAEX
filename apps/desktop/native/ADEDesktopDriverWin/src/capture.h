// Frame capture and still images.
//
// Two sources, one frame type:
//
// * the whole desktop of this session (Mode A, the private screen): DXGI
//   duplication or Windows.Graphics.Capture for stills, backed by GDI
//   `BitBlt` from the screen DC: about 25 ms for 1280x800 in a child
//   session, and the one source that keeps working when the session's host
//   window is hidden.
// * one window (Mode B, the shared desktop): `PrintWindow` with
//   `PW_RENDERFULLCONTENT`, which draws a window that sits off every monitor.
//   About 22-32 ms per frame.
//
// Frames are top-down BGRA.

#pragma once

#include "common.h"
#include "tileGrid.h"

#include <cstdint>
#include <future>
#include <memory>
#include <string>
#include <vector>

namespace ade {

struct Frame {
  int width = 0;
  int height = 0;
  std::vector<uint8_t> bgra;  // width * height * 4, top-down
  bool empty() const { return width <= 0 || height <= 0 || bgra.empty(); }
  void resize(int w, int h) {
    width = w;
    height = h;
    bgra.assign(static_cast<size_t>(w) * h * 4, 0);
  }
  // Resizes storage without zero-filling existing bytes when callers overwrite all pixels.
  void ensureSize(int w, int h) {
    width = w;
    height = h;
    bgra.resize(static_cast<size_t>(w) * h * 4);
  }
};

// Copies BGRA bytes while forcing alpha to 255 in a single pass.
void copyBgraOpaque(uint8_t* dst, const uint8_t* src, size_t bytes);

// Reusable top-down 32bpp DIB section for GDI capture and cursor patches.
struct GdiSurface {
  HDC dc = nullptr;
  HBITMAP bmp = nullptr;
  HGDIOBJ old = nullptr;
  void* bits = nullptr;
  int width = 0;
  int height = 0;
  GdiSurface() = default;
  ~GdiSurface();
  GdiSurface(const GdiSurface&) = delete;
  GdiSurface& operator=(const GdiSurface&) = delete;
  bool ensure(HDC referenceDc, int w, int h);
  void reset();
};

// Captures a rectangle of this session's desktop. Returns an error text on
// failure (a locked console makes this fail with ERROR_INVALID_HANDLE).
bool captureScreenRect(const RECT& rect, Frame& out, bool drawCursor, std::string* error);

// Whether a capture error text is the locked console's ERROR_INVALID_HANDLE.
// Matched by the code the error text carries ("BitBlt failed (6): ..."), not
// by Windows' message, which is in the PC's display language.
inline bool isLockedConsoleCaptureError(const std::string& error) {
  return error.find(" failed (" + std::to_string(ERROR_INVALID_HANDLE) + ")") != std::string::npos;
}

// Captures one window, including one that sits off every monitor.
bool captureWindow(HWND hwnd, Frame& out, std::string* error);

// Copies `src` into `dst` at (x, y), clipped.
void blit(const Frame& src, Frame& dst, int x, int y);

class DesktopCapture;
// One per physical stream. DXGI may deliver a mouse update without pixels.
struct MonitorVideo {
  MonitorVideo();
  ~MonitorVideo();
  // Borrowed until the next read. Null on capture failure.
  const Frame* read(HMONITOR monitor, const RECT& area, bool cursor, std::string& error);
  const char* backendName() const;
  // The video consumer can accept either native or exact half resolution.
  bool allowHalfSize = false;
  bool gpu = false;
  bool unchanged = false;

 private:
  bool captureGdi(const RECT& area, bool cursor, std::string& error);
  bool cursorUnchangedFor(const RECT& area, bool refreshIcon);
  void drawCursor(const RECT& area, bool refreshIcon);
  void restoreUnderCursor();
  std::unique_ptr<DesktopCapture> desktop;
  std::future<std::unique_ptr<DesktopCapture>> warmup;
  Frame frame, underCursor;
  GdiSurface screenSurface;
  GdiSurface cursorSurface;
  std::vector<RECT> dirtyScratch;
  POINT cursorOrigin{};
  POINT lastCursorPos{};
  HCURSOR lastCursorHandle = nullptr;
  HCURSOR cachedCursor = nullptr;
  int cachedIconWidth = 0;
  int cachedIconHeight = 0;
  int cachedHotspotX = 0;
  int cachedHotspotY = 0;
  bool lastCursorInside = false;
  bool previousCursor = false;
  bool previousSeparatePointer = false;
};

// One per lane, serialized by the engine's operation lock. Media and maps
// don't advance this ring. An unchanged request still owns its output file.
//
// `latest` is the frame ring's newest frame: `frame.sample` keeps it current
// (DXGI answers "nothing drawn" with no readback), so a later observe or
// screenshot reuses it instead of waiting on a fresh capture.
struct StillCapture {
  StillCapture();
  ~StillCapture();
  Frame latest, next;
  HWND window = nullptr;
  std::string hash;
  std::vector<uint8_t> png;
  std::unique_ptr<DesktopCapture> desktop;
  // 64x64 tile hashes of the newest whole-lane frame (target == nullptr).
  TileGrid tiles;
  // What `tiles` changed by on the last accepted frame, and the capture API's
  // own dirty rectangles for `next` (DXGI dirty + move destinations) when
  // `nextDirtyValid`: relative to the duplicated frame before it.
  int changedTiles = 0;
  std::vector<RECT> nextDirty;
  bool nextDirtyValid = false;
  void resetDesktop();

  // Only for the private session's entire desktop. A valid duplication
  // timeout can reuse latest without a GPU readback or a second hash.
  bool screen(const RECT& area, bool cursor, bool& reused, Json& metrics, std::string& error);
  bool save(HWND target, bool reused, const std::wstring& path, Json& metrics, std::string& error);
  // Takes `next` as the newest frame without encoding a PNG (frame.sample).
  // Returns whether the frame changed.
  bool adopt(HWND target, bool reused, Json& metrics);

 private:
  bool accept(HWND target, bool reused);
};

// Draws numbered boxes over a copy of the frame, for `observe --map`.
struct MapBox {
  RECT rect;  // in frame pixels
  int index;
};
bool saveElementMap(const Frame& frame, const std::vector<MapBox>& boxes, const std::wstring& path,
                    std::string* error);

// A cheap change detector for idle cuts: samples every 16th pixel.
uint64_t frameHash(const Frame& frame);

}  // namespace ade
