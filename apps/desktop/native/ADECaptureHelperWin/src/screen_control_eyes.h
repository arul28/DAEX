// What the co-pilot may know about the person's screen on Windows: its
// displays, a picture without DAEX's own drawings, and the control under one
// point. The macOS twin is ADENotchHelper/ScreenControl/ScreenControlEyes.swift.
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
#include <cstdint>
#include <cwchar>
#include <cwctype>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "screen_control_core.h"
#include "helper_io.h"

#pragma comment(lib, "uiautomationcore.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "oleaut32.lib")
#pragma comment(lib, "gdiplus.lib")

namespace screen_control {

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
  void Swap(Com& other) { std::swap(p_, other.p_); }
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

inline bool ProtectedApp(std::wstring name) {
  std::transform(name.begin(), name.end(), name.begin(), [](wchar_t c) { return static_cast<wchar_t>(std::towlower(c)); });
  if (name.empty()) return true;
  for (const auto helper : {L"ade-capture-helper", L"ade-notch-helper", L"ade-screen-control-brake"}) {
    if (name.find(helper) == 0) return true;
  }
  for (const auto word : {L"password", L"agilebits", L"bitwarden", L"keepass", L"dashlane", L"lastpass", L"protonpass",
                          L"proton pass", L"proton-pass", L"roboform", L"enpass", L"keeper", L"nordpass", L"credential",
                          L"strongbox", L"safeincloud", L"consent.exe", L"lockapp.exe", L"logonui.exe", L"smartscreen.exe",
                          L"securityhealthsystray.exe"}) {
    if (name.find(word) != std::wstring::npos) return true;
  }
  return false;
}

class Eyes {
 public:
  // Walk one control view on its own MTA worker. Cache properties per
  // child, never ValuePattern or document contents. The client also caps
  // the RPC wait if a provider blocks inside a single COM call.
  std::string Tree(std::optional<int64_t> display, uint64_t deadline) {
    if (NowUs() >= deadline || !Ready()) return "";
    std::optional<Screen> screen;
    for (const Screen& s : Screens()) if (display ? *display == s.id : s.main) screen = s;
    if (!screen) return "";
    HWND window = GetTopWindow(nullptr);
    std::wstring owner;
    bool complete = true;
    for (int i = 0; window && i < 128 && NowUs() < deadline; ++i, window = GetWindow(window, GW_HWNDNEXT)) {
      RECT box{}, clipped{};
      if (!IsWindowVisible(window) || IsIconic(window) || !GetWindowRect(window, &box) ||
          !IntersectRect(&clipped, &screen->bounds, &box) || (GetWindowLongPtrW(window, GWL_EXSTYLE) & WS_EX_TOOLWINDOW)) continue;
      DWORD pid = 0;
      GetWindowThreadProcessId(window, &pid);
      if (pid == GetCurrentProcessId()) continue;
      const auto name = ExeName(pid);
      if (ProtectedApp(name)) { complete = false; continue; }
      owner = name;
      // A maximized window covers the work area. In a shared layout
      // check the rest of the display with OCR before accepting one hit.
      MONITORINFO monitor{};
      monitor.cbSize = sizeof(monitor);
      RECT covered{};
      complete = complete && GetMonitorInfoW(screen->monitor, &monitor) &&
                 IntersectRect(&covered, &monitor.rcWork, &clipped) && EqualRect(&covered, &monitor.rcWork);
      break;
    }
    Com<IUIAutomationElement> root;
    Com<IUIAutomationTreeWalker> walker;
    Com<IUIAutomationCacheRequest> cache;
    if (owner.empty() || FAILED(uia_->ElementFromHandle(window, root.Out())) || !root ||
        FAILED(uia_->get_ControlViewWalker(walker.Out())) || !walker ||
        FAILED(uia_->CreateCacheRequest(cache.Out())) || !cache) return "";
    for (const auto property : {UIA_NamePropertyId, UIA_ControlTypePropertyId, UIA_BoundingRectanglePropertyId,
                                UIA_IsPasswordPropertyId, UIA_IsEnabledPropertyId, UIA_IsOffscreenPropertyId}) {
      if (FAILED(cache->AddProperty(property))) return "";
    }
    std::string list;
    int visited = 0, count = 0;
    std::function<void(IUIAutomationElement*, int)> walk = [&](IUIAutomationElement* parent, int depth) {
      if (depth > 22 || visited >= 600 || count >= 200 || NowUs() >= deadline) { complete = false; return; }
      auto node = std::make_unique<Com<IUIAutomationElement>>();
      if (FAILED(walker->GetFirstChildElementBuildCache(parent, cache.Get(), node->Out()))) { complete = false; return; }
      while (node->Get() && ++visited <= 600 && NowUs() < deadline && count < 200) {
        auto* item = node->Get();
        BOOL secret = TRUE, hidden = TRUE, enabled = FALSE;
        RECT r{};
        CONTROLTYPEID type = 0;
        if (SUCCEEDED(item->get_CachedIsPassword(&secret)) && !secret) {
          if (SUCCEEDED(item->get_CachedIsOffscreen(&hidden)) && !hidden &&
              SUCCEEDED(item->get_CachedBoundingRectangle(&r)) && r.right > r.left && r.bottom > r.top &&
              SUCCEEDED(item->get_CachedControlType(&type)) && type != UIA_PaneControlTypeId &&
              type != UIA_GroupControlTypeId && type != UIA_DocumentControlTypeId && SUCCEEDED(item->get_CachedIsEnabled(&enabled))) {
            const POINT center{static_cast<LONG>((int64_t{r.left} + r.right) / 2), static_cast<LONG>((int64_t{r.top} + r.bottom) / 2)};
            if (PtInRect(&screen->bounds, center) && GetAncestor(WindowFromPoint(center), GA_ROOT) == window) {
              BSTR raw = nullptr;
              item->get_CachedName(&raw);
              const auto name = TakeBstr(raw).substr(0, 200);
              if (!name.empty()) {
                if (count++) list += ",";
                list += "{\"label\":\"" + JsonEscape(Utf8From(name)) + "\",\"role\":\"" + Role(type, false) +
                        "\",\"x\":" + std::to_string(center.x) + ",\"y\":" + std::to_string(center.y) +
                        ",\"width\":" + std::to_string(r.right - r.left) + ",\"height\":" + std::to_string(r.bottom - r.top) +
                        ",\"enabled\":" + (enabled ? "true}" : "false}");
              }
            }
          }
          walk(item, depth + 1);
        }
        if (NowUs() >= deadline || count >= 200 || visited >= 600) break;
        auto next = std::make_unique<Com<IUIAutomationElement>>();
        if (FAILED(walker->GetNextSiblingElementBuildCache(item, cache.Get(), next->Out()))) { complete = false; break; }
        node = std::move(next);
      }
    };
    walk(root.Get(), 1);
    complete = complete && visited < 600 && count < 200 && NowUs() < deadline;
    return "\"owner\":\"" + JsonEscape(Utf8From(owner)) + "\",\"complete\":" +
           (complete ? "true" : "false") + ",\"elements\":[" + list + "]";
  }

