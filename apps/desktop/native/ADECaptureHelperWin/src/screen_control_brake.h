// `--screen-control-brake-v1`: the hand brake of the Screen Control on Windows.
//
// Two low-level hooks on a thread that does nothing else. They never change or
// delay an event; they only watch for one that DAEX did not post. The first
// such event writes the shared latch, which the posting process checks before
// every event, and then tells DAEX. DAEX starts this process only while a
// co-pilot session runs.
#pragma once

#include <windows.h>
#include <mmsystem.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>

#include "screen_control_core.h"
#include "helper_io.h"

#pragma comment(lib, "winmm.lib")

namespace screen_control {

// One clock for both processes: QueryPerformanceCounter counts for the system.
inline uint64_t NowUs() {
  static const int64_t frequency = [] {
    LARGE_INTEGER f;
    QueryPerformanceFrequency(&f);
    return f.QuadPart;
  }();
  LARGE_INTEGER now;
  QueryPerformanceCounter(&now);
  return static_cast<uint64_t>(now.QuadPart / frequency) * 1000000ull +
         static_cast<uint64_t>(now.QuadPart % frequency) * 1000000ull / static_cast<uint64_t>(frequency);
}

inline bool HasFlag(int argc, char** argv, const char* name) {
  for (int i = 2; i < argc; ++i) {
    if (std::strcmp(argv[i], name) == 0) return true;
  }
  return false;
}

// Reads stdin until it closes: an orphan never outlives DAEX.
template <typename Handle>
void ReadLines(Handle handle) {
  std::string line;
  int ch = 0;
  while ((ch = std::fgetc(stdin)) != EOF) {
    if (ch != '\n') {
      if (line.size() < 64 * 1024) line.push_back(static_cast<char>(ch));
      continue;
    }
    if (!handle(line)) return;
    line.clear();
  }
}

// The brake's word in shared memory: the highest epoch a person stopped, in
// the first eight bytes of a private file that DAEX made for this session.
class Latch {
 public:
  static std::unique_ptr<Latch> Open(const std::string& path) {
    const HANDLE file = CreateFileW(WideFrom(path).c_str(), GENERIC_READ | GENERIC_WRITE,
                                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                                    FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (file == INVALID_HANDLE_VALUE) return nullptr;
    BY_HANDLE_FILE_INFORMATION info{};
    void* view = nullptr;
    if (GetFileInformationByHandle(file, &info) && !(info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) &&
        info.nFileSizeHigh == 0 && info.nFileSizeLow >= 8) {
      const HANDLE mapping = CreateFileMappingW(file, nullptr, PAGE_READWRITE, 0, 8, nullptr);
      if (mapping) {
        view = MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, 8);
        CloseHandle(mapping);
      }
    }
    CloseHandle(file);
    return view ? std::unique_ptr<Latch>(new Latch(static_cast<volatile LONG64*>(view))) : nullptr;
  }
  ~Latch() { UnmapViewOfFile(const_cast<LONG64*>(word_)); }
  Latch(const Latch&) = delete;
  Latch& operator=(const Latch&) = delete;

  uint64_t Stopped() const {
    const LONG64 value = InterlockedCompareExchange64(word_, 0, 0);
    return value > 0 ? static_cast<uint64_t>(value) : 0;
  }
  // Never lowers the value: a late stop of an old epoch cannot undo a newer one.
  void Trip(uint64_t epoch) {
    const LONG64 next = static_cast<LONG64>(epoch);
    for (;;) {
      const LONG64 current = InterlockedCompareExchange64(word_, 0, 0);
      if (current >= next || InterlockedCompareExchange64(word_, next, current) == current) return;
    }
  }

 private:
  explicit Latch(volatile LONG64* word) : word_(word) {}
  volatile LONG64* word_;
};

class Brake {
 public:
  explicit Brake(bool simulated) : simulated_(simulated), detector_(Seconds() - IdleSeconds(simulated)) {}

