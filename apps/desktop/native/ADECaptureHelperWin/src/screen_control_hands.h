// The co-pilot's guarded input on Windows. The macOS twin is
// ADENotchHelper/ScreenControl/ScreenControlInput.swift.
#pragma once

#include <windows.h>

#include <algorithm>
#include <cstdint>
#include <cstdlib>
#include <functional>
#include <map>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "screen_control_brake.h"
#include "screen_control_core.h"
#include "screen_control_eyes.h"
#include "screen_control_windows.h"
#include "helper_io.h"

namespace screen_control {

/* ───────────────────────────── input ───────────────────────────── */

// Posts the co-pilot's input. Every event carries the session's tag, so the
// brake can tell it from a hand, and every gesture goes through the gate. One
// `SendInput` call is one gesture: nothing can come between its events.
class Hands {
 public:
  Hands(Gate& gate, ULONG_PTR tag, bool dry_run, std::function<void(Point)> on_click)
      : gate_(gate), tag_(tag), dry_run_(dry_run), on_click_(std::move(on_click)) {}

  void Perform(const std::string& id, uint64_t epoch, const Act& act) {
    posted_ = 0;
    last_post_us_ = 0;
    blocked_ = false;
    const std::string code = Run(epoch, act);
    const std::string fields = "\"posted\":" + std::to_string(posted_) + ",\"lastPostUs\":" + std::to_string(last_post_us_);
    if (code.empty() && !blocked_) EmitOk(id, fields);
    else EmitFailed(id, code.empty() ? "input_blocked" : code, fields);
  }

 private:
  static constexpr const char* kHeld = "human_hold_active";