  IUIAutomation* Automation() { return Ready() ? uia_.Get() : nullptr; }

  // True when the keyboard is in a password field.
  bool PasswordFocused() {
    Com<IUIAutomationElement> element;
    BOOL secret = FALSE;
    return Ready() && SUCCEEDED(uia_->GetFocusedElement(element.Out())) && element &&
           SUCCEEDED(element->get_CurrentIsPassword(&secret)) && secret;
  }

  // True when the currently focused control accepts text input.
  bool FocusedEditable() {
    Com<IUIAutomationElement> element;
    if (!Ready() || FAILED(uia_->GetFocusedElement(element.Out())) || !element) return false;
    BOOL secret = TRUE, enabled = FALSE;
    CONTROLTYPEID type = 0;
    if (FAILED(element->get_CurrentIsPassword(&secret)) || secret) return false;
    if (FAILED(element->get_CurrentIsEnabled(&enabled)) || !enabled) return false;
    if (FAILED(element->get_CurrentControlType(&type))) return false;
    return type == UIA_EditControlTypeId || type == UIA_DocumentControlTypeId || type == UIA_ComboBoxControlTypeId;
  }

  // Verifies the foreground window before keyboard acts (matching macOS ScreenControlInput.verifyFocus).
  // Hosted/UWP apps (e.g. ApplicationFrameHost) own the root window under one
  // PID while the focused control belongs to the hosted process PID, so check
  // both root and focused-control PIDs against protected apps and `expected_pid`.
  std::string VerifyFocus(uint32_t expected_pid, uint64_t expected_window_id, bool require_editable) {
    const HWND fg = GetForegroundWindow();
    const HWND root = fg ? (GetAncestor(fg, GA_ROOT) ? GetAncestor(fg, GA_ROOT) : fg) : nullptr;
    DWORD root_pid = 0;
    if (root) GetWindowThreadProcessId(root, &root_pid);
    if (!root || !root_pid || ProtectedApp(ExeName(root_pid))) return "app_refused";
    if (expected_window_id != 0 && static_cast<uint64_t>(reinterpret_cast<uintptr_t>(root)) != expected_window_id) {
      return "focus_mismatch";
    }
    DWORD fg_pid = 0;
    if (fg) GetWindowThreadProcessId(fg, &fg_pid);
    if (fg_pid && fg_pid != root_pid && ProtectedApp(ExeName(fg_pid))) return "app_refused";
    DWORD control_pid = 0;
    Com<IUIAutomationElement> focused;
    if (Ready() && SUCCEEDED(uia_->GetFocusedElement(focused.Out())) && focused) {
      int actual = 0;
      if (SUCCEEDED(focused->get_CurrentProcessId(&actual)) && actual > 0) {
        control_pid = static_cast<DWORD>(actual);
        if (ProtectedApp(ExeName(control_pid))) return "app_refused";
      }
    }
    if (expected_pid != 0) {
      const bool matches_pid = (control_pid != 0 && control_pid == expected_pid) ||
                               (fg_pid != 0 && fg_pid == expected_pid) ||
                               root_pid == expected_pid;
      if (!matches_pid) return "focus_mismatch";
    }
    if (require_editable) {
      if (focused) {
        BOOL secret = TRUE, enabled = FALSE;
        CONTROLTYPEID type = 0;
        const bool ok = SUCCEEDED(focused->get_CurrentIsPassword(&secret)) && !secret &&
                        SUCCEEDED(focused->get_CurrentIsEnabled(&enabled)) && enabled &&
                        SUCCEEDED(focused->get_CurrentControlType(&type)) &&
                        (type == UIA_EditControlTypeId || type == UIA_DocumentControlTypeId ||
                         type == UIA_ComboBoxControlTypeId);
        if (!ok) return "focus_not_editable";
      } else if (!FocusedEditable()) {
        return "focus_not_editable";
      }
    }
    return "";
  }

