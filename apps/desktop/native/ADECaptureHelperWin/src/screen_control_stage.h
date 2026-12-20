// `--screen-control-stage-v1`: draws on the person's own screen and posts the
// co-pilot's guarded input, on Windows. The macOS twin is
// native/ADENotchHelper/Sources/ADENotchHelper/ScreenControl, and both speak the
// wire in screen_control_core.h. It ends when stdin closes.
//
//   --dry-run   no windows and no events (tests)
//
// Points are physical pixels of the virtual screen: the process is per-monitor
// DPI aware, so a point here is the point SendInput and BitBlt use.
//
// Each drawing is a small layered window of its own. One transparent window
// over a whole 4K screen would cost 33 MB a frame, and would take the mouse
// from anything below it on a driver that gets click-through wrong.
#pragma once

#include <windows.h>
#include <mmsystem.h>
#include <objbase.h>
#include <objidl.h>
#include <gdiplus.h>

#include <algorithm>
#include <cmath>
#include <condition_variable>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <tuple>
#include <utility>
#include <vector>

#include "screen_control_brake.h"
#include "screen_control_core.h"
#include "screen_control_eyes.h"
#include "screen_control_hands.h"
#include "helper_io.h"

#ifndef WDA_EXCLUDEFROMCAPTURE
#define WDA_EXCLUDEFROMCAPTURE 0x00000011
#endif

namespace screen_control {

/* ───────────────────────────── jobs ───────────────────────────── */

// One background thread that runs jobs in order.
class Worker {
 public:
  Worker() : thread_([this] { Loop(); }) {}
  void Run(std::function<void()> job) {
    {
      std::lock_guard<std::mutex> guard(lock_);
      jobs_.push_back(std::move(job));
    }
    changed_.notify_one();
  }

 private:
  void Loop() {
    // UI Automation is called from a thread with no window of its own.
    const HRESULT com = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    for (;;) {
      std::function<void()> job;
      {
        std::unique_lock<std::mutex> guard(lock_);
        changed_.wait(guard, [this] { return !jobs_.empty(); });
        job = std::move(jobs_.front());
        jobs_.pop_front();
      }
      job();
    }
    if (SUCCEEDED(com)) CoUninitialize();
  }
  std::mutex lock_;
  std::condition_variable changed_;
  std::deque<std::function<void()>> jobs_;
  std::thread thread_;
};

/* ───────────────────────────── drawing ───────────────────────────── */

inline Gdiplus::Color Ink(Tone tone, double alpha = 1) {
  const BYTE a = static_cast<BYTE>(std::lround(std::clamp(alpha, 0.0, 1.0) * 255));
  switch (tone) {
    case Tone::Emerald: return Gdiplus::Color(a, 46, 217, 148);
    case Tone::Amber: return Gdiplus::Color(a, 255, 186, 41);
    case Tone::Crimson: return Gdiplus::Color(a, 250, 56, 92);
    default: return Gdiplus::Color(a, 56, 212, 245);
  }
}

inline double Ease(double t) { return 1 - std::pow(1 - std::clamp(t, 0.0, 1.0), 3); }

inline std::unique_ptr<Gdiplus::GraphicsPath> Rounded(double x, double y, double w, double h, double radius) {
  auto path = std::make_unique<Gdiplus::GraphicsPath>();
  const auto d = static_cast<Gdiplus::REAL>(std::max(1.0, std::min({radius * 2, w, h})));
  const auto l = static_cast<Gdiplus::REAL>(x), t = static_cast<Gdiplus::REAL>(y);
  const auto r = static_cast<Gdiplus::REAL>(x + w), b = static_cast<Gdiplus::REAL>(y + h);
  path->AddArc(l, t, d, d, 180, 90);
  path->AddArc(r - d, t, d, d, 270, 90);
  path->AddArc(r - d, b - d, d, d, 0, 90);
  path->AddArc(l, b - d, d, d, 90, 90);
  path->CloseFigure();
  return path;
}

inline void Glow(Gdiplus::Graphics& g, const Gdiplus::GraphicsPath& path, Tone tone, double width, double s, double alpha = 1) {
  struct Layer { double extra, share; };
  for (const Layer layer : {Layer{14, 0.07}, Layer{8, 0.14}, Layer{4, 0.22}, Layer{0, 1.0}}) {
    Gdiplus::Pen pen(Ink(tone, layer.share * alpha), static_cast<Gdiplus::REAL>((width + layer.extra) * s));
    pen.SetLineCap(Gdiplus::LineCapRound, Gdiplus::LineCapRound, Gdiplus::DashCapRound);
    pen.SetLineJoin(Gdiplus::LineJoinRound);
    g.DrawPath(&pen, &path);
  }
}

struct Words {
  std::wstring text;
  std::wstring step;
  double width = 0;

  // "2. Toggle Dark Mode" shows its number in a badge. Words are one line,
  // without control characters or text-direction overrides.
  static Words From(const std::string& label, double size, double max_width) {
    Words out;
    for (const wchar_t c : WideFrom(label)) {
      if (c == L'\n' || c == L'\r' || c == L'\t') out.text += L' ';
      else if (c < 0x20 || c == 0x7F || (c >= 0x200B && c <= 0x200F && c != 0x200D) || (c >= 0x202A && c <= 0x202E) || (c >= 0x2060 && c <= 0x2069) || c == 0xFEFF) continue;
      else out.text += c;
    }
    if (out.text.size() > kMaxLabel) out.text = out.text.substr(0, kMaxLabel - 1) + L"\u2026";
    size_t digits = 0;
    while (digits < out.text.size() && digits < 2 && out.text[digits] >= L'0' && out.text[digits] <= L'9') ++digits;
    if (digits > 0 && digits + 2 < out.text.size() && (out.text[digits] == L'.' || out.text[digits] == L')') && out.text[digits + 1] == L' ') {
      out.step = out.text.substr(0, digits);
      out.text = out.text.substr(digits + 2);
    }
    Gdiplus::Bitmap scratch(1, 1, PixelFormat32bppPARGB);
    Gdiplus::Graphics g(&scratch);
    const auto font = Font(size);
    Gdiplus::RectF box;
    g.MeasureString(out.text.c_str(), -1, font.get(), Gdiplus::PointF(0, 0), &box);
    out.width = std::min(static_cast<double>(box.Width) + 2, max_width);
    return out;
  }
  static std::unique_ptr<Gdiplus::Font> Font(double size) {
    return std::make_unique<Gdiplus::Font>(L"Segoe UI Semibold", static_cast<Gdiplus::REAL>(size), Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
  }
  static void Draw(Gdiplus::Graphics& g, const std::wstring& text, double size, Gdiplus::Color color, double x, double y, double w, double h,
                   Gdiplus::StringAlignment align = Gdiplus::StringAlignmentNear) {
    const auto font = Font(size);
    Gdiplus::StringFormat format(Gdiplus::StringFormatFlagsNoWrap);
    format.SetAlignment(align);
    format.SetLineAlignment(Gdiplus::StringAlignmentCenter);
    format.SetTrimming(Gdiplus::StringTrimmingEllipsisCharacter);
    Gdiplus::SolidBrush brush(color);
    g.DrawString(text.c_str(), -1, font.get(),
                 Gdiplus::RectF(static_cast<Gdiplus::REAL>(x), static_cast<Gdiplus::REAL>(y), static_cast<Gdiplus::REAL>(w), static_cast<Gdiplus::REAL>(h)), &format, &brush);
  }
};

// One drawing in one small window. `paint` gets its age in seconds.
struct Sprite {
  enum class Kind { Annotation, Review, Closer, Cursor, Border, Effect } kind = Kind::Effect;
  std::string id;
  HWND window = nullptr;
  Box frame;
  std::function<void(Gdiplus::Graphics&, double)> paint;
  double born = 0;
  double intro = 0;       // repaints at full rate until this age
  double loop = 0;        // keeps moving until this age, then rests
  double lifetime = 0;    // above 0: then goes away
  Box hot;                // where the pointer shows the close button
  Point close_at;
  bool shown = false;
};

class Stage {
 public:
  explicit Stage(bool dry_run) : dry_run_(dry_run) {}