  int Run() {
    self_ = this;
    hook_thread_id_ = GetCurrentThreadId();
    MSG message;
    // Makes the queue before anything posts to it.
    PeekMessageW(&message, nullptr, WM_USER, WM_USER, PM_NOREMOVE);
    std::thread reader([this] {
      ReadLines([this](const std::string& line) { return Handle(line); });
      PostThreadMessageW(hook_thread_id_, WM_QUIT, 0, 0);
    });
    std::thread clerk([this] { Clerk(); });
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL);
    while (GetMessageW(&message, nullptr, 0, 0) > 0) {
      if (message.message == kMsgHook) InstallHooks();
    }
    if (mouse_hook_) UnhookWindowsHookEx(mouse_hook_);
    if (key_hook_) UnhookWindowsHookEx(key_hook_);
    {
      std::lock_guard<std::mutex> guard(lock_);
      quitting_ = true;
    }
    changed_.notify_all();
    clerk.join();
    // `quit` can arrive with stdin still open, and a blocked read never ends.
    reader.detach();
    std::fflush(stdout);
    ExitProcess(0);
  }

 private:
  static constexpr UINT kMsgHook = WM_APP + 20;

  static double Seconds() { return static_cast<double>(NowUs()) / 1e6; }
  static DWORD LastInputTick() {
    LASTINPUTINFO info{sizeof(LASTINPUTINFO), 0};
    return GetLastInputInfo(&info) ? info.dwTime : GetTickCount();
  }
  static double IdleSeconds(bool simulated) {
    return simulated ? 3600.0 : static_cast<double>(GetTickCount() - LastInputTick()) / 1000.0;
  }

  bool Handle(const std::string& line) {
    const auto f = Fields::Parse(line);
    if (!f) return true;
    const std::string type = f->Text("type");
    if (type == "quit") return false;
    if (type == "start") {
      const auto tag = f->Integer("tag").value_or(0);
      auto latch = latch_ || tag == 0 ? nullptr : Latch::Open(f->Text("latchPath"));
      if (!latch) {
        Ready("latch_unavailable");
        return true;
      }
      {
        std::lock_guard<std::mutex> guard(lock_);
        tag_ = static_cast<ULONG_PTR>(tag);
        latch_ = std::move(latch);
      }
      if (simulated_) Ready(nullptr);
      else PostThreadMessageW(hook_thread_id_, kMsgHook, 0, 0);
    } else if (type == "arm") {
      const auto epoch = f->Integer("epoch");
      const auto policy = PolicyFrom(f->Text("policy"));
      if (!epoch || *epoch <= 0 || !policy) return true;
      {
        std::lock_guard<std::mutex> guard(lock_);
        pending_ = Pending{static_cast<uint64_t>(*epoch), *policy, std::clamp(f->Number("quietMs").value_or(0), 0.0, 5000.0) / 1000.0,
                           Seconds() + std::clamp(f->Number("timeoutMs").value_or(0), 0.0, 60000.0) / 1000.0};
      }
      changed_.notify_all();
    } else if (type == "disarm") {
      std::lock_guard<std::mutex> guard(lock_);
      pending_.reset();
      detector_.Disarm();
    } else if (type == "simulate" && simulated_) {
      PhysicalInput input{};
      const std::string kind = f->Text("input");
      if (kind == "move") input.kind = PhysicalInput::Kind::Move;
      else if (kind == "click") input.kind = PhysicalInput::Kind::Click;
      else if (kind == "scroll") input.kind = PhysicalInput::Kind::Scroll;
      else if (kind == "key") input.kind = PhysicalInput::Kind::Key;
      else return true;
      input.dx = f->Number("dx").value_or(0);
      input.dy = f->Number("dy").value_or(0);
      input.code = static_cast<int>(f->Integer("code").value_or(0));
      Consume(input, f->Flag("synthetic"), NowUs());
    }
    return true;
  }

  static void Ready(const char* reason) {
    EmitRaw(std::string("{\"type\":\"brake_ready\",\"armable\":") + (reason ? "false,\"reason\":\"" + std::string(reason) + "\"" : std::string("true")) + "}\n");
  }