  // Resolve a child hit to its actionable control in both inspection
  // and dispatch. A hosted app may have a different PID from its frame.
  bool Control(std::optional<Point> at, Com<IUIAutomationElement>& element, DWORD& pid) {
    if (!Ready()) return false;
    const HWND window = at ? WindowFromPoint(POINT{at->x, at->y}) : GetForegroundWindow();
    if (window) GetWindowThreadProcessId(window, &pid);
    if (ProtectedApp(ExeName(pid))) return false;
    if (at) uia_->ElementFromPoint(POINT{at->x, at->y}, element.Out());
    else uia_->GetFocusedElement(element.Out());
    if (!element) return false;
    int actual = 0;
    if (FAILED(element->get_CurrentProcessId(&actual)) || actual <= 0) return false;
    pid = static_cast<DWORD>(actual);
    if (ProtectedApp(ExeName(pid))) return false;
    Com<IUIAutomationTreeWalker> walker;
    if (FAILED(uia_->get_ControlViewWalker(walker.Out())) || !walker) return true;
    Com<IUIAutomationElement> ancestor;
    for (int depth = 0; depth < 4; ++depth) {
      auto* node = ancestor ? ancestor.Get() : element.Get();
      CONTROLTYPEID type = 0;
      BOOL secret = TRUE;
      if (FAILED(node->get_CurrentIsPassword(&secret)) || secret || FAILED(node->get_CurrentControlType(&type))) break;
      if (type == UIA_ButtonControlTypeId || type == UIA_HyperlinkControlTypeId || type == UIA_EditControlTypeId ||
          type == UIA_SplitButtonControlTypeId || type == UIA_MenuItemControlTypeId || type == UIA_CheckBoxControlTypeId ||
          type == UIA_ComboBoxControlTypeId || type == UIA_RadioButtonControlTypeId) {
        if (ancestor) element.Swap(ancestor);
        break;
      }
      if (type == UIA_WindowControlTypeId || type == UIA_DocumentControlTypeId) break;
      Com<IUIAutomationElement> parent;
      int parent_pid = 0;
      if (FAILED(walker->GetParentElement(node, parent.Out())) || !parent ||
          FAILED(parent->get_CurrentProcessId(&parent_pid)) || parent_pid != actual) break;
      ancestor.Swap(parent);
    }
    return true;
  }

  std::string Label(Com<IUIAutomationElement>& element) {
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
    return Utf8From(label);
  }

