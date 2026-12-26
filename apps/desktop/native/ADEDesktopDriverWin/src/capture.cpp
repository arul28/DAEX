#include "capture.h"

#if defined(_M_X64) && !defined(_M_ARM64EC)
#include <emmintrin.h>
#endif
#include <wincodec.h>
#include <wrl/client.h>

#include <algorithm>
#include <cstdio>
#include <cstring>

using Microsoft::WRL::ComPtr;

namespace ade {

namespace {

std::string lastErrorText(const char* what) {
  DWORD err = GetLastError();
  wchar_t* msg = nullptr;
  FormatMessageW(FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, nullptr,
                 err, 0, reinterpret_cast<LPWSTR>(&msg), 0, nullptr);
  std::string text = std::string(what) + " failed (" + std::to_string(err) + ")";
  if (msg) {
    std::string m = narrow(msg);
    while (!m.empty() && (m.back() == '\n' || m.back() == '\r' || m.back() == ' ')) m.pop_back();
    text += ": " + m;
    LocalFree(msg);
  }
  return text;
}

void setOpaqueAlphaInPlace(uint8_t* data, size_t bytes) {
  size_t i = 0;
#if defined(_M_X64) && !defined(_M_ARM64EC)
  const __m128i alphaMask = _mm_set1_epi32(static_cast<int>(0xFF000000u));
  for (; i + 16 <= bytes; i += 16) {
    const __m128i px = _mm_loadu_si128(reinterpret_cast<const __m128i*>(data + i));
    _mm_storeu_si128(reinterpret_cast<__m128i*>(data + i), _mm_or_si128(px, alphaMask));
  }
#endif
  for (; i + 4 <= bytes; i += 4) data[i + 3] = 255;
}

// Reads a DIB section into a top-down BGRA frame.
bool readDib(HDC memDc, HBITMAP bitmap, int w, int h, Frame& out) {
  BITMAPINFO bi = {};
  bi.bmiHeader.biSize = sizeof(bi.bmiHeader);
  bi.bmiHeader.biWidth = w;
  bi.bmiHeader.biHeight = -h;  // top-down
  bi.bmiHeader.biPlanes = 1;
  bi.bmiHeader.biBitCount = 32;
  bi.bmiHeader.biCompression = BI_RGB;
  out.ensureSize(w, h);
  int lines = GetDIBits(memDc, bitmap, 0, h, out.bgra.data(), &bi, DIB_RGB_COLORS);
  if (lines != h) return false;
  // GDI leaves alpha at 0; the encoders and PNG want an opaque frame.
  setOpaqueAlphaInPlace(out.bgra.data(), out.bgra.size());
  return true;
}

void drawCursorInto(HDC memDc, const RECT& rect) {
  CURSORINFO ci = {sizeof(ci)};
  if (!GetCursorInfo(&ci) || !(ci.flags & CURSOR_SHOWING)) return;
  ICONINFO ii = {};
  if (!GetIconInfo(ci.hCursor, &ii)) return;
  int x = ci.ptScreenPos.x - static_cast<int>(ii.xHotspot) - rect.left;
  int y = ci.ptScreenPos.y - static_cast<int>(ii.yHotspot) - rect.top;
  DrawIconEx(memDc, x, y, ci.hCursor, 0, 0, 0, nullptr, DI_NORMAL);
  if (ii.hbmMask) DeleteObject(ii.hbmMask);
  if (ii.hbmColor) DeleteObject(ii.hbmColor);
}

bool captureScreenRectWithSurface(GdiSurface& surface, const RECT& rect, Frame& out, bool drawCursor,
                                  bool setOpaqueAlpha, std::string* error) {
  const int w = rect.right - rect.left;
  const int h = rect.bottom - rect.top;
  if (w <= 0 || h <= 0) {
    if (error) *error = "empty capture rectangle";
    return false;
  }
  HDC screen = GetDC(nullptr);
  if (!screen) {
    if (error) *error = lastErrorText("GetDC");
    return false;
  }
  if (!surface.ensure(screen, w, h)) {
    if (error) *error = lastErrorText("CreateDIBSection");
    ReleaseDC(nullptr, screen);
    return false;
  }
  bool ok = BitBlt(surface.dc, 0, 0, w, h, screen, rect.left, rect.top, SRCCOPY) != FALSE;
  if (!ok && error) *error = lastErrorText("BitBlt");
  if (ok && drawCursor) drawCursorInto(surface.dc, rect);
  if (ok) {
    GdiFlush();
    out.ensureSize(w, h);
    if (setOpaqueAlpha) {
      copyBgraOpaque(out.bgra.data(), static_cast<const uint8_t*>(surface.bits), out.bgra.size());
    } else {
      std::memcpy(out.bgra.data(), surface.bits, out.bgra.size());
    }
  }
  ReleaseDC(nullptr, screen);
  return ok;
}

}  // namespace

void copyBgraOpaque(uint8_t* dst, const uint8_t* src, size_t bytes) {
  size_t i = 0;
#if defined(_M_X64) && !defined(_M_ARM64EC)
  const __m128i alphaMask = _mm_set1_epi32(static_cast<int>(0xFF000000u));
  for (; i + 16 <= bytes; i += 16) {
    const __m128i px = _mm_loadu_si128(reinterpret_cast<const __m128i*>(src + i));
    _mm_storeu_si128(reinterpret_cast<__m128i*>(dst + i), _mm_or_si128(px, alphaMask));
  }
#endif
  for (; i + 4 <= bytes; i += 4) {
    dst[i] = src[i];
    dst[i + 1] = src[i + 1];
    dst[i + 2] = src[i + 2];
    dst[i + 3] = 255;
  }
}

GdiSurface::~GdiSurface() { reset(); }

void GdiSurface::reset() {
  if (dc && old) SelectObject(dc, old);
  if (bmp) DeleteObject(bmp);
  if (dc) DeleteDC(dc);
  dc = nullptr;
  bmp = nullptr;
  old = nullptr;
  bits = nullptr;
  width = 0;
  height = 0;
}

bool GdiSurface::ensure(HDC referenceDc, int w, int h) {
  if (w <= 0 || h <= 0) return false;
  if (dc && bmp && bits && width == w && height == h) return true;
  reset();
  dc = CreateCompatibleDC(referenceDc);
  if (!dc) return false;
  BITMAPINFO bi = {};
  bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bi.bmiHeader.biWidth = w;
  bi.bmiHeader.biHeight = -h;  // top-down 32bpp BGRA
  bi.bmiHeader.biPlanes = 1;
  bi.bmiHeader.biBitCount = 32;
  bi.bmiHeader.biCompression = BI_RGB;
  bmp = CreateDIBSection(dc, &bi, DIB_RGB_COLORS, &bits, nullptr, 0);
  if (!bmp || !bits) {
    reset();
    return false;
  }
  old = SelectObject(dc, bmp);
  if (!old) {
    reset();
    return false;
  }
  width = w;
  height = h;
  return true;
}

bool MonitorVideo::captureGdi(const RECT& area, bool cursor, std::string& error) {
  return captureScreenRectWithSurface(screenSurface, area, frame, cursor, false, &error);
}

void MonitorVideo::restoreUnderCursor() {
  if (!underCursor.empty()) {
    blit(underCursor, frame, cursorOrigin.x, cursorOrigin.y);
    underCursor.bgra.clear();
  }
  lastCursorInside = false;
}

bool MonitorVideo::cursorUnchangedFor(const RECT& area, bool refreshIcon) {
  if (refreshIcon) return false;
  CURSORINFO cursor = {sizeof(cursor)};
  if (!GetCursorInfo(&cursor) || !(cursor.flags & CURSOR_SHOWING)) return !lastCursorInside;
  if (cursor.hCursor != lastCursorHandle) return false;
  if (lastCursorInside) {
    return cursor.ptScreenPos.x == lastCursorPos.x && cursor.ptScreenPos.y == lastCursorPos.y;
  }
  if (cursor.hCursor != cachedCursor || cachedIconWidth <= 0 || cachedIconHeight <= 0) return false;
  const int x = cursor.ptScreenPos.x - cachedHotspotX;
  const int y = cursor.ptScreenPos.y - cachedHotspotY;
  RECT bounds{x, y, x + cachedIconWidth, y + cachedIconHeight}, patch{};
  return !IntersectRect(&patch, &bounds, &area);
}

// DXGI usually supplies the hardware cursor separately. Only send its
// clipped patch through GDI, never the whole duplicated desktop.
void MonitorVideo::drawCursor(const RECT& area, bool refreshIcon) {
  CURSORINFO cursor = {sizeof(cursor)};
  if (!GetCursorInfo(&cursor) || !(cursor.flags & CURSOR_SHOWING)) {
    lastCursorInside = false;
    lastCursorHandle = nullptr;
    return;
  }
  if (refreshIcon || cursor.hCursor != cachedCursor || cachedIconWidth <= 0 || cachedIconHeight <= 0) {
    ICONINFO icon = {};
    if (!GetIconInfo(cursor.hCursor, &icon)) {
      cachedCursor = nullptr;
      cachedIconWidth = 0;
      cachedIconHeight = 0;
      lastCursorInside = false;
      return;
    }
    BITMAP size = {};
    const bool gotBitmap = GetObjectW(icon.hbmColor ? icon.hbmColor : icon.hbmMask, sizeof(size), &size) != 0;
    const int iconHeight = icon.hbmColor ? size.bmHeight : size.bmHeight / 2;
    if (icon.hbmColor) DeleteObject(icon.hbmColor);
    if (icon.hbmMask) DeleteObject(icon.hbmMask);
    if (!gotBitmap || size.bmWidth <= 0 || iconHeight <= 0) {
      cachedCursor = nullptr;
      cachedIconWidth = 0;
      cachedIconHeight = 0;
      lastCursorInside = false;
      return;
    }
    cachedCursor = cursor.hCursor;
    cachedIconWidth = size.bmWidth;
    cachedIconHeight = iconHeight;
    cachedHotspotX = static_cast<int>(icon.xHotspot);
    cachedHotspotY = static_cast<int>(icon.yHotspot);
  }
  // Screen positions and icon metadata are always in native monitor pixels.
  // Clip and save the patch in the delivered frame's coordinates.
  const int width = area.right - area.left, height = area.bottom - area.top;
  const int x = MulDiv(cursor.ptScreenPos.x - area.left - cachedHotspotX, frame.width, width);
  const int y = MulDiv(cursor.ptScreenPos.y - area.top - cachedHotspotY, frame.height, height);
  const int iconW = std::max(1, MulDiv(cachedIconWidth, frame.width, width));
  const int iconH = std::max(1, MulDiv(cachedIconHeight, frame.height, height));
  RECT bounds{x, y, x + iconW, y + iconH}, patch{}, surface{0, 0, frame.width, frame.height};
  lastCursorPos = cursor.ptScreenPos;
  lastCursorHandle = cursor.hCursor;
  if (!IntersectRect(&patch, &bounds, &surface)) {
    lastCursorInside = false;
    return;
  }
  const int w = patch.right - patch.left, h = patch.bottom - patch.top;
  const int dibW = std::max(std::max(w, 64), cursorSurface.width);
  const int dibH = std::max(std::max(h, 64), cursorSurface.height);
  if (!cursorSurface.ensure(nullptr, dibW, dibH)) {
    lastCursorInside = false;
    return;
  }
  const size_t dibStride = static_cast<size_t>(cursorSurface.width) * 4;
  const size_t patchBytes = static_cast<size_t>(w) * 4;
  auto transfer = [&](bool readBack) {
    for (int row = 0; row < h; ++row) {
      auto* pixel = frame.bgra.data() + (static_cast<size_t>(patch.top + row) * frame.width
                                         + patch.left) * 4;
      auto* line = static_cast<uint8_t*>(cursorSurface.bits) + static_cast<size_t>(row) * dibStride;
      if (readBack) {
        std::memcpy(underCursor.bgra.data() + static_cast<size_t>(row) * patchBytes, pixel, patchBytes);
        std::memcpy(pixel, line, patchBytes);
      } else {
        std::memcpy(line, pixel, patchBytes);
      }
    }
  };
  transfer(false);
  if (DrawIconEx(cursorSurface.dc, x - patch.left, y - patch.top, cursor.hCursor, iconW, iconH,
                 0, nullptr, DI_NORMAL) && GdiFlush()) {
    cursorOrigin = {patch.left, patch.top};
    underCursor.ensureSize(w, h);
    transfer(true);
    lastCursorInside = true;
  } else {
    cachedCursor = nullptr;
    lastCursorInside = false;
  }
}

bool captureScreenRect(const RECT& rect, Frame& out, bool drawCursor, std::string* error) {
  thread_local GdiSurface surface;
  return captureScreenRectWithSurface(surface, rect, out, drawCursor, true, error);
}

bool captureWindow(HWND hwnd, Frame& out, std::string* error) {
  RECT r;
  if (!GetWindowRect(hwnd, &r)) {
    if (error) *error = lastErrorText("GetWindowRect");
    return false;
  }
  int w = r.right - r.left;
  int h = r.bottom - r.top;
  if (w <= 0 || h <= 0) {
    if (error) *error = "the window has no size";
    return false;
  }
  HDC screen = GetDC(nullptr);
  HDC mem = CreateCompatibleDC(screen);
  HBITMAP bmp = CreateCompatibleBitmap(screen, w, h);
  HGDIOBJ old = SelectObject(mem, bmp);
  // PW_RENDERFULLCONTENT (2) draws DirectComposition content as well, which
  // is what makes a modern (UWP, Chromium, WinUI) window come out non-black.
  bool ok = PrintWindow(hwnd, mem, 2) != FALSE;
  if (!ok && error) *error = lastErrorText("PrintWindow");
  SelectObject(mem, old);
  if (ok) {
    ok = readDib(mem, bmp, w, h, out);
    if (!ok && error) *error = "GetDIBits returned a short frame";
  }
  DeleteObject(bmp);
  DeleteDC(mem);
  ReleaseDC(nullptr, screen);
  return ok;
}

void blit(const Frame& src, Frame& dst, int x, int y) {
  int x0 = std::max(0, x);
  int y0 = std::max(0, y);
  int x1 = std::min(dst.width, x + src.width);
  int y1 = std::min(dst.height, y + src.height);
  if (x1 <= x0 || y1 <= y0) return;
  for (int row = y0; row < y1; ++row) {
    const uint8_t* s = src.bgra.data() + (static_cast<size_t>(row - y) * src.width + (x0 - x)) * 4;
    uint8_t* d = dst.bgra.data() + (static_cast<size_t>(row) * dst.width + x0) * 4;
    std::memcpy(d, s, static_cast<size_t>(x1 - x0) * 4);
  }
}

static bool encodePng(const Frame& frame, std::vector<uint8_t>& png, std::string* error) {
  if (frame.empty()) {
    if (error) *error = "no frame to save";
    return false;
  }
  ComPtr<IWICImagingFactory> factory;
  HRESULT hr = CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory));
  ComPtr<IStream> stream;
  ComPtr<IWICBitmapEncoder> encoder;
  ComPtr<IWICBitmapFrameEncode> frameEncode;
  if (SUCCEEDED(hr)) hr = CreateStreamOnHGlobal(nullptr, TRUE, &stream);
  if (SUCCEEDED(hr)) hr = factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, &encoder);
  if (SUCCEEDED(hr)) hr = encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache);
  if (SUCCEEDED(hr)) hr = encoder->CreateNewFrame(&frameEncode, nullptr);
  if (SUCCEEDED(hr)) hr = frameEncode->Initialize(nullptr);
  if (SUCCEEDED(hr)) hr = frameEncode->SetSize(frame.width, frame.height);
  WICPixelFormatGUID format = GUID_WICPixelFormat32bppBGRA;
  if (SUCCEEDED(hr)) hr = frameEncode->SetPixelFormat(&format);
  if (SUCCEEDED(hr)) {
    hr = frameEncode->WritePixels(frame.height, frame.width * 4, static_cast<UINT>(frame.bgra.size()),
                                  const_cast<BYTE*>(frame.bgra.data()));
  }
  if (SUCCEEDED(hr)) hr = frameEncode->Commit();
  if (SUCCEEDED(hr)) hr = encoder->Commit();
  STATSTG stat = {};
  if (SUCCEEDED(hr)) hr = stream->Stat(&stat, STATFLAG_NONAME);
  if (SUCCEEDED(hr)) hr = stream->Seek({}, STREAM_SEEK_SET, nullptr);
  if (SUCCEEDED(hr)) {
    if (stat.cbSize.HighPart || !stat.cbSize.LowPart) hr = E_FAIL;
    else {
      png.resize(stat.cbSize.LowPart);
      if (stream->Read(png.data(), stat.cbSize.LowPart, nullptr) != S_OK) hr = E_FAIL;
    }
  }
  if (FAILED(hr)) {
    png.clear();
    if (error) *error = "PNG write failed (hr=" + std::to_string(static_cast<long>(hr)) + ")";
    return false;
  }
  return true;
}