  void InstallHooks() {
    const bool again = mouse_hook_ || key_hook_;
    if (mouse_hook_) UnhookWindowsHookEx(mouse_hook_);
    if (key_hook_) UnhookWindowsHookEx(key_hook_);
    for (int key = 0; key < 256; ++key) down_[key] = (GetAsyncKeyState(key) & 0x8000) != 0;
    last_hook_tick_ = GetTickCount();
    mouse_hook_ = SetWindowsHookExW(WH_MOUSE_LL, MouseProc, GetModuleHandleW(nullptr), 0);
    key_hook_ = SetWindowsHookExW(WH_KEYBOARD_LL, KeyProc, GetModuleHandleW(nullptr), 0);
    hooked_ = mouse_hook_ && key_hook_;
    if (!again) Ready(hooked_ ? nullptr : "event_tap_unavailable");
  }

  // Only an event that carries both marks is DAEX's own: another program's
  // injected input counts as a person.
  bool Ours(DWORD flags, DWORD injected, ULONG_PTR extra) const { return (flags & injected) != 0 && extra == tag_; }

  static LRESULT CALLBACK MouseProc(int code, WPARAM message, LPARAM param) {
    if (code == HC_ACTION) self_->Mouse(message, *reinterpret_cast<const MSLLHOOKSTRUCT*>(param));
    return CallNextHookEx(nullptr, code, message, param);
  }
  static LRESULT CALLBACK KeyProc(int code, WPARAM message, LPARAM param) {
    if (code == HC_ACTION) self_->Key(message, *reinterpret_cast<const KBDLLHOOKSTRUCT*>(param));
    return CallNextHookEx(nullptr, code, message, param);
  }

  void Mouse(WPARAM message, const MSLLHOOKSTRUCT& event) {
    const uint64_t at = NowUs();
    last_hook_tick_ = event.time;
    const bool ours = Ours(event.flags, LLMHF_INJECTED, event.dwExtraInfo);
    PhysicalInput input{};
    switch (message) {
      case WM_MOUSEMOVE: {
        input.kind = PhysicalInput::Kind::Move;
        // `pt` is where the pointer goes, and may lie past the screen's edge;
        // the pointer itself has not moved yet.
        POINT from;
        if (!GetCursorPos(&from)) from = event.pt;
        input.dx = event.pt.x - from.x;
        input.dy = event.pt.y - from.y;
        break;
      }
      case WM_LBUTTONDOWN: case WM_RBUTTONDOWN: case WM_MBUTTONDOWN: case WM_XBUTTONDOWN: input.kind = PhysicalInput::Kind::Click; break;
      case WM_MOUSEWHEEL: case WM_MOUSEHWHEEL: input.kind = PhysicalInput::Kind::Scroll; break;
      default: return;
    }
    Consume(input, ours, at);
  }

  void Key(WPARAM message, const KBDLLHOOKSTRUCT& event) {
    const uint64_t at = NowUs();
    last_hook_tick_ = event.time;
    if (Ours(event.flags, LLKHF_INJECTED, event.dwExtraInfo)) return;
    const DWORD key = event.vkCode & 0xFF;
    const bool was_down = down_[key];
    down_[key] = message == WM_KEYDOWN || message == WM_SYSKEYDOWN;
    // Letting go is the end of an old press, not a new hand.
    if (!down_[key]) return;
    PhysicalInput input{};
    input.kind = PhysicalInput::Kind::Key;
    input.code = key == VK_ESCAPE ? BrakeDetector::kEscape : -1;
    input.repeated = was_down;
    Consume(input, false, at);
  }

  void Consume(const PhysicalInput& input, bool synthetic, uint64_t seen_us) {
    {
      std::lock_guard<std::mutex> guard(lock_);
      const char* cause = detector_.Consume(input, synthetic, Seconds());
      if (cause) Stop(cause, seen_us);
      else if (!synthetic && detector_.policy == Policy::Teach && seen_us - last_motion_ >= 80000 &&
               (input.kind == PhysicalInput::Kind::Click || input.kind == PhysicalInput::Kind::Scroll)) {
        last_motion_ = seen_us;
        out_.push_back("{\"type\":\"lesson_motion\",\"epoch\":" + std::to_string(detector_.epoch) + "}\n");
      } else return;
    }
    changed_.notify_all();
  }