  std::string Run(uint64_t epoch, const Act& act) {
    switch (act.kind) {
      case Act::Kind::Window:
      case Act::Kind::Background:
        if (dry_run_) return gate_.Post(epoch, [] {}) ? "" : kHeld;
        return act.kind == Act::Kind::Window ? WindowAction(act, gate_, epoch) : Background(epoch, act);
      case Act::Kind::Click: {
        if (!dry_run_ && !OnScreen(act.at)) return "off_screen";
        // SendInput counts physical buttons; the person may have swapped them.
        const bool right = act.right != (GetSystemMetrics(SM_SWAPBUTTON) != 0);
        std::vector<INPUT> events;
        Modifiers(act, true, &events);
        events.push_back(Move(act.at));
        for (int i = 0; i < act.count; ++i) {
          events.push_back(Mouse(right ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN));
          events.push_back(Mouse(right ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP));
        }
        Modifiers(act, false, &events);
        if (!Gesture(epoch, events)) return kHeld;
        on_click_(act.at);
        return "";
      }
      case Act::Kind::Hover: {
        if (!dry_run_ && !OnScreen(act.at)) return "off_screen";
        std::vector<INPUT> events{Move(act.at)};
        if (!Gesture(epoch, events)) return kHeld;
        return "";
      }
      case Act::Kind::Drag: {
        if (act.points.size() < 2) return "input_blocked";
        if (!dry_run_) {
          for (const Point& p : act.points) {
            if (!OnScreen(p)) return "off_screen";
          }
        }
        const bool swapped = GetSystemMetrics(SM_SWAPBUTTON) != 0;
        const DWORD down_flag = swapped ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN;
        const DWORD up_flag = swapped ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP;
        std::vector<INPUT> start_events;
        Modifiers(act, true, &start_events);
        start_events.push_back(Move(act.points.front()));
        start_events.push_back(Mouse(down_flag));
        if (!Gesture(epoch, start_events)) return kHeld;
        Point current = act.points.front();
        // Always release the button and modifiers we pressed if the brake trips mid-drag.
        auto release_stranded = [&]() {
          if (dry_run_) return;
          std::vector<INPUT> cleanup;
          cleanup.push_back(Move(current));
          cleanup.push_back(Mouse(up_flag));
          Modifiers(act, false, &cleanup);
          SendInput(static_cast<UINT>(cleanup.size()), cleanup.data(), sizeof(INPUT));
        };
        Sleep(dry_run_ ? 1 : 16);
        for (size_t i = 1; i < act.points.size(); ++i) {
          const Point next = act.points[i];
          const double dist = std::hypot(static_cast<double>(next.x - current.x), static_cast<double>(next.y - current.y));
          const int steps = std::clamp(static_cast<int>(std::ceil(dist / 16.0)), 1, 24);
          for (int s = 1; s <= steps; ++s) {
            const double t = static_cast<double>(s) / static_cast<double>(steps);
            const Point at{
                static_cast<int>(std::lround(current.x + (next.x - current.x) * t)),
                static_cast<int>(std::lround(current.y + (next.y - current.y) * t)),
            };
            std::vector<INPUT> move_ev{Move(at)};
            if (!Gesture(epoch, move_ev)) {
              release_stranded();
              return kHeld;
            }
            current = at;
            Sleep(dry_run_ ? 1 : 8);
          }
          current = next;
        }
        std::vector<INPUT> end_events;
        end_events.push_back(Move(current));
        end_events.push_back(Mouse(up_flag));
        Modifiers(act, false, &end_events);
        if (!Gesture(epoch, end_events)) {
          release_stranded();
          return kHeld;
        }
        return "";
      }
      case Act::Kind::Press: {
        const auto key = KeyCode(act.text);
        if (!key) return "unknown_key";
        if (!dry_run_) {
          const std::string focus_err = eyes_.VerifyFocus(act.pid, act.window_id, false);
          if (!focus_err.empty()) return focus_err;
        }
        if (Secret()) return "secure_field";
        std::vector<INPUT> events;
        Modifiers(act, true, &events);
        events.push_back(Key(*key, true));
        events.push_back(Key(*key, false));
        Modifiers(act, false, &events);
        return Gesture(epoch, events) ? "" : kHeld;
      }
      case Act::Kind::Type: {
        if (!dry_run_) {
          const std::string focus_err = eyes_.VerifyFocus(act.pid, act.window_id, act.require_editable);
          if (!focus_err.empty()) return focus_err;
        }
        const std::wstring text = WideFrom(act.text);
        for (size_t i = 0; i < text.size(); ++i) {
          // A password field can take the focus in the middle of a text.
          if (Secret()) return "secure_field";
          std::vector<INPUT> events;
          const wchar_t c = text[i];
          if (c == L'\n' || c == L'\r') {
            if (c == L'\r' && i + 1 < text.size() && text[i + 1] == L'\n') ++i;
            events = {Key(VK_RETURN, true), Key(VK_RETURN, false)};
          } else if (c == L'\t') {
            events = {Key(VK_TAB, true), Key(VK_TAB, false)};
          } else {
            events = {Unicode(c, true), Unicode(c, false)};
            if (c >= 0xD800 && c <= 0xDBFF && i + 1 < text.size()) {
              ++i;
              events.push_back(Unicode(text[i], true));
              events.push_back(Unicode(text[i], false));
            }
          }
          if (!Gesture(epoch, events)) return kHeld;
          // Tab and Return can move the keyboard. The next check must see where it went.
          const bool moves = c == L'\t' || c == L'\n' || c == L'\r';
          Sleep(dry_run_ ? 1 : moves ? 60 : 4);
        }
        return "";
      }
      case Act::Kind::Scroll: {
        if (!dry_run_ && !OnScreen(act.at)) return "off_screen";
        int x = act.dx;
        int y = -act.dy;
        do {
          const int step_x = std::clamp(x, -3, 3);
          const int step_y = std::clamp(y, -3, 3);
          // The wire counts lines, and one notch of the wheel is three.
          std::vector<INPUT> events{Move(act.at)};
          if (step_y) events.push_back(Mouse(MOUSEEVENTF_WHEEL, step_y * WHEEL_DELTA / 3));
          if (step_x) events.push_back(Mouse(MOUSEEVENTF_HWHEEL, step_x * WHEEL_DELTA / 3));
          if (!Gesture(epoch, events)) return kHeld;
          x -= step_x;
          y -= step_y;
          Sleep(dry_run_ ? 1 : 12);
        } while (x != 0 || y != 0);
        return "";
      }
    }
    return "unknown_key";
  }