  int Run() {
    self_ = this;
    Gdiplus::GdiplusStartupInput gdiplus;
    ULONG_PTR token = 0;
    if (Gdiplus::GdiplusStartup(&token, &gdiplus, nullptr) != Gdiplus::Ok) return 1;
    WNDCLASSW type{};
    type.lpfnWndProc = WindowProc;
    type.hInstance = GetModuleHandleW(nullptr);
    type.lpszClassName = kClass;
    type.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    RegisterClassW(&type);
    // Top level and never shown: a message-only window hears no display change.
    control_ = CreateWindowExW(WS_EX_TOOLWINDOW, kClass, L"", WS_POPUP, 0, 0, 0, 0, nullptr, nullptr, type.hInstance, nullptr);
    if (!control_) return 1;
    BOOL animate = TRUE;
    SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &animate, 0);
    still_ = !animate;
    timeBeginPeriod(1);

    std::thread([this] {
      ReadLines([this](const std::string& line) {
        const auto command = ParseStageCommand(line);
        if (!command) return true;
        // Close at once, ahead of whatever the window thread still draws.
        if (command->type == "gate_close") CloseGate();
        {
          std::lock_guard<std::mutex> guard(inbox_lock_);
          inbox_.push_back(*command);
        }
        PostMessageW(control_, kMsgCommand, 0, 0);
        return command->type != "quit";
      });
      // DAEX is gone: nothing may act, and nothing may stay drawn.
      CloseGate();
      PostMessageW(control_, kMsgQuit, 0, 0);
    }).detach();
    std::thread([this] { WatchLatch(); }).detach();

    MSG message;
    while (GetMessageW(&message, nullptr, 0, 0) > 0) {
      TranslateMessage(&message);
      DispatchMessageW(&message);
    }
    CloseGate();
    sprites_.clear();
    std::fflush(stdout);
    // The workers may wait on another program; nothing of theirs outlives this.
    ExitProcess(0);
  }

 private:
  static constexpr const wchar_t* kClass = L"DaexScreenControlStage";
  static constexpr UINT kMsgCommand = WM_APP + 30;
  static constexpr UINT kMsgStopped = WM_APP + 31;
  static constexpr UINT kMsgClicked = WM_APP + 32;
  static constexpr UINT kMsgQuit = WM_APP + 33;
  static constexpr UINT_PTR kTimer = 1;
  static constexpr size_t kMaxAnnotations = 24;
  // A drawing can stay for minutes: it moves to be seen, and then rests.
  static constexpr double kWave = 1.5;
  static constexpr double kWaves = 4;
  static constexpr double kBreaths = 4;

  static double Seconds() { return static_cast<double>(NowUs()) / 1e6; }
  bool Moving() const { return !still_; }

  static LRESULT CALLBACK WindowProc(HWND window, UINT message, WPARAM w, LPARAM l) {
    if (self_) {
      switch (message) {
        case kMsgCommand: self_->Drain(); return 0;
        case kMsgStopped: self_->TookOver(static_cast<uint64_t>(l)); return 0;
        case kMsgClicked: self_->Ripple(Point{static_cast<int>(w), static_cast<int>(l)}, Tone::Emerald); return 0;
        case kMsgQuit: PostQuitMessage(0); return 0;
        case WM_TIMER: self_->Tick(); return 0;
        case WM_MOUSEACTIVATE: return MA_NOACTIVATE;
        case WM_LBUTTONUP: self_->Clicked(window, Point{static_cast<short>(LOWORD(l)), static_cast<short>(HIWORD(l))}); return 0;
        case WM_DISPLAYCHANGE: if (window == self_->control_) self_->ScreensChanged(); break;
        default: break;
      }
    }
    return DefWindowProcW(window, message, w, l);
  }

  void Drain() {
    std::deque<StageCommand> commands;
    {
      std::lock_guard<std::mutex> guard(inbox_lock_);
      commands.swap(inbox_);
    }
    for (const StageCommand& c : commands) Handle(c);
  }

  void Handle(const StageCommand& c) {
    if (c.type == "start") Start(c);
    else if (c.type == "say") Say(c);
    else if (c.type == "ring") Ring(c.id, c.rect, c.label, c.tone);
    else if (c.type == "arrow") Arrow(c);
    else if (c.type == "strokes") Strokes(c);
    else if (c.type == "ripple") Ripple(*c.at, c.tone);
    else if (c.type == "cursor") c.at ? Cursor(*c.at, c.seconds) : HideCursor();
    else if (c.type == "border") Border(c.border, c.display);
    else if (c.type == "countdown") Countdown(c);
    else if (c.type == "clear") {
      if (c.id.empty() || c.id == review_id_) EndReview(nullptr);
      Remove([&](const Sprite& s) { return s.kind == Sprite::Kind::Closer || (s.kind == Sprite::Kind::Annotation && (c.id.empty() || s.id == c.id)); });
      if (c.id.empty()) HideCursor();
    } else if (c.type == "gate") {
      if (!gate_ || !gate_->Open(c.epoch)) TookOver(c.epoch);
      else {
        {
          std::lock_guard<std::mutex> guard(watch_lock_);
          watching_ = true;
        }
        watch_changed_.notify_one();
      }
    } else if (c.type == "gate_close") CloseGate();
    else if (c.type == "act") {
      if (!hands_) EmitFailed(c.id, "not_started");
      else hand_worker_.Run([this, c] { hands_->Perform(c.id, c.epoch, c.act); });
    } else if (c.type == "inspect") eye_worker_.Run([this, c] { EmitOk(c.id, eyes_.Inspect(c.at)); });
    else if (c.type == "tree") {
      const uint64_t deadline = NowUs() + 50000;
      tree_worker_.Run([this, c, deadline] { EmitOk(c.id, tree_eyes_.Tree(c.display, deadline)); });
    }
    else if (c.type == "look") eye_worker_.Run([c] { Look(c); });
    else if (c.type == "displays") Displays(c.id);
    else if (c.type == "quit") PostQuitMessage(0);
  }

  void Start(const StageCommand& c) {
    if (gate_) return;
    latch_ = Latch::Open(c.path);
    const HANDLE brake = OpenProcess(SYNCHRONIZE, FALSE, static_cast<DWORD>(c.brake_pid));
    if (!latch_ || !brake) return;
    // No brake, no input: a dead brake stops every epoch.
    auto gate = std::make_unique<Gate>([this, brake](uint64_t epoch) {
      return latch_->Stopped() >= epoch || WaitForSingleObject(brake, 0) != WAIT_TIMEOUT;
    });
    hands_ = std::make_unique<Hands>(*gate, static_cast<ULONG_PTR>(c.tag), dry_run_, [this](Point at) {
      PostMessageW(control_, kMsgClicked, static_cast<WPARAM>(at.x), static_cast<LPARAM>(at.y));
    });
    tag_ = static_cast<ULONG_PTR>(c.tag);
    std::lock_guard<std::mutex> guard(gate_lock_);
    gate_ = std::move(gate);
  }

  void CloseGate() {
    std::lock_guard<std::mutex> guard(gate_lock_);
    if (gate_) gate_->Close();
  }

  static void Displays(const std::string& id) {
    std::string list;
    for (const Screen& s : Screens()) {
      if (!list.empty()) list += ",";
      list += "{\"displayId\":" + std::to_string(s.id) + ",\"x\":" + std::to_string(s.bounds.left) + ",\"y\":" + std::to_string(s.bounds.top) +
              ",\"width\":" + std::to_string(s.bounds.right - s.bounds.left) + ",\"height\":" + std::to_string(s.bounds.bottom - s.bounds.top) +
              ",\"main\":" + (s.main ? "true" : "false") + "}";
    }
    EmitOk(id, "\"displays\":[" + list + "]");
  }