static bool writePng(const std::vector<uint8_t>& png, const std::wstring& path, std::string* error) {
  HANDLE file = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) {
    if (error) *error = lastErrorText("PNG open");
    return false;
  }
  DWORD written = 0;
  bool ok = WriteFile(file, png.data(), static_cast<DWORD>(png.size()), &written, nullptr) && written == png.size();
  if (!ok && error) *error = lastErrorText("PNG write");
  CloseHandle(file);
  return ok;
}

// Recording samples for idle cuts. Still images need a fingerprint that
// includes even a one-pixel caret. Interleave four independent FNV chains.
static std::string fingerprint(const Frame& frame) {
  constexpr uint64_t prime = 1099511628211ULL;
  uint64_t h[4] = {14695981039346656037ULL, static_cast<uint64_t>(frame.width),
                   static_cast<uint64_t>(frame.height), 0};
  const auto* bytes = frame.bgra.data();
  size_t i = 0;
  for (; i + sizeof(h) <= frame.bgra.size(); i += sizeof(h)) {
    uint64_t words[4];
    std::memcpy(words, bytes + i, sizeof(words));
    for (int j = 0; j < 4; ++j) h[j] = (h[j] ^ words[j]) * prime;
  }
  uint64_t result = h[0];
  for (int j = 1; j < 4; ++j) result = (result ^ h[j]) * prime;
  for (; i < frame.bgra.size(); ++i) result = (result ^ bytes[i]) * prime;
  char hex[17];
  std::snprintf(hex, sizeof(hex), "%016llx", result);
  return hex;
}

