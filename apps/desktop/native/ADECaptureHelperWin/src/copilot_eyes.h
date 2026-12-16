// What the co-pilot may know about the person's screen on Windows: its
// displays, a picture without DAEX's own drawings, and the control under one
// point. The macOS twin is ADENotchHelper/Copilot/CopilotEyes.swift.
#pragma once

#include <windows.h>
#include <objbase.h>
#include <objidl.h>
#include <oleauto.h>
#include <gdiplus.h>
#include <uiautomation.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cwchar>
#include <optional>
#include <string>
#include <vector>

#include "copilot_core.h"
#include "helper_io.h"

#pragma comment(lib, "uiautomationcore.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "oleaut32.lib")
#pragma comment(lib, "gdiplus.lib")

namespace copilot {

/* ───────────────────────────── events ───────────────────────────── */

inline void EmitOk(const std::string& id, const std::string& fields) {
  EmitRaw("{\"type\":\"result\",\"id\":\"" + JsonEscape(id) + "\",\"ok\":true" + (fields.empty() ? "" : "," + fields) + "}\n");
}
inline void EmitFailed(const std::string& id, const std::string& code, const std::string& fields = "") {
  EmitRaw("{\"type\":\"result\",\"id\":\"" + JsonEscape(id) + "\",\"ok\":false,\"code\":\"" + code + "\"" + (fields.empty() ? "" : "," + fields) + "}\n");
}

/* ───────────────────────────── screens ───────────────────────────── */

struct Screen {
  HMONITOR monitor = nullptr;
  int64_t id = 0;
  RECT bounds{};
  bool main = false;
  double scale = 1;
};

inline std::vector<Screen> Screens() {
  std::vector<Screen> out;
  EnumDisplayMonitors(nullptr, nullptr, [](HMONITOR monitor, HDC, LPRECT, LPARAM param) -> BOOL {
    MONITORINFOEXW info{};
    info.cbSize = sizeof(info);
    if (!GetMonitorInfoW(monitor, &info)) return TRUE;
    Screen screen;
    screen.monitor = monitor;
    screen.bounds = info.rcMonitor;
    screen.main = (info.dwFlags & MONITORINFOF_PRIMARY) != 0;
    // "\\.\DISPLAY2" is 2: the number Windows shows the person.
    for (const wchar_t* c = info.szDevice; *c; ++c) {
      if (*c >= L'0' && *c <= L'9') screen.id = screen.id * 10 + (*c - L'0');
    }
    using DpiFor = HRESULT(WINAPI*)(HMONITOR, int, UINT*, UINT*);
    static const DpiFor dpi_for = [] {
      const HMODULE shcore = LoadLibraryW(L"shcore.dll");
      return shcore ? reinterpret_cast<DpiFor>(reinterpret_cast<void*>(GetProcAddress(shcore, "GetDpiForMonitor"))) : nullptr;
    }();
    UINT x = 96, y = 96;
    if (dpi_for && SUCCEEDED(dpi_for(monitor, 0, &x, &y))) screen.scale = x / 96.0;
    reinterpret_cast<std::vector<Screen>*>(param)->push_back(screen);
    return TRUE;
  }, reinterpret_cast<LPARAM>(&out));
  return out;
}

inline std::optional<Screen> ScreenAt(Point p) {
  std::optional<Screen> main;
  for (const Screen& s : Screens()) {
    if (p.x >= s.bounds.left && p.x < s.bounds.right && p.y >= s.bounds.top && p.y < s.bounds.bottom) return s;
    if (s.main) main = s;
  }
  return main;
}

inline bool OnScreen(Point p) { return MonitorFromPoint(POINT{p.x, p.y}, MONITOR_DEFAULTTONULL) != nullptr; }

/* ───────────────────────────── eyes ───────────────────────────── */

template <typename T>
class Com {
 public:
  Com() = default;
  ~Com() { if (p_) p_->Release(); }
  Com(const Com&) = delete;
  Com& operator=(const Com&) = delete;
  T** Out() { return &p_; }
  T* Get() const { return p_; }
  T* operator->() const { return p_; }
  explicit operator bool() const { return p_ != nullptr; }