  // The time is read before the gate is asked, so a gesture that went out can
  // never carry a time after the stop.
  bool Gesture(uint64_t epoch, std::vector<INPUT>& events) {
    const uint64_t asked = NowUs();
    const bool sent = gate_.Post(epoch, [&] {
      if (dry_run_) return;
      // Windows drops input for an elevated window, or in front of its own prompt.
      if (SendInput(static_cast<UINT>(events.size()), events.data(), sizeof(INPUT)) != events.size()) blocked_ = true;
    });
    if (!sent) return false;
    posted_ += 1;
    last_post_us_ = asked;
    return true;
  }

  HWND field_ = nullptr;

  std::string Background(uint64_t epoch, const Act& act) {
    Com<IUIAutomationElement> element;
    DWORD pid = 0;
    const std::optional<Point> point = act.has_point ? std::optional<Point>(act.at) : std::nullopt;
    if (!eyes_.Control(point, element, pid) || pid != act.pid) return "target_changed";
    BOOL secret = TRUE, enabled = FALSE;
    CONTROLTYPEID type = 0;
    if (FAILED(element->get_CurrentIsPassword(&secret)) || secret || FAILED(element->get_CurrentIsEnabled(&enabled)) || !enabled ||
        FAILED(element->get_CurrentControlType(&type)) || eyes_.Label(element) != act.label) return "target_changed";
    if (type == UIA_EditControlTypeId) {
      UIA_HWND handle{};
      if (FAILED(element->get_CurrentNativeWindowHandle(&handle)) || !handle) return "focus_required";
      const HWND field = reinterpret_cast<HWND>(handle);
      DWORD owner = 0;
      GetWindowThreadProcessId(field, &owner);
      wchar_t name[64]{};
      GetClassNameW(field, name, 64);
      if (owner != act.pid || _wcsicmp(name, L"Edit") || (GetWindowLongPtrW(field, GWL_STYLE) & (ES_PASSWORD | ES_READONLY))) return "focus_required";
      if (act.action == "click") return gate_.Post(epoch, [&] { field_ = field; }) ? "" : kHeld;
      if (act.has_point && field != field_) return "target_changed";
      const std::wstring text = WideFrom(act.text);
      DWORD_PTR result = 0;
      if (!gate_.Begin(epoch)) return kHeld;
      const bool sent = SendMessageTimeoutW(field, EM_REPLACESEL, TRUE, reinterpret_cast<LPARAM>(text.c_str()), SMTO_ABORTIFHUNG, 200, &result) != 0;
      return sent ? "" : "focus_required";
    }
    field_ = nullptr;
    if (act.action != "click" || act.label.empty()) return "focus_required";
    Com<IUIAutomationInvokePattern> invoke;
    if (FAILED(element->GetCurrentPatternAs(UIA_InvokePatternId, __uuidof(IUIAutomationInvokePattern), reinterpret_cast<void**>(invoke.Out()))) || !invoke) return "focus_required";
    if (!gate_.Begin(epoch)) return kHeld;
    return SUCCEEDED(invoke->Invoke()) ? "" : "focus_required";
  }

  bool Secret() { return !dry_run_ && eyes_.PasswordFocused(); }