// Never trust a hash collision for identity. Compare first so unchanged
// fallback frames need only a memcmp, and hash just the changed frames.
bool StillCapture::accept(HWND target, bool reused) {
  changedTiles = 0;
  const bool changed = !reused && (target != window || next.width != latest.width ||
                                   next.height != latest.height || next.bgra != latest.bgra);
  if (!changed) return false;
  // DXGI's rectangles describe this frame against the one before it, which
  // is `latest` only when that was a whole-lane frame too.
  const bool hint = nextDirtyValid && !target && !window && !tiles.empty();
  std::swap(latest, next);
  window = target;
  hash.clear();
  png.clear();
  if (!target) changedTiles = tiles.update(latest, hint ? &nextDirty : nullptr);
  nextDirtyValid = false;
  return true;
}

bool StillCapture::adopt(HWND target, bool reused, Json& metrics) {
  const int64_t start = nowMs();
  const bool changed = accept(target, reused);
  metrics["hashMs"] = nowMs() - start;
  return changed;
}

bool StillCapture::save(HWND target, bool reused, const std::wstring& path, Json& metrics, std::string& error) {
  int64_t start = nowMs();
  const bool changed = accept(target, reused);
  if (hash.empty() && !latest.empty()) hash = fingerprint(latest);
  metrics["hashMs"] = nowMs() - start;
  metrics["frameHash"] = hash;
  metrics["frameChanged"] = changed;
  metrics["unchanged"] = !changed;
  start = nowMs();
  if (png.empty() && !encodePng(latest, png, &error)) return false;
  metrics["encodeMs"] = nowMs() - start;
  return writePng(png, path, &error);
}