 private:
  T* p_ = nullptr;
};

inline std::wstring TakeBstr(BSTR text) {
  if (!text) return std::wstring();
  std::wstring out(text, SysStringLen(text));
  SysFreeString(text);
  return out;
}

class Eyes {
 public:
  // True when the keyboard is in a password field.
  bool PasswordFocused() {
    Com<IUIAutomationElement> element;
    BOOL secret = FALSE;
    return Ready() && SUCCEEDED(uia_->GetFocusedElement(element.Out())) && element &&
           SUCCEEDED(element->get_CurrentIsPassword(&secret)) && secret;
  }

  std::string Inspect(std::optional<Point> at) {
    std::string fields = std::string("\"trusted\":") + (Ready() ? "true" : "false");
    if (!Ready()) return fields;
    Com<IUIAutomationElement> element;
    if (at) uia_->ElementFromPoint(POINT{at->x, at->y}, element.Out());
    else uia_->GetFocusedElement(element.Out());
    const HWND window = at ? WindowFromPoint(POINT{at->x, at->y}) : GetForegroundWindow();
    DWORD pid = 0;
    if (window) GetWindowThreadProcessId(window, &pid);
    fields += ",\"owner\":\"" + JsonEscape(Utf8From(ExeName(pid))) + "\"";
    fields += std::string(",\"secureInput\":") + (!at && PasswordFocused() ? "true" : "false");
    if (!element) return fields;
    CONTROLTYPEID type = 0;
    element->get_CurrentControlType(&type);
    BOOL secret = FALSE;
    element->get_CurrentIsPassword(&secret);
    BSTR aria = nullptr;
    element->get_CurrentAriaProperties(&aria);
    const bool multiline = TakeBstr(aria).find(L"multiline=true") != std::wstring::npos;
    fields += std::string(",\"role\":\"") + Role(type, multiline) + "\",\"subrole\":\"" + (secret ? "AXSecureTextField" : "") + "\"";
    // The name of a field is its label, never what the person typed there.
    BSTR name = nullptr;
    element->get_CurrentName(&name);
    std::wstring label = TakeBstr(name);
    if (label.empty()) {
      Com<IUIAutomationTreeWalker> walker;
      Com<IUIAutomationElement> parent;
      if (SUCCEEDED(uia_->get_ControlViewWalker(walker.Out())) && walker &&
          SUCCEEDED(walker->GetParentElement(element.Get(), parent.Out())) && parent) {
        CONTROLTYPEID parent_type = 0;
        parent->get_CurrentControlType(&parent_type);
        if (parent_type != UIA_WindowControlTypeId && parent_type != UIA_PaneControlTypeId) {
          BSTR parent_name = nullptr;
          parent->get_CurrentName(&parent_name);
          label = TakeBstr(parent_name);
        }
      }
    }
    if (label.size() > 200) label.resize(200);
    return fields + ",\"label\":\"" + JsonEscape(Utf8From(label)) + "\"";
  }

 private:
  bool Ready() {
    if (!tried_) {
      tried_ = true;
      CoCreateInstance(__uuidof(CUIAutomation), nullptr, CLSCTX_INPROC_SERVER, __uuidof(IUIAutomation), reinterpret_cast<void**>(uia_.Out()));
    }
    return static_cast<bool>(uia_);
  }
  // The macOS names, so DAEX has one set of rules for both systems.
  static const char* Role(CONTROLTYPEID type, bool multiline) {
    switch (type) {
      case UIA_ButtonControlTypeId: case UIA_SplitButtonControlTypeId: return "AXButton";
      case UIA_HyperlinkControlTypeId: return "AXLink";
      case UIA_MenuItemControlTypeId: return "AXMenuItem";
      case UIA_CheckBoxControlTypeId: return "AXCheckBox";
      case UIA_RadioButtonControlTypeId: return "AXRadioButton";
      case UIA_ComboBoxControlTypeId: return "AXComboBox";
      case UIA_DocumentControlTypeId: return "AXTextArea";
      case UIA_EditControlTypeId: return multiline ? "AXTextArea" : "AXTextField";
      case UIA_TextControlTypeId: return "AXStaticText";
      case UIA_ImageControlTypeId: return "AXImage";
      default: return "AXGroup";
    }
  }
  static std::wstring ExeName(DWORD pid) {
    if (pid == 0) return std::wstring();
    const HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return std::wstring();
    wchar_t buffer[MAX_PATH * 2] = {0};
    DWORD length = static_cast<DWORD>(std::size(buffer));
    const BOOL ok = QueryFullProcessImageNameW(process, 0, buffer, &length);
    CloseHandle(process);
    if (!ok) return std::wstring();
    const std::wstring full(buffer, length);
    const size_t slash = full.find_last_of(L"\\/");
    return slash == std::wstring::npos ? full : full.substr(slash + 1);
  }