  /* ─── the brake, seen from here ─── */

  // Reads the shared latch while the gate is open, so the red flash does not
  // wait for DAEX. The gate itself reads it at every post.
  void WatchLatch() {
    std::unique_lock<std::mutex> guard(watch_lock_);
    for (;;) {
      watch_changed_.wait(guard, [this] { return watching_; });
      guard.unlock();
      Sleep(6);
      // Under the lock, so a gate that opens now always starts a new watch.
      guard.lock();
      const bool open = gate_->IsOpen();
      const uint64_t epoch = gate_->TakeStop();
      if (epoch == 0 && open) continue;
      watching_ = false;
      if (epoch == 0) continue;
      PostMessageW(control_, kMsgStopped, 0, static_cast<LPARAM>(epoch));
    }
  }

  void TookOver(uint64_t epoch) {
    EndReview(nullptr);
    HideCursor();
    Remove([](const Sprite& s) { return s.kind != Sprite::Kind::Border && s.kind != Sprite::Kind::Effect; });
    Border(BorderState::Takeover, std::nullopt);
    EmitRaw("{\"type\":\"human_takeover\",\"epoch\":" + std::to_string(epoch) + ",\"cause\":\"latch\"}\n");
  }

  /* ─── sprites ─── */

  Sprite* Add(Sprite sprite) {
    if (dry_run_ || sprite.frame.w <= 0 || sprite.frame.h <= 0) return nullptr;
    const bool clickable = sprite.kind == Sprite::Kind::Review || sprite.kind == Sprite::Kind::Closer;
    sprite.window = CreateWindowExW(
        WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | (clickable ? 0 : WS_EX_TRANSPARENT), kClass, L"",
        WS_POPUP, sprite.frame.x, sprite.frame.y, sprite.frame.w, sprite.frame.h, nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
    if (!sprite.window) return nullptr;
    // The agent must never see its own drawings.
    if (!SetWindowDisplayAffinity(sprite.window, WDA_EXCLUDEFROMCAPTURE)) g_drawings_visible_to_capture = true;
    sprite.born = Seconds();
    sprites_.push_back(std::make_unique<Sprite>(std::move(sprite)));
    Sprite* added = sprites_.back().get();
    Paint(*added, 0);
    Pace(true);
    if (added->kind != Sprite::Kind::Effect) ReportWindows();
    return added;
  }

  template <typename Match>
  void Remove(Match match) {
    const size_t before = sprites_.size();
    sprites_.erase(std::remove_if(sprites_.begin(), sprites_.end(), [&](const std::unique_ptr<Sprite>& s) {
      if (!match(*s)) return false;
      DestroyWindow(s->window);
      return true;
    }), sprites_.end());
    if (sprites_.empty() && review_id_.empty()) {
      KillTimer(control_, kTimer);
      pace_ = 0;
    }
    if (sprites_.size() != before) ReportWindows();
  }

  void ReportWindows() const {
    std::string ids;
    for (const auto& s : sprites_) {
      if (!ids.empty()) ids += ",";
      ids += std::to_string(static_cast<uint32_t>(reinterpret_cast<uintptr_t>(s->window)));
    }
    EmitRaw("{\"type\":\"windows\",\"windowIds\":[" + ids + "]}\n");
  }

  // Draws into a premultiplied bitmap and gives it to the compositor.
  static void Paint(Sprite& sprite, double age) {
    const int w = sprite.frame.w;
    const int h = sprite.frame.h;
    BITMAPINFO info{};
    info.bmiHeader.biSize = sizeof(info.bmiHeader);
    info.bmiHeader.biWidth = w;
    info.bmiHeader.biHeight = -h;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB;
    void* bits = nullptr;
    const HDC screen = GetDC(nullptr);
    const HDC memory = CreateCompatibleDC(screen);
    const HBITMAP bitmap = CreateDIBSection(memory, &info, DIB_RGB_COLORS, &bits, nullptr, 0);
    if (bitmap && bits) {
      const HGDIOBJ old = SelectObject(memory, bitmap);
      {
        Gdiplus::Bitmap surface(w, h, w * 4, PixelFormat32bppPARGB, static_cast<BYTE*>(bits));
        Gdiplus::Graphics g(&surface);
        g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
        g.SetTextRenderingHint(Gdiplus::TextRenderingHintAntiAlias);
        g.Clear(Gdiplus::Color(0, 0, 0, 0));
        sprite.paint(g, age);
        g.Flush(Gdiplus::FlushIntentionSync);
      }
      double alpha = 1;
      if (sprite.lifetime > 0) alpha = std::clamp((sprite.lifetime - age) / std::min(0.3, sprite.lifetime * 0.6), 0.0, 1.0);
      POINT at{sprite.frame.x, sprite.frame.y};
      POINT origin{0, 0};
      SIZE size{w, h};
      BLENDFUNCTION blend{AC_SRC_OVER, 0, static_cast<BYTE>(std::lround(alpha * 255)), AC_SRC_ALPHA};
      UpdateLayeredWindow(sprite.window, screen, &at, &size, memory, &origin, 0, &blend, ULW_ALPHA);
      SelectObject(memory, old);
    }
    if (bitmap) DeleteObject(bitmap);
    DeleteDC(memory);
    ReleaseDC(nullptr, screen);
    if (!sprite.shown) {
      sprite.shown = true;
      ShowWindow(sprite.window, SW_SHOWNOACTIVATE);
      SetWindowPos(sprite.window, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
  }

  // While nothing moves, the timer only looks for the pointer.
  void Pace(bool moving) {
    const UINT wanted = moving ? 15 : 60;
    if (pace_ == wanted) return;
    pace_ = wanted;
    SetTimer(control_, kTimer, wanted, nullptr);
  }

  void Tick() {
    const double now = Seconds();
    ++frame_;
    if (!review_id_.empty() && now >= review_end_) {
      // Silence is a yes only when DAEX said so.
      EndReview(review_requires_allow_ ? "cancel" : "expired");
    }
    Remove([&](const Sprite& s) { return s.lifetime > 0 && now - s.born >= s.lifetime; });
    bool moving = !review_id_.empty() || (cursor_ && now - cursor_start_ <= cursor_seconds_);
    for (const auto& s : sprites_) {
      const double age = now - s->born;
      // Some frames past the end, so the last one shows the drawing at rest.
      const bool arriving = age <= s->intro + 0.05 || s->lifetime > 0;
      const bool looping = s->loop > 0 && age <= s->loop + 0.1;
      if (arriving || (looping && frame_ % 2 == 0)) Paint(*s, age);
      moving = moving || arriving || looping;
    }
    MoveCursor(now);
    if (!moving || frame_ % 4 == 0) Hover();
    if (!sprites_.empty()) Pace(moving);
  }

  void ScreensChanged() {
    EndReview("cancel");
    Remove([](const Sprite&) { return true; });
    cursor_ = nullptr;
    const BorderState state = border_;
    border_ = BorderState::Off;
    if (state != BorderState::Off) Border(state, std::nullopt);
  }

  /* ─── annotations ─── */

  static Box Grow(Box b, int by) { return Box{b.x - by, b.y - by, b.w + by * 2, b.h + by * 2}; }
  static Box Union(Box a, Box b) {
    const int x = std::min(a.x, b.x), y = std::min(a.y, b.y);
    return Box{x, y, std::max(a.x + a.w, b.x + b.w) - x, std::max(a.y + a.h, b.y + b.h) - y};
  }
  // Moves a box inside a screen.
  static Box Inside(Box b, const RECT& r, int margin) {
    b.x = std::max<int>(r.left + margin, std::min<int>(b.x, r.right - b.w - margin));
    b.y = std::max<int>(r.top + margin, std::min<int>(b.y, r.bottom - b.h - margin));
    return b;
  }

  static void Pill(Gdiplus::Graphics& g, const Words& words, Box box, Tone tone, double s) {
    const auto shape = Rounded(box.x + s, box.y + s, box.w - 2 * s, box.h - 2 * s, box.h / 2.0);
    Gdiplus::SolidBrush panel(Gdiplus::Color(236, 13, 15, 20));
    g.FillPath(&panel, shape.get());
    Gdiplus::Pen edge(Ink(tone, 0.65), static_cast<Gdiplus::REAL>(s));
    g.DrawPath(&edge, shape.get());
    double left = 14 * s;
    if (!words.step.empty()) {
      left = 34 * s;
      Gdiplus::SolidBrush badge(Ink(tone));
      g.FillEllipse(&badge, static_cast<Gdiplus::REAL>(box.x + 6 * s), static_cast<Gdiplus::REAL>(box.y + 6 * s), static_cast<Gdiplus::REAL>(22 * s), static_cast<Gdiplus::REAL>(22 * s));
      Words::Draw(g, words.step, 12.5 * s, Gdiplus::Color(255, 13, 13, 13), box.x + 2 * s, box.y + 6 * s, 30 * s, 22 * s, Gdiplus::StringAlignmentCenter);
    }
    Words::Draw(g, words.text, 14 * s, Gdiplus::Color(255, 255, 255, 255), box.x + left, box.y, words.width + 4 * s, box.h);
  }
  static Box PillBox(const Words& words, double s) {
    return Box{0, 0, static_cast<int>(std::ceil((words.step.empty() ? 28 : 48) * s + words.width)), static_cast<int>(std::ceil(34 * s))};
  }

  void Say(const StageCommand& c) {
    const auto screens = Screens();
    const bool selected = c.display && std::any_of(screens.begin(), screens.end(), [&](const Screen& s) { return *c.display == s.id; });
    for (const Screen& screen : screens) {
      if (selected ? *c.display != screen.id : !screen.main) continue;
      const double scale = screen.scale;
      const Words words = Words::From(c.label, 14 * scale, 420 * scale);
      const Box box = PillBox(words, scale);
      Remove([](const Sprite& item) { return item.kind == Sprite::Kind::Effect && item.id == "reply"; });
      Sprite sprite;
      sprite.id = "reply";
      Box frame{static_cast<int>((screen.bounds.left + screen.bounds.right - box.w) / 2),
                static_cast<int>(screen.bounds.bottom - 96 * scale) - box.h / 2, box.w, box.h};
      frame = Inside(frame, screen.bounds, static_cast<int>(std::lround(8 * scale)));
      for (const auto& existing : sprites_) {
        if (existing->kind != Sprite::Kind::Annotation) continue;
        const Box& h = existing->hot;
        const bool overlaps = frame.x < h.x + h.w && frame.x + frame.w > h.x &&
                              frame.y < h.y + h.h && frame.y + frame.h > h.y;
        if (overlaps) {
          frame.y = h.y - frame.h - static_cast<int>(std::lround(10 * scale));
          frame = Inside(frame, screen.bounds, static_cast<int>(std::lround(8 * scale)));
        }
      }
      sprite.frame = frame;
      sprite.lifetime = 4;
      sprite.paint = [words, box, scale](Gdiplus::Graphics& g, double) { Pill(g, words, box, Tone::Cyan, scale); };
      Add(std::move(sprite));
      return;
    }
  }

  void Annotate(const std::string& id, Box drawn, Box hot, Point close_at, double intro, double loop, std::function<void(Gdiplus::Graphics&, double)> paint) {
    Remove([&](const Sprite& s) { return s.kind == Sprite::Kind::Annotation && s.id == id; });
    Sprite sprite;
    sprite.kind = Sprite::Kind::Annotation;
    sprite.id = id;
    sprite.frame = drawn;
    sprite.intro = Moving() ? intro : 0;
    sprite.loop = Moving() ? loop : 0;
    sprite.hot = hot;
    sprite.close_at = close_at;
    // Paint functions use screen points; each window starts at its own corner.
    sprite.paint = [paint = std::move(paint), drawn](Gdiplus::Graphics& g, double age) {
      g.TranslateTransform(static_cast<Gdiplus::REAL>(-drawn.x), static_cast<Gdiplus::REAL>(-drawn.y));
      paint(g, age);
    };
    Add(std::move(sprite));
    // A model that loops must not cover the person's screen.
    size_t count = 0;
    const Sprite* oldest = nullptr;
    for (const auto& s : sprites_) {
      if (s->kind != Sprite::Kind::Annotation) continue;
      if (!oldest) oldest = s.get();
      ++count;
    }
    if (count > kMaxAnnotations) Remove([&](const Sprite& s) { return &s == oldest; });
  }

  void Strokes(const StageCommand& c) {
    if (c.strokes.empty() || c.strokes.front().size() < 2) return;
    int min_x = c.strokes.front().front().x;
    int min_y = c.strokes.front().front().y;
    int max_x = min_x;
    int max_y = min_y;
    for (const auto& stroke : c.strokes) {
      for (const Point& p : stroke) {
        min_x = std::min(min_x, p.x);
        min_y = std::min(min_y, p.y);
        max_x = std::max(max_x, p.x);
        max_y = std::max(max_y, p.y);
      }
    }
    const auto screen = ScreenAt(Point{(min_x + max_x) / 2, (min_y + max_y) / 2});
    if (!screen) return;
    const double s = screen->scale;
    const RECT& b = screen->bounds;
    const double line_w = std::clamp(c.stroke_width, 1.0, 24.0) * s;
    const int pad = static_cast<int>(std::ceil(line_w * 2.0 + 10.0 * s));
    const Box bounds{min_x, min_y, std::max(1, max_x - min_x), std::max(1, max_y - min_y)};
    Box drawn = Grow(bounds, pad);
    const int dl = std::max<int>(b.left, drawn.x);
    const int dt = std::max<int>(b.top, drawn.y);
    const int dr = std::min<int>(b.right, drawn.x + drawn.w);
    const int db = std::min<int>(b.bottom, drawn.y + drawn.h);
    drawn = Box{dl, dt, std::max(1, dr - dl), std::max(1, db - dt)};
    Box hot = bounds;
    Point close_at{std::clamp(max_x, static_cast<int>(b.left) + 12, static_cast<int>(b.right) - 12),
                   std::clamp(min_y, static_cast<int>(b.top) + 12, static_cast<int>(b.bottom) - 12)};
    std::optional<Words> words;
    Box pill;
    if (!c.label.empty()) {
      words = Words::From(c.label, 14 * s, 420 * s);
      pill = PillBox(*words, s);
      pill.x = (min_x + max_x) / 2 - pill.w / 2;
      const int above = min_y - pill.h - static_cast<int>(10 * s);
      pill.y = above >= b.top + 6 ? above : max_y + static_cast<int>(10 * s);
      pill = Inside(pill, b, 6);
      drawn = Union(drawn, Grow(pill, 2));
      hot = Union(hot, pill);
      close_at = Point{pill.x + pill.w, pill.y};
    }
    const auto strokes = c.strokes;
    const Tone tone = c.tone;
    const bool moving = Moving();
    Annotate(c.id, drawn, hot, close_at, 0.35, 0, [=](Gdiplus::Graphics& g, double age) {
      const double arrive = moving ? Ease(age / 0.32) : 1.0;
      Gdiplus::Pen outline(Gdiplus::Color(static_cast<BYTE>(std::lround(170 * arrive)), 0, 0, 0),
                           static_cast<Gdiplus::REAL>(line_w + 3.0 * s));
      outline.SetStartCap(Gdiplus::LineCapRound);
      outline.SetEndCap(Gdiplus::LineCapRound);
      outline.SetLineJoin(Gdiplus::LineJoinRound);
      Gdiplus::Pen ink(Ink(tone, 0.94 * arrive), static_cast<Gdiplus::REAL>(line_w));
      ink.SetStartCap(Gdiplus::LineCapRound);
      ink.SetEndCap(Gdiplus::LineCapRound);
      ink.SetLineJoin(Gdiplus::LineJoinRound);
      for (const auto& stroke : strokes) {
        if (stroke.size() < 2) continue;
        std::vector<Gdiplus::PointF> pts;
        pts.reserve(stroke.size());
        for (const Point& p : stroke) {
          pts.emplace_back(static_cast<Gdiplus::REAL>(p.x), static_cast<Gdiplus::REAL>(p.y));
        }
        g.DrawLines(&outline, pts.data(), static_cast<INT>(pts.size()));
        g.DrawLines(&ink, pts.data(), static_cast<INT>(pts.size()));
      }
      if (words) Pill(g, *words, pill, tone, s);
    });
  }

  void Ring(const std::string& id, Box rect, const std::string& label, Tone tone) {
    const auto screen = ScreenAt(Point{rect.x + rect.w / 2, rect.y + rect.h / 2});
    if (!screen) return;
    const double s = screen->scale;
    const RECT& b = screen->bounds;
    const int margin = static_cast<int>(std::lround(10 * s));
    const Box expanded = Grow(rect, static_cast<int>(std::lround(7 * s)));
    const int safe_left = b.left + margin;
    const int safe_top = b.top + margin;
    const int safe_right = std::max(safe_left + 12, static_cast<int>(b.right) - margin);
    const int safe_bottom = std::max(safe_top + 12, static_cast<int>(b.bottom) - margin);
    const int min_side = std::min<int>(static_cast<int>(std::lround(12 * s)), std::min(safe_right - safe_left, safe_bottom - safe_top));
    int clamped_left = std::clamp(expanded.x, safe_left, safe_right - min_side);
    int clamped_top = std::clamp(expanded.y, safe_top, safe_bottom - min_side);
    int clamped_right = std::clamp(expanded.x + expanded.w, clamped_left + min_side, safe_right);
    int clamped_bottom = std::clamp(expanded.y + expanded.h, clamped_top + min_side, safe_bottom);
    const Box target{clamped_left, clamped_top, clamped_right - clamped_left, clamped_bottom - clamped_top};
    const int halo_pad = static_cast<int>(std::lround(22 * s));
    Box drawn = Grow(target, halo_pad);
    const int drawn_left = std::max<int>(b.left, drawn.x);
    const int drawn_top = std::max<int>(b.top, drawn.y);
    const int drawn_right = std::min<int>(b.right, drawn.x + drawn.w);
    const int drawn_bottom = std::min<int>(b.bottom, drawn.y + drawn.h);
    drawn = Box{drawn_left, drawn_top, std::max(1, drawn_right - drawn_left), std::max(1, drawn_bottom - drawn_top)};
    Box hot = target;
    Point close_at{target.x + target.w, target.y};
    std::optional<Words> words;
    Box pill;
    if (!label.empty()) {
      words = Words::From(label, 14 * s, 420 * s);
      pill = PillBox(*words, s);
      pill.x = target.x + target.w / 2 - pill.w / 2;
      const int above = target.y - pill.h - static_cast<int>(10 * s);
      pill.y = above >= b.top + 6 ? above : target.y + target.h + static_cast<int>(10 * s);
      pill = Inside(pill, b, 6);
      drawn = Union(drawn, Grow(pill, 2));
      hot = Union(hot, pill);
      close_at = Point{pill.x + pill.w, pill.y};
    }
    const bool moving = Moving();
    Annotate(id, drawn, hot, close_at, 0.35, kWave * kWaves, [=](Gdiplus::Graphics& g, double age) {
      const double radius = std::min(12 * s, std::min(target.w, target.h) / 2.0);
      const auto shape = Rounded(target.x, target.y, target.w, target.h, radius);
      const double arrive = moving ? Ease(age / 0.32) : 1;
      Gdiplus::SolidBrush wash(Ink(tone, 0.07 * arrive));
      g.FillPath(&wash, shape.get());
      if (moving && age < kWave * kWaves) {
        const double wave = std::fmod(age, kWave) / kWave;
        Gdiplus::Pen halo(Ink(tone, 0.32 * (1 - wave)), static_cast<Gdiplus::REAL>((2 + 16 * wave) * s));
        g.DrawPath(&halo, shape.get());
      }
      // Dual dark/light outer keyline rim keeps rings crisp on both light and dark UIs.
      Gdiplus::Pen dark_rim(Gdiplus::Color(static_cast<BYTE>(std::lround(166 * arrive)), 0, 0, 0), static_cast<Gdiplus::REAL>(6.5 * s));
      dark_rim.SetLineJoin(Gdiplus::LineJoinRound);
      g.DrawPath(&dark_rim, shape.get());
      Gdiplus::Pen light_rim(Gdiplus::Color(static_cast<BYTE>(std::lround(140 * arrive)), 255, 255, 255), static_cast<Gdiplus::REAL>(4.5 * s));
      light_rim.SetLineJoin(Gdiplus::LineJoinRound);
      g.DrawPath(&light_rim, shape.get());
      Glow(g, *shape, tone, 2.5, s, arrive);
      if (words) Pill(g, *words, pill, tone, s);
    });
  }

  void Arrow(const StageCommand& c) {
    const Point target = *c.at;
    const auto screen = ScreenAt(target);
    if (!screen) return;
    const double s = screen->scale;
    const RECT& b = screen->bounds;
    // Start toward the middle of the screen, where there is room for the words.
    const double dx = target.x < (b.left + b.right) / 2 ? 1 : -1;
    const double dy = target.y < (b.top + b.bottom) / 2 ? 1 : -1;
    std::optional<Words> words;
    if (!c.label.empty()) words = Words::From(c.label, 14 * s, 420 * s);
    Box pill{};
    double tail_x = 0, tail_y = 0, best = -1;
    // Place an automatic tail and its label together. Keep the tip and any
    // explicit origin fixed, even when the labels are crowded.
    for (const auto& [sx, sy] : {std::pair{dx, dy}, {-dx, dy}, {dx, -dy}, {-dx, -dy}}) {
      const double x = std::clamp(c.from ? c.from->x : target.x + sx * 170 * s, b.left + 24.0, std::max(b.left + 24.0, b.right - 24.0));
      const double y = std::clamp(c.from ? c.from->y : target.y + sy * 120 * s, b.top + 24.0, std::max(b.top + 24.0, b.bottom - 24.0));
      if (!words) {
        tail_x = x;
        tail_y = y;
        break;
      }
      Box label = PillBox(*words, s);
      label.x = static_cast<int>(x >= target.x ? x - 18 * s : x - label.w + 18 * s);
      label.y = static_cast<int>(y >= target.y ? y + 6 * s : y - label.h - 6 * s);
      label = Inside(label, b, 8);
      const Box padded = Grow(label, static_cast<int>(12 * s));
      double overlap = target.x >= padded.x && target.x < padded.x + padded.w &&
                       target.y >= padded.y && target.y < padded.y + padded.h ? 1e12 : 0;
      for (const auto& sprite : sprites_) {
        if (sprite->kind != Sprite::Kind::Annotation || sprite->id == c.id) continue;
        const Box other = Grow(sprite->hot, static_cast<int>(8 * s));
        const int width = std::min(label.x + label.w, other.x + other.w) - std::max(label.x, other.x);
        const int height = std::min(label.y + label.h, other.y + other.h) - std::max(label.y, other.y);
        if (width > 0 && height > 0) overlap += static_cast<double>(width) * height;
      }
      if (best < 0 || overlap < best) {
        tail_x = x;
        tail_y = y;
        pill = label;
        best = overlap;
      }
      if (c.from || best == 0) break;
    }
    const double gap = std::hypot(target.x - tail_x, target.y - tail_y);
    if (gap <= 12) {
      const int half = static_cast<int>(14 * s);
      return Ring(c.id, Box{target.x - half, target.y - half, half * 2, half * 2}, c.label, c.tone);
    }
    // A hand-drawn bow: both handles lean to the same side of the straight line.
    const double bow = std::min(gap * 0.22, 60 * s) * ((tail_x >= target.x) == (tail_y >= target.y) ? 1 : -1);
    const double lean_x = -(target.y - tail_y) / gap * bow, lean_y = (target.x - tail_x) / gap * bow;
    const double x1 = tail_x + (target.x - tail_x) * 0.35 + lean_x, y1 = tail_y + (target.y - tail_y) * 0.35 + lean_y;
    const double x2 = tail_x + (target.x - tail_x) * 0.75 + lean_x, y2 = tail_y + (target.y - tail_y) * 0.75 + lean_y;
    const double angle = std::atan2(target.y - y2, target.x - x2);
    const double tip_x = target.x - std::cos(angle) * 6 * s, tip_y = target.y - std::sin(angle) * 6 * s;
    const int left = static_cast<int>(std::floor(std::min({tail_x, x1, x2, tip_x}))), top = static_cast<int>(std::floor(std::min({tail_y, y1, y2, tip_y})));
    const Box curve{left, top, static_cast<int>(std::ceil(std::max({tail_x, x1, x2, tip_x}))) - left + 1, static_cast<int>(std::ceil(std::max({tail_y, y1, y2, tip_y}))) - top + 1};
    Box drawn = Grow(curve, static_cast<int>(std::lround(24 * s)));
    Box hot = Grow(curve, static_cast<int>(std::lround(8 * s)));
    Point close_at{static_cast<int>(tail_x + 10 * s), static_cast<int>(tail_y - 10 * s)};
    if (words) {
      drawn = Union(drawn, Grow(pill, 2));
      hot = Union(hot, pill);
      close_at = Point{pill.x + pill.w, pill.y};
    }
    const Tone tone = c.tone;
    const bool moving = Moving();
    Annotate(c.id, drawn, hot, close_at, 0.5, 0, [=](Gdiplus::Graphics& g, double age) {
      const double drawn_share = moving ? Ease(age / 0.42) : 1;
      // The first part of the curve, as points: GDI+ cannot trim a path.
      std::vector<Gdiplus::PointF> points;
      const int steps = 48;
      for (int i = 0; i <= steps; ++i) {
        const double t = drawn_share * i / steps, u = 1 - t;
        points.emplace_back(static_cast<Gdiplus::REAL>(u * u * u * tail_x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * tip_x),
                            static_cast<Gdiplus::REAL>(u * u * u * tail_y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * tip_y));
      }
      Gdiplus::GraphicsPath path;
      path.AddLines(points.data(), static_cast<INT>(points.size()));
      if (drawn_share > 0.95) {
        for (const double side : {2.6, -2.6}) {
          path.StartFigure();
          path.AddLine(static_cast<Gdiplus::REAL>(tip_x), static_cast<Gdiplus::REAL>(tip_y),
                       static_cast<Gdiplus::REAL>(tip_x + std::cos(angle + side) * 19 * s), static_cast<Gdiplus::REAL>(tip_y + std::sin(angle + side) * 19 * s));
        }
      }
      // A dark edge keeps the arrow readable on a white page.
      Gdiplus::Pen edge(Gdiplus::Color(90, 0, 0, 0), static_cast<Gdiplus::REAL>(8 * s));
      edge.SetLineCap(Gdiplus::LineCapRound, Gdiplus::LineCapRound, Gdiplus::DashCapRound);
      g.DrawPath(&edge, &path);
      Glow(g, path, tone, 4.5, s);
      if (words) Pill(g, *words, pill, tone, s);
    });
  }

  void Ripple(Point at, Tone tone) {
    const auto screen = ScreenAt(at);
    if (!screen) return;
    const double s = screen->scale;
    const int half = static_cast<int>(std::ceil(46 * s));
    Sprite sprite;
    sprite.frame = Box{at.x - half, at.y - half, half * 2, half * 2};
    sprite.lifetime = 0.5;
    const bool moving = Moving();
    sprite.paint = [=](Gdiplus::Graphics& g, double age) {
      const double grow = moving ? 0.15 + 0.85 * Ease(age / 0.45) : 1;
      for (const double radius : {34.0, 20.0}) {
        const auto r = static_cast<Gdiplus::REAL>(radius * s * grow);
        Gdiplus::GraphicsPath circle;
        circle.AddEllipse(static_cast<Gdiplus::REAL>(half) - r, static_cast<Gdiplus::REAL>(half) - r, r * 2, r * 2);
        if (radius < 30) {
          Gdiplus::SolidBrush wash(Ink(tone, 0.25));
          g.FillPath(&wash, &circle);
        }
        Glow(g, circle, tone, 3, s * 0.8);
      }
    };
    Add(std::move(sprite));
  }

  /* ─── ghost cursor ─── */

  void Cursor(Point to, double seconds) {
    const auto screen = ScreenAt(to);
    if (!screen || dry_run_) return;
    const double s = screen->scale;
    const Point from = cursor_ ? cursor_to_ : Point{(screen->bounds.left + screen->bounds.right) / 2, (screen->bounds.top + screen->bounds.bottom) / 2};
    cursor_from_ = from;
    cursor_to_ = to;
    cursor_start_ = Seconds();
    cursor_seconds_ = Moving() ? seconds : 0;
    const double gap = std::hypot(to.x - from.x, to.y - from.y);
    cursor_bow_ = std::min(gap * 0.12, 46 * s);
    if (cursor_seconds_ > 0 && gap > 2) Trail(s);
    cursor_pad_ = static_cast<int>(std::ceil(12 * s));
    if (!cursor_) {
      Sprite sprite;
      sprite.kind = Sprite::Kind::Cursor;
      const int pad = cursor_pad_;
      sprite.frame = Box{from.x - pad, from.y - pad, static_cast<int>(16 * s) + pad * 2, static_cast<int>(25 * s) + pad * 2};
      sprite.paint = [=](Gdiplus::Graphics& g, double) {
        const double shape[][2] = {{0, 0}, {0, 21}, {5.2, 16.4}, {8.6, 24.2}, {12.2, 22.6}, {8.8, 15}, {15.6, 14.6}};
        std::vector<Gdiplus::PointF> points;
        for (const auto& p : shape) points.emplace_back(static_cast<Gdiplus::REAL>(pad + p[0] * s), static_cast<Gdiplus::REAL>(pad + p[1] * s));
        Gdiplus::GraphicsPath path;
        path.AddPolygon(points.data(), static_cast<INT>(points.size()));
        Glow(g, path, Tone::Emerald, 2, s * 0.8, 0.8);
        Gdiplus::SolidBrush fill(Ink(Tone::Emerald));
        g.FillPath(&fill, &path);
        Gdiplus::Pen edge(Gdiplus::Color(255, 255, 255, 255), static_cast<Gdiplus::REAL>(2 * s));
        edge.SetLineJoin(Gdiplus::LineJoinRound);
        g.DrawPath(&edge, &path);
      };
      cursor_ = Add(std::move(sprite));
    }
    Pace(true);
    MoveCursor(Seconds());
  }

  // The path a wrist makes: a shallow arc, quick in the middle.
  Gdiplus::PointF OnPath(double t) const {
    const double u = 1 - t;
    const double mid_x = (cursor_from_.x + cursor_to_.x) / 2.0, mid_y = (cursor_from_.y + cursor_to_.y) / 2.0 - cursor_bow_;
    return Gdiplus::PointF(static_cast<Gdiplus::REAL>(u * u * cursor_from_.x + 2 * u * t * mid_x + t * t * cursor_to_.x),
                           static_cast<Gdiplus::REAL>(u * u * cursor_from_.y + 2 * u * t * mid_y + t * t * cursor_to_.y));
  }

  void MoveCursor(double now) {
    if (!cursor_) return;
    const double t = cursor_seconds_ > 0 ? Ease((now - cursor_start_) / cursor_seconds_) : 1;
    const Gdiplus::PointF at = OnPath(t);
    const int x = static_cast<int>(std::lround(at.X)) - cursor_pad_, y = static_cast<int>(std::lround(at.Y)) - cursor_pad_;
    if (x == cursor_->frame.x && y == cursor_->frame.y) return;
    cursor_->frame.x = x;
    cursor_->frame.y = y;
    SetWindowPos(cursor_->window, HWND_TOPMOST, x, y, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE);
  }

  void Trail(double s) {
    std::vector<Gdiplus::PointF> points;
    for (int i = 0; i <= 40; ++i) points.push_back(OnPath(i / 40.0));
    double left = points[0].X, top = points[0].Y, right = left, bottom = top;
    for (const auto& p : points) {
      left = std::min<double>(left, p.X);
      top = std::min<double>(top, p.Y);
      right = std::max<double>(right, p.X);
      bottom = std::max<double>(bottom, p.Y);
    }
    const int pad = static_cast<int>(std::ceil(14 * s));
    Sprite sprite;
    sprite.frame = Box{static_cast<int>(left) - pad, static_cast<int>(top) - pad, static_cast<int>(right - left) + pad * 2 + 1, static_cast<int>(bottom - top) + pad * 2 + 1};
    const Box frame = sprite.frame;
    const double seconds = cursor_seconds_;
    sprite.lifetime = seconds + 0.22;
    sprite.paint = [=](Gdiplus::Graphics& g, double age) {
      const size_t last = points.size() - 1;
      const size_t head = static_cast<size_t>(Ease(age / seconds) * static_cast<double>(last));
      const double late = std::clamp(age / (seconds + 0.22), 0.0, 1.0);
      const size_t tail = static_cast<size_t>(late * late * static_cast<double>(last));
      if (head <= tail) return;
      g.TranslateTransform(static_cast<Gdiplus::REAL>(-frame.x), static_cast<Gdiplus::REAL>(-frame.y));
      Gdiplus::GraphicsPath path;
      path.AddLines(points.data() + tail, static_cast<INT>(head - tail + 1));
      Glow(g, path, Tone::Emerald, 4, s * 0.8, 0.55);
    };
    Add(std::move(sprite));
  }

  void HideCursor() {
    if (!cursor_) return;
    cursor_ = nullptr;
    Remove([](const Sprite& s) { return s.kind == Sprite::Kind::Cursor; });
  }

  /* ─── border ─── */

  void Border(BorderState state, std::optional<int64_t> display) {
    const auto screens = Screens();
    const Screen* target = nullptr;
    const auto wanted = display ? display : border_display_;
    for (const Screen& s : screens) {
      if (wanted ? s.id == *wanted : s.main) target = &s;
    }
    if (!target) {
      for (const Screen& s : screens) if (s.main) target = &s;
    }
    if (!target || (state == border_ && state != BorderState::Takeover && border_display_ == target->id)) return;
    border_display_ = target->id;
    const bool flash = state == BorderState::Takeover;
    border_ = flash ? BorderState::Off : state;
    Remove([](const Sprite& s) { return s.kind == Sprite::Kind::Border; });
    if (state == BorderState::Off) return;
    const Tone tone = state == BorderState::Watching ? Tone::Cyan : state == BorderState::Acting ? Tone::Emerald : state == BorderState::Review ? Tone::Amber : Tone::Crimson;
    const double s = target->scale;
    const int depth = static_cast<int>(std::ceil((flash ? 22 : 11) * s));
    const RECT b = target->bounds;
    const int w = b.right - b.left, h = b.bottom - b.top;
    const double beat = state == BorderState::Review ? 1.4 : 3.8;
    const bool moving = Moving();
    // Four strips: the middle of the screen has no window over it at all.
    for (const Box strip : {Box{b.left, b.top, w, depth}, Box{b.left, b.bottom - depth, w, depth}, Box{b.left, b.top + depth, depth, h - depth * 2}, Box{b.right - depth, b.top + depth, depth, h - depth * 2}}) {
      Sprite sprite;
      sprite.kind = flash ? Sprite::Kind::Effect : Sprite::Kind::Border;
      sprite.frame = strip;
      sprite.loop = moving && !flash ? beat * kBreaths : 0;
      sprite.lifetime = flash ? 1.1 : 0;
      sprite.paint = [=](Gdiplus::Graphics& g, double age) {
        // Crimson is a flash, not a state: the screen is the person's now.
        const double pulse = !moving || flash || age >= beat * kBreaths ? 1 : 0.775 + 0.225 * std::cos(age / beat * 6.283185307);
        g.TranslateTransform(static_cast<Gdiplus::REAL>(-strip.x), static_cast<Gdiplus::REAL>(-strip.y));
        const auto shape = Rounded(b.left + s, b.top + s, w - 2 * s, h - 2 * s, 10 * s);
        struct Light { double width, share; };
        for (const Light light : {Light{flash ? 40.0 : 18.0, 0.10}, Light{flash ? 18.0 : 8.0, 0.22}, Light{2, 1.0}}) {
          Gdiplus::Pen pen(Ink(tone, light.share * pulse), static_cast<Gdiplus::REAL>(light.width * s));
          g.DrawPath(&pen, shape.get());
        }
      };
      Add(std::move(sprite));
    }
  }

  /* ─── countdown ─── */

  void Countdown(const StageCommand& c) {
    EndReview("cancel");
    review_id_ = c.id;
    review_requires_allow_ = c.require_allow;
    review_end_ = Seconds() + c.seconds;
    if (dry_run_) return Pace(true);
    const auto screen = ScreenAt(Point{c.rect.x + c.rect.w / 2, c.rect.y + c.rect.h / 2});
    if (!screen) return EndReview("cancel");
    if (!c.hide_target) Ring(c.id, c.rect, "", Tone::Amber);
    const double s = screen->scale;
    Words title = Words::From(c.label, 15 * s, 380 * s);
    // A title never has a step number: show all of its words.
    if (!title.step.empty()) title.text = title.step + L". " + title.text;
    const Words detail = Words::From(!c.detail.empty() ? c.detail : c.require_allow ? "Waiting for your answer" : "DAEX continues when the ring is empty", 12 * s, 380 * s);
    const double words = std::max(title.width, detail.width) + 4 * s;
    const double left = 68 * s + words + 18 * s;
    Box frame{0, 0, static_cast<int>(std::ceil(left + (84 + 8 + 78 + 14) * s)), static_cast<int>(std::ceil(68 * s))};
    frame.x = c.rect.x + c.rect.w / 2 - frame.w / 2;
    const int below = c.rect.y + c.rect.h + static_cast<int>(18 * s);
    frame.y = below + frame.h <= screen->bounds.bottom - 8 ? below : c.rect.y - static_cast<int>(18 * s) - frame.h;
    frame = Inside(frame, screen->bounds, 8);
    cancel_ = Box{static_cast<int>(left), static_cast<int>(16 * s), static_cast<int>(84 * s), static_cast<int>(36 * s)};
    allow_ = Box{static_cast<int>(left + 92 * s), static_cast<int>(16 * s), static_cast<int>(78 * s), static_cast<int>(36 * s)};
    const Box cancel = cancel_, allow = allow_;
    const double seconds = c.seconds;
    const bool require_allow = c.require_allow;
    Sprite sprite;
    sprite.kind = Sprite::Kind::Review;
    sprite.id = c.id;
    sprite.frame = frame;
    // The numbers are the message, so they run with animations off too.
    sprite.loop = c.seconds;
    sprite.paint = [=](Gdiplus::Graphics& g, double age) {
      const auto shape = Rounded(s, s, frame.w - 2 * s, frame.h - 2 * s, frame.h / 2.0);
      Gdiplus::SolidBrush panel(Gdiplus::Color(240, 13, 15, 20));
      g.FillPath(&panel, shape.get());
      Gdiplus::Pen edge(Ink(Tone::Amber, 0.8), static_cast<Gdiplus::REAL>(1.5 * s));
      g.DrawPath(&edge, shape.get());
      const double remaining = std::clamp(1 - age / seconds, 0.0, 1.0);
      const Gdiplus::RectF circle(static_cast<Gdiplus::REAL>(14 * s), static_cast<Gdiplus::REAL>(14 * s), static_cast<Gdiplus::REAL>(40 * s), static_cast<Gdiplus::REAL>(40 * s));
      Gdiplus::Pen track(Gdiplus::Color(36, 255, 255, 255), static_cast<Gdiplus::REAL>(4 * s));
      g.DrawEllipse(&track, circle);
      Gdiplus::Pen arc(Ink(Tone::Amber), static_cast<Gdiplus::REAL>(4 * s));
      arc.SetLineCap(Gdiplus::LineCapRound, Gdiplus::LineCapRound, Gdiplus::DashCapRound);
      if (remaining > 0) g.DrawArc(&arc, circle, -90, static_cast<Gdiplus::REAL>(360 * remaining));
      const Gdiplus::Color white(255, 255, 255, 255);
      const std::wstring number = require_allow ? L"!" : std::to_wstring(std::max(1, static_cast<int>(std::ceil(seconds - age))));
      Words::Draw(g, number, 17 * s, white, 14 * s, 14 * s, 40 * s, 40 * s, Gdiplus::StringAlignmentCenter);
      Words::Draw(g, title.text, 15 * s, white, 68 * s, 12 * s, words, 24 * s);
      Words::Draw(g, detail.text, 12 * s, Gdiplus::Color(158, 255, 255, 255), 68 * s, 34 * s, words, 20 * s);
      for (const auto& [box, name, fill, ink] : {
               std::make_tuple(cancel, L"Cancel", Gdiplus::Color(36, 255, 255, 255), white),
               std::make_tuple(allow, L"Allow", Ink(Tone::Amber), Gdiplus::Color(255, 15, 15, 15)),
           }) {
        const auto button = Rounded(box.x, box.y, box.w, box.h, box.h / 2.0);
        Gdiplus::SolidBrush brush(fill);
        g.FillPath(&brush, button.get());
        Words::Draw(g, name, 13.5 * s, ink, box.x, box.y, box.w, box.h, Gdiplus::StringAlignmentCenter);
      }
    };
    Add(std::move(sprite));
  }

  // Null `choice`: DAEX already knows how it ended.
  void EndReview(const char* choice) {
    if (review_id_.empty()) return;
    const std::string id = review_id_;
    review_id_.clear();
    Remove([&](const Sprite& s) { return s.id == id && (s.kind == Sprite::Kind::Review || s.kind == Sprite::Kind::Annotation); });
    if (choice) EmitRaw("{\"type\":\"decision\",\"id\":\"" + JsonEscape(id) + "\",\"choice\":\"" + choice + "\"}\n");
  }

  void Clicked(HWND window, Point at) {
    if (tag_ != 0 && static_cast<ULONG_PTR>(GetMessageExtraInfo()) == tag_) return;
    const auto found = std::find_if(sprites_.begin(), sprites_.end(), [&](const auto& s) { return s->window == window; });
    if (found == sprites_.end()) return;
    if ((*found)->kind == Sprite::Kind::Closer) {
      const std::string id = (*found)->id;
      Remove([&](const Sprite& s) { return s.id == id && (s.kind == Sprite::Kind::Closer || s.kind == Sprite::Kind::Annotation); });
      EmitRaw("{\"type\":\"closed\",\"id\":\"" + JsonEscape(id) + "\"}\n");
      return;
    }
    if ((*found)->kind != Sprite::Kind::Review) return;
    const auto in = [&](Box b) { return at.x >= b.x - 4 && at.x < b.x + b.w + 4 && at.y >= b.y - 8 && at.y < b.y + b.h + 8; };
    if (in(cancel_)) return EndReview("cancel");
    // Only hardware may allow; anything may cancel.
    INPUT_MESSAGE_SOURCE source{};
    if (in(allow_) && GetCurrentInputMessageSource(&source) && source.originId == IMO_HARDWARE) EndReview("allow");
  }

  /* ─── close button ─── */

  // A click-through window hears no pointer, so the timer looks for one near
  // an annotation, only while there is an annotation.
  void Hover() {
    POINT p;
    if (!GetCursorPos(&p)) return;
    const Sprite* near_one = nullptr;
    const Sprite* closer = nullptr;
    for (const auto& s : sprites_) {
      if (s->kind == Sprite::Kind::Closer) closer = s.get();
      const Box hot = Grow(s->hot, 14);
      if (s->kind == Sprite::Kind::Annotation && s->id != review_id_ && p.x >= hot.x && p.x < hot.x + hot.w && p.y >= hot.y && p.y < hot.y + hot.h) near_one = s.get();
    }
    if (closer && near_one && closer->id == near_one->id) return;
    const std::string id = near_one ? near_one->id : "";
    const Point at = near_one ? near_one->close_at : Point{};
    if (closer) Remove([](const Sprite& s) { return s.kind == Sprite::Kind::Closer; });
    if (id.empty()) return;
    const auto screen = ScreenAt(at);
    const double s = screen ? screen->scale : 1;
    const int side = static_cast<int>(std::ceil(24 * s));
    Sprite sprite;
    sprite.kind = Sprite::Kind::Closer;
    sprite.id = id;
    sprite.frame = Box{at.x - side / 2, at.y - side / 2, side, side};
    sprite.paint = [=](Gdiplus::Graphics& g, double) {
      const auto f = [s](double v) { return static_cast<Gdiplus::REAL>(v * s); };
      Gdiplus::SolidBrush disc(Gdiplus::Color(245, 13, 15, 20));
      g.FillEllipse(&disc, f(2), f(2), f(20), f(20));
      Gdiplus::Pen edge(Gdiplus::Color(90, 255, 255, 255), f(1));
      g.DrawEllipse(&edge, f(2), f(2), f(20), f(20));
      Gdiplus::Pen cross(Gdiplus::Color(255, 255, 255, 255), f(1.8));
      g.DrawLine(&cross, f(9), f(9), f(15), f(15));
      g.DrawLine(&cross, f(15), f(9), f(9), f(15));
    };
    Add(std::move(sprite));
  }

  static inline Stage* self_ = nullptr;
  const bool dry_run_;
  bool still_ = false;
  HWND control_ = nullptr;
  uint64_t frame_ = 0;
  UINT pace_ = 0;
  std::vector<std::unique_ptr<Sprite>> sprites_;

  std::mutex inbox_lock_;
  std::deque<StageCommand> inbox_;

  ULONG_PTR tag_ = 0;
  std::unique_ptr<Latch> latch_;
  std::mutex gate_lock_;
  std::unique_ptr<Gate> gate_;
  std::unique_ptr<Hands> hands_;
  Eyes eyes_;
  Worker hand_worker_;
  Worker eye_worker_;
  Eyes tree_eyes_;
  Worker tree_worker_;

  std::mutex watch_lock_;
  std::condition_variable watch_changed_;
  bool watching_ = false;

  Sprite* cursor_ = nullptr;
  Point cursor_from_;
  Point cursor_to_;
  double cursor_start_ = 0;
  double cursor_seconds_ = 0;
  double cursor_bow_ = 0;
  int cursor_pad_ = 0;

  BorderState border_ = BorderState::Off;
  std::optional<int64_t> border_display_;

  std::string review_id_;
  double review_end_ = 0;
  bool review_requires_allow_ = false;
  Box cancel_;
  Box allow_;
};

inline int RunStage(int argc, char** argv) {
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  // Never destroyed: its workers run until the process ends.
  static Stage* stage = new Stage(HasFlag(argc, argv, "--dry-run"));
  return stage->Run();
}

}  // namespace screen_control