  // Holds `lock_`. `latencyUs` runs from the hook's entry: Windows stamps an
  // event only to the nearest clock tick, about 16 ms.
  void Stop(const char* cause, std::optional<uint64_t> seen_us) {
    const uint64_t epoch = detector_.epoch;
    if (latch_) latch_->Trip(epoch);
    const uint64_t at = NowUs();
    std::string line = "{\"type\":\"human_takeover\",\"epoch\":" + std::to_string(epoch) + ",\"cause\":\"" + cause + "\",\"atUs\":" + std::to_string(at);
    if (seen_us) line += ",\"latencyUs\":" + std::to_string(at - *seen_us);
    out_.push_back(line + "}\n");
  }

  // Waits for hands off and then arms, and writes to the pipe what the hooks
  // found: a hook must return at once.
  void Clerk() {
    timeBeginPeriod(1);
    std::unique_lock<std::mutex> guard(lock_);
    while (!quitting_) {
      const bool busy = pending_.has_value() || detector_.policy.has_value();
      changed_.wait_for(guard, std::chrono::milliseconds(busy ? 5 : 50), [&] { return quitting_ || !out_.empty() || (!busy && pending_); });
      if (pending_) TryArm();
      // Only while DAEX may act. A person who follows a lesson with a finger on
      // the screen does not stop it.
      if (detector_.policy == Policy::Acting && HookIsDeaf()) {
        Stop("brake_lost", std::nullopt);
        detector_.Disarm();
        // Windows may have removed the hooks, so the next arming gets new ones.
        PostThreadMessageW(hook_thread_id_, kMsgHook, 0, 0);
      }
      std::deque<std::string> lines;
      lines.swap(out_);
      guard.unlock();
      for (const std::string& line : lines) EmitRaw(line);
      guard.lock();
    }
    timeEndPeriod(1);
  }

  // Windows removes a slow hook without a word, and a hook never sees input
  // for an elevated window or a finger on a touch screen. The system's own
  // last-input time sees all of them, so a gap between the two is a hand the
  // brake missed: it fails closed.
  bool HookIsDeaf() const {
    if (simulated_) return false;
    return static_cast<LONG>(LastInputTick() - last_hook_tick_.load()) > 120;
  }

  void TryArm() {
    const Pending want = *pending_;
    const double now = Seconds();
    if (!latch_ || (!simulated_ && !hooked_)) {
      pending_.reset();
      ArmFailed(want.epoch, "brake_unavailable");
      return;
    }
    double idle = now - detector_.last_physical_at;
    if (HookIsDeaf()) idle = std::min(idle, IdleSeconds(false));
    if (idle >= want.quiet) {
      pending_.reset();
      // Input the hooks could not see before this moment is already judged.
      if (!simulated_) last_hook_tick_ = LastInputTick();
      detector_.Arm(want.epoch, want.policy);
      out_.push_back("{\"type\":\"armed\",\"epoch\":" + std::to_string(want.epoch) + ",\"idleMs\":" + std::to_string(static_cast<int64_t>(idle * 1000)) + "}\n");
    } else if (now >= want.deadline) {
      pending_.reset();
      ArmFailed(want.epoch, "person_active");
    }
  }
  void ArmFailed(uint64_t epoch, const char* reason) {
    out_.push_back("{\"type\":\"arm_failed\",\"epoch\":" + std::to_string(epoch) + ",\"reason\":\"" + reason + "\"}\n");
  }

  struct Pending {
    uint64_t epoch;
    Policy policy;
    double quiet;
    double deadline;
  };

  static inline Brake* self_ = nullptr;
  const bool simulated_;
  DWORD hook_thread_id_ = 0;
  HHOOK mouse_hook_ = nullptr;
  HHOOK key_hook_ = nullptr;
  std::atomic<bool> hooked_{false};
  std::atomic<DWORD> last_hook_tick_{0};
  bool down_[256] = {};

  std::mutex lock_;
  std::condition_variable changed_;
  uint64_t last_motion_ = 0;
  BrakeDetector detector_;
  std::unique_ptr<Latch> latch_;
  std::optional<Pending> pending_;
  ULONG_PTR tag_ = 0;
  std::deque<std::string> out_;
  bool quitting_ = false;
};

inline int RunBrake(int argc, char** argv) {
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  return Brake(HasFlag(argc, argv, "--simulate")).Run();
}

}  // namespace screen_control