  bool tried_ = false;
  Com<IUIAutomation> uia_;
};

inline bool PngEncoder(CLSID* out) {
  UINT count = 0, bytes = 0;
  Gdiplus::GetImageEncodersSize(&count, &bytes);
  if (bytes == 0) return false;
  std::vector<uint8_t> raw(bytes);
  auto* codecs = reinterpret_cast<Gdiplus::ImageCodecInfo*>(raw.data());
  Gdiplus::GetImageEncoders(count, bytes, codecs);
  for (UINT i = 0; i < count; ++i) {
    if (std::wcscmp(codecs[i].MimeType, L"image/png") == 0) {
      *out = codecs[i].Clsid;
      return true;
    }
  }
  return false;
}

// Set when Windows refuses to leave a drawing out of captures.
inline std::atomic<bool> g_drawings_visible_to_capture{false};

// A PNG of one display. The co-pilot's own windows are never in it.
inline void Look(const StageCommand& c) {
  if (g_drawings_visible_to_capture) return EmitFailed(c.id, "windows_update_required");
  std::optional<Screen> screen;
  for (const Screen& s : Screens()) {
    if (c.display ? s.id == *c.display : s.main) screen = s;
  }
  if (!screen) return EmitFailed(c.id, "no_display");
  const RECT& b = screen->bounds;
  const int width = b.right - b.left;
  const int height = b.bottom - b.top;
  const double share = std::min(1.0, static_cast<double>(c.max_side) / std::max(width, height));
  const int out_width = std::max(1, static_cast<int>(std::lround(width * share)));
  const int out_height = std::max(1, static_cast<int>(std::lround(height * share)));
  bool ok = false;
  const HDC desktop = GetDC(nullptr);
  const HDC memory = CreateCompatibleDC(desktop);
  const HBITMAP bitmap = CreateCompatibleBitmap(desktop, width, height);
  if (memory && bitmap) {
    const HGDIOBJ old = SelectObject(memory, bitmap);
    const BOOL copied = BitBlt(memory, 0, 0, width, height, desktop, b.left, b.top, SRCCOPY);
    SelectObject(memory, old);
    CLSID png;
    if (copied && PngEncoder(&png)) {
      Gdiplus::Bitmap source(bitmap, nullptr);
      Gdiplus::Bitmap scaled(out_width, out_height, PixelFormat24bppRGB);
      {
        Gdiplus::Graphics g(&scaled);
        g.SetInterpolationMode(Gdiplus::InterpolationModeHighQualityBicubic);
        g.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHalf);
        ok = g.DrawImage(&source, Gdiplus::Rect(0, 0, out_width, out_height), 0, 0, width, height, Gdiplus::UnitPixel) == Gdiplus::Ok;
      }
      ok = ok && scaled.Save(WideFrom(c.path).c_str(), &png, nullptr) == Gdiplus::Ok;
    }
  }
  if (bitmap) DeleteObject(bitmap);
  if (memory) DeleteDC(memory);
  ReleaseDC(nullptr, desktop);
  // Windows gives no picture of the lock screen or an administrator prompt.
  if (!ok) return EmitFailed(c.id, "capture_failed");
  EmitOk(c.id, "\"displayId\":" + std::to_string(screen->id) + ",\"imageWidth\":" + std::to_string(out_width) +
                   ",\"imageHeight\":" + std::to_string(out_height) + ",\"x\":" + std::to_string(b.left) + ",\"y\":" + std::to_string(b.top) +
                   ",\"width\":" + std::to_string(width) + ",\"height\":" + std::to_string(height));
}

}  // namespace copilot