  std::string Inspect(std::optional<Point> at) {
    Com<IUIAutomationElement> element;
    DWORD pid = 0;
    if (!Control(at, element, pid)) {
      if (pid && ProtectedApp(ExeName(pid))) return "\"refused\":true";
      return "\"trusted\":false";
    }
    std::string fields = "\"trusted\":true,\"owner\":\"" + JsonEscape(Utf8From(ExeName(pid))) + "\"";
    fields += ",\"pid\":" + std::to_string(pid);
    const HWND raw_win = at ? WindowFromPoint(POINT{at->x, at->y}) : GetForegroundWindow();
    const HWND root_win = raw_win ? (GetAncestor(raw_win, GA_ROOT) ? GetAncestor(raw_win, GA_ROOT) : raw_win) : nullptr;
    if (root_win) {
      fields += ",\"windowId\":" + std::to_string(static_cast<uint64_t>(reinterpret_cast<uintptr_t>(root_win)));
    }
    fields += std::string(",\"secureInput\":") + (!at && PasswordFocused() ? "true" : "false");
    BOOL enabled = TRUE;
    if (SUCCEEDED(element->get_CurrentIsEnabled(&enabled)) && !enabled) fields += ",\"enabled\":false";
    CONTROLTYPEID type = 0;
    element->get_CurrentControlType(&type);
    BOOL secret = TRUE;
    if (FAILED(element->get_CurrentIsPassword(&secret))) return "\"refused\":true";
    const bool editable = !secret && enabled &&
                          (type == UIA_EditControlTypeId || type == UIA_DocumentControlTypeId || type == UIA_ComboBoxControlTypeId);
    fields += std::string(",\"editable\":") + (editable ? "true" : "false");
    BSTR aria = nullptr;
    element->get_CurrentAriaProperties(&aria);
    const bool multiline = TakeBstr(aria).find(L"multiline=true") != std::wstring::npos;
    fields += std::string(",\"role\":\"") + Role(type, multiline) + "\",\"subrole\":\"" + (secret ? "AXSecureTextField" : "") + "\"";
    return fields + ",\"label\":\"" + JsonEscape(Label(element)) + "\"";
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
      case UIA_ScrollBarControlTypeId: return "AXScrollBar";
      case UIA_TabItemControlTypeId: return "AXTabItem";
      case UIA_TextControlTypeId: return "AXStaticText";
      case UIA_ImageControlTypeId: return "AXImage";
      default: return "AXGroup";
    }
  }
 public:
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

 private:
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
  int ocr_width = 0;
  int ocr_height = 0;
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
      if (ok && !c.ocr_path.empty() && (out_width < width || out_height < height)) {
        const double ocr_share = std::min(1.0, 8192.0 / std::max(width, height));
        const int target_ocr_w = std::max(1, static_cast<int>(std::lround(width * ocr_share)));
        const int target_ocr_h = std::max(1, static_cast<int>(std::lround(height * ocr_share)));
        if (target_ocr_w == width && target_ocr_h == height) {
          if (source.Save(WideFrom(c.ocr_path).c_str(), &png, nullptr) == Gdiplus::Ok) {
            ocr_width = width;
            ocr_height = height;
          }
        } else {
          Gdiplus::Bitmap ocr_scaled(target_ocr_w, target_ocr_h, PixelFormat24bppRGB);
          Gdiplus::Graphics og(&ocr_scaled);
          og.SetInterpolationMode(Gdiplus::InterpolationModeHighQualityBicubic);
          og.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHalf);
          if (og.DrawImage(&source, Gdiplus::Rect(0, 0, target_ocr_w, target_ocr_h), 0, 0, width, height, Gdiplus::UnitPixel) == Gdiplus::Ok
              && ocr_scaled.Save(WideFrom(c.ocr_path).c_str(), &png, nullptr) == Gdiplus::Ok) {
            ocr_width = target_ocr_w;
            ocr_height = target_ocr_h;
          }
        }
      }
    }
  }
  if (bitmap) DeleteObject(bitmap);
  if (memory) DeleteDC(memory);
  ReleaseDC(nullptr, desktop);
  // Windows gives no picture of the lock screen or an administrator prompt.
  if (!ok) return EmitFailed(c.id, "capture_failed");
  std::string extra;
  if (ocr_width > 0 && ocr_height > 0) {
    extra = ",\"ocrImageWidth\":" + std::to_string(ocr_width) + ",\"ocrImageHeight\":" + std::to_string(ocr_height);
  }
  EmitOk(c.id, "\"displayId\":" + std::to_string(screen->id) + ",\"imageWidth\":" + std::to_string(out_width) +
                   ",\"imageHeight\":" + std::to_string(out_height) + ",\"x\":" + std::to_string(b.left) + ",\"y\":" + std::to_string(b.top) +
                   ",\"width\":" + std::to_string(width) + ",\"height\":" + std::to_string(height) + extra);
}

}  // namespace screen_control