bool saveElementMap(const Frame& frame, const std::vector<MapBox>& boxes, const std::wstring& path,
                    std::string* error) {
  if (frame.empty()) {
    if (error) *error = "no frame for the element map";
    return false;
  }
  // Draw with GDI onto a DIB copy of the frame.
  BITMAPINFO bi = {};
  bi.bmiHeader.biSize = sizeof(bi.bmiHeader);
  bi.bmiHeader.biWidth = frame.width;
  bi.bmiHeader.biHeight = -frame.height;
  bi.bmiHeader.biPlanes = 1;
  bi.bmiHeader.biBitCount = 32;
  bi.bmiHeader.biCompression = BI_RGB;
  void* bits = nullptr;
  HDC screen = GetDC(nullptr);
  HDC mem = CreateCompatibleDC(screen);
  HBITMAP dib = CreateDIBSection(mem, &bi, DIB_RGB_COLORS, &bits, nullptr, 0);
  ReleaseDC(nullptr, screen);
  if (!dib || !bits) {
    DeleteDC(mem);
    if (error) *error = "CreateDIBSection failed";
    return false;
  }
  std::memcpy(bits, frame.bgra.data(), frame.bgra.size());
  HGDIOBJ oldBmp = SelectObject(mem, dib);
  HPEN pen = CreatePen(PS_SOLID, 2, RGB(255, 45, 85));
  HGDIOBJ oldPen = SelectObject(mem, pen);
  HGDIOBJ oldBrush = SelectObject(mem, GetStockObject(NULL_BRUSH));
  HFONT font = CreateFontW(16, 0, 0, 0, FW_BOLD, 0, 0, 0, DEFAULT_CHARSET, 0, 0, CLEARTYPE_QUALITY, 0, L"Segoe UI");
  HGDIOBJ oldFont = SelectObject(mem, font);
  SetBkMode(mem, OPAQUE);
  SetBkColor(mem, RGB(255, 45, 85));
  SetTextColor(mem, RGB(255, 255, 255));
  for (const auto& box : boxes) {
    Rectangle(mem, box.rect.left, box.rect.top, box.rect.right, box.rect.bottom);
    std::wstring label = std::to_wstring(box.index);
    TextOutW(mem, box.rect.left + 1, box.rect.top + 1, label.c_str(), static_cast<int>(label.size()));
  }
  SelectObject(mem, oldFont);
  SelectObject(mem, oldBrush);
  SelectObject(mem, oldPen);
  SelectObject(mem, oldBmp);
  DeleteObject(font);
  DeleteObject(pen);
  GdiFlush();
  Frame copy;
  copy.width = frame.width;
  copy.height = frame.height;
  copy.bgra.assign(static_cast<uint8_t*>(bits), static_cast<uint8_t*>(bits) + frame.bgra.size());
  for (size_t i = 3; i < copy.bgra.size(); i += 4) copy.bgra[i] = 255;
  DeleteObject(dib);
  DeleteDC(mem);
  std::vector<uint8_t> png;
  return encodePng(copy, png, error) && writePng(png, path, error);
}

uint64_t frameHash(const Frame& frame) {
  uint64_t h = 1469598103934665603ULL;
  const uint32_t* px = reinterpret_cast<const uint32_t*>(frame.bgra.data());
  size_t count = frame.bgra.size() / 4;
  for (size_t i = 0; i < count; i += 16) {
    h ^= px[i];
    h *= 1099511628211ULL;
  }
  return h;
}

}  // namespace ade