  INPUT Mouse(DWORD flags, int data = 0) const {
    INPUT event{};
    event.type = INPUT_MOUSE;
    event.mi.dwFlags = flags;
    event.mi.mouseData = static_cast<DWORD>(data);
    event.mi.dwExtraInfo = tag_;
    return event;
  }
  INPUT Move(Point at) const {
    INPUT event = Mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
    const int64_t width = std::max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
    const int64_t height = std::max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
    // The middle of the pixel, so Windows rounds back to the same one.
    event.mi.dx = static_cast<LONG>(((static_cast<int64_t>(at.x) - GetSystemMetrics(SM_XVIRTUALSCREEN)) * 65536 + 32768) / width);
    event.mi.dy = static_cast<LONG>(((static_cast<int64_t>(at.y) - GetSystemMetrics(SM_YVIRTUALSCREEN)) * 65536 + 32768) / height);
    return event;
  }
  INPUT Key(WORD code, bool down) const {
    INPUT event{};
    event.type = INPUT_KEYBOARD;
    event.ki.wVk = code;
    event.ki.wScan = static_cast<WORD>(MapVirtualKeyW(code, MAPVK_VK_TO_VSC));
    const bool extended = (code >= VK_PRIOR && code <= VK_DOWN) || code == VK_DELETE || code == VK_INSERT || code == VK_LWIN;
    event.ki.dwFlags = (down ? 0 : KEYEVENTF_KEYUP) | (extended ? KEYEVENTF_EXTENDEDKEY : 0);
    event.ki.dwExtraInfo = tag_;
    return event;
  }
  INPUT Unicode(wchar_t unit, bool down) const {
    INPUT event{};
    event.type = INPUT_KEYBOARD;
    event.ki.wScan = unit;
    event.ki.dwFlags = KEYEVENTF_UNICODE | (down ? 0 : KEYEVENTF_KEYUP);
    event.ki.dwExtraInfo = tag_;
    return event;
  }
  // `cmd` is the Windows key and `option` is Alt.
  void Modifiers(const Act& act, bool down, std::vector<INPUT>* events) const {
    std::vector<WORD> codes;
    if (act.modifiers.count("control")) codes.push_back(VK_CONTROL);
    if (act.modifiers.count("option")) codes.push_back(VK_MENU);
    if (act.modifiers.count("shift")) codes.push_back(VK_SHIFT);
    if (act.modifiers.count("cmd")) codes.push_back(VK_LWIN);
    if (!down) std::reverse(codes.begin(), codes.end());
    for (const WORD code : codes) events->push_back(Key(code, down));
  }

  static std::optional<WORD> KeyCode(const std::string& name) {
    static const std::map<std::string, WORD> named = {
        {"return", VK_RETURN}, {"enter", VK_RETURN}, {"tab", VK_TAB}, {"space", VK_SPACE}, {"backspace", VK_BACK},
        {"delete", VK_DELETE}, {"forwarddelete", VK_DELETE}, {"escape", VK_ESCAPE}, {"esc", VK_ESCAPE}, {"home", VK_HOME},
        {"end", VK_END}, {"pageup", VK_PRIOR}, {"pagedown", VK_NEXT}, {"left", VK_LEFT}, {"right", VK_RIGHT},
        {"up", VK_UP}, {"down", VK_DOWN}, {"-", VK_OEM_MINUS}, {"=", VK_OEM_PLUS}, {"[", VK_OEM_4}, {"]", VK_OEM_6},
        {"\\", VK_OEM_5}, {";", VK_OEM_1}, {"'", VK_OEM_7}, {",", VK_OEM_COMMA}, {".", VK_OEM_PERIOD}, {"/", VK_OEM_2}, {"`", VK_OEM_3},
    };
    const auto at = named.find(name);
    if (at != named.end()) return at->second;
    if (name.size() == 1 && name[0] >= 'a' && name[0] <= 'z') return static_cast<WORD>('A' + (name[0] - 'a'));
    if (name.size() == 1 && name[0] >= '0' && name[0] <= '9') return static_cast<WORD>(name[0]);
    if (name.size() >= 2 && name.size() <= 3 && name[0] == 'f') {
      const int number = std::atoi(name.c_str() + 1);
      if (number >= 1 && number <= 12) return static_cast<WORD>(VK_F1 + number - 1);
    }
    return std::nullopt;
  }

  Gate& gate_;
  const ULONG_PTR tag_;
  const bool dry_run_;
  const std::function<void(Point)> on_click_;
  Eyes eyes_;
  int posted_ = 0;
  uint64_t last_post_us_ = 0;
  bool blocked_ = false;
};

}  // namespace screen_control
