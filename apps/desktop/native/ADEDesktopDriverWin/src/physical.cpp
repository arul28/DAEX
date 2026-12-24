// `--physical-screen --consent-file <path>`: one shared physical Windows
// console display, for the owner's paired controller devices.
//
// Isolated from the private/shared lane driver (`host.cpp` / `engine.cpp`):
// no host mutex, no child session, no parked windows, no loopback TCP socket.
// Binary framed H.264 video records leave exclusively on inherited FD 3;
// NDJSON requests, replies, and events speak the exact Mac physical protocol
// (`PhysicalScreenMode.swift` / `machineDesktopPhysical.ts`) on stdin/stdout.

#include "modes.h"
#include "capture.h"
#include "common.h"
#include "desk.h"
#include "physicalPolicy.h"
#include "physicalAudio.h"
#include "rdp.h"
#include "video.h"

#include <dwmapi.h>
#if defined(_M_X64) && !defined(_M_ARM64EC)
#include <emmintrin.h>
#endif
#include <fcntl.h>
#include <io.h>
#include <shellapi.h>
#include <stdlib.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cwchar>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <thread>
#include <vector>

#ifndef CREATE_WAITABLE_TIMER_HIGH_RESOLUTION
#define CREATE_WAITABLE_TIMER_HIGH_RESOLUTION 0x00000002
#endif

namespace ade {
namespace {

constexpr UINT kMsgRequest = WM_APP + 10;
constexpr UINT kMsgStdinClosed = WM_APP + 11;
constexpr UINT kMsgPipeBroken = WM_APP + 12;
constexpr UINT kMsgCaptureLocked = WM_APP + 13;
constexpr UINT kMsgCaptureError = WM_APP + 14;
constexpr UINT kMsgCtrlClose = WM_APP + 15;
constexpr UINT kMsgNoticeLost = WM_APP + 16;
constexpr UINT kMsgTrayCheck = WM_APP + 17;
constexpr UINT kMsgTrayIcon = WM_APP + 20;
constexpr UINT kTrayIconId = 1;
constexpr UINT_PTR kCheckTimerId = 1;
constexpr UINT kCheckIntervalMs = 500;
constexpr UINT kMenuStopSharingId = 1001;
constexpr size_t kMaxPendingLines = 128;
constexpr size_t kMaxConsentFileBytes = 64 * 1024;
constexpr size_t kMaxPipePendingBytes = 4 * 1024 * 1024;
constexpr size_t kTypeChunkChars = 24;
constexpr int kMaxConsecutiveCaptureErrors = 5;
constexpr int64_t kFitGuardHandshakeMs = 2000;
constexpr int64_t kFitGuardDisarmMs = 500;
constexpr int kFitGuardMaxLockWaits = 1200;
constexpr int kFitGuardMaxRestoreAttempts = 5;

std::atomic<HWND> gPhysicalControlWindow{nullptr};
std::atomic<bool> gPhysicalExited{false};

BOOL WINAPI physicalConsoleCtrlHandler(DWORD ctrlType) {
  switch (ctrlType) {
    case CTRL_C_EVENT:
    case CTRL_BREAK_EVENT:
    case CTRL_CLOSE_EVENT:
    case CTRL_LOGOFF_EVENT:
    case CTRL_SHUTDOWN_EVENT: {
      HWND hwnd = gPhysicalControlWindow.load();
      if (hwnd) {
        PostMessageW(hwnd, kMsgCtrlClose, 0, 0);
        const int64_t deadline = nowMs() + 1500;
        while (!gPhysicalExited.load() && nowMs() < deadline) {
          Sleep(20);
        }
      }
      return TRUE;
    }
    default:
      return FALSE;
  }
}

const wchar_t* const kControlClassName = L"DAEXPhysicalScreenControl";
const wchar_t* const kTrayClassName = L"DAEXPhysicalScreenTray";

double epochNowMs() {
  FILETIME ft{};
  GetSystemTimeAsFileTime(&ft);
  ULARGE_INTEGER ticks{};
  ticks.LowPart = ft.dwLowDateTime;
  ticks.HighPart = ft.dwHighDateTime;
  if (ticks.QuadPart < 116444736000000000ULL) return 0.0;
  return static_cast<double>((ticks.QuadPart - 116444736000000000ULL) / 10000ULL);
}

bool inConsoleSession() {
  const DWORD console = consoleSessionId();
  return console != 0xFFFFFFFFu && currentSessionId() == console;
}

bool isInputDesktopDefault() {
  HDESK desk = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
  if (!desk) return false;
  wchar_t name[128] = {};
  DWORD needed = 0;
  const bool ok = GetUserObjectInformationW(desk, UOI_NAME, name, sizeof(name), &needed) != FALSE;
  CloseDesktop(desk);
  return ok && _wcsicmp(name, L"Default") == 0;
}

bool isSessionLocked() {
  if (!inConsoleSession()) return true;
  if (consoleLocked()) return true;
  return !isInputDesktopDefault();
}

// Reads and validates the owner-only local consent file on disk. Rejects
// directories, reparse points/symlinks, oversized files, and malformed/expired
// JSON records.
std::optional<PhysicalConsent> readConsentFile(const std::wstring& path) {
  if (path.empty()) return std::nullopt;
  const DWORD attrs = GetFileAttributesW(path.c_str());
  if (attrs == INVALID_FILE_ATTRIBUTES) return std::nullopt;
  if ((attrs & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0) return std::nullopt;

  HANDLE file = CreateFileW(path.c_str(), GENERIC_READ,
                            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (file == INVALID_HANDLE_VALUE) return std::nullopt;
  struct FileCloser {
    HANDLE handle;
    ~FileCloser() { CloseHandle(handle); }
  } closer{file};

  BY_HANDLE_FILE_INFORMATION info{};
  if (!GetFileInformationByHandle(file, &info)) return std::nullopt;
  if ((info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0) return std::nullopt;

  LARGE_INTEGER size{};
  if (!GetFileSizeEx(file, &size) || size.QuadPart <= 0 || size.QuadPart > static_cast<LONGLONG>(kMaxConsentFileBytes)) {
    return std::nullopt;
  }

  std::string content(static_cast<size_t>(size.QuadPart), '\0');
  size_t total = 0;
  while (total < content.size()) {
    DWORD read = 0;
    if (!ReadFile(file, content.data() + total, static_cast<DWORD>(content.size() - total), &read, nullptr)) {
      return std::nullopt;
    }
    if (read == 0) break;
    total += read;
  }
  content.resize(total);
  return parsePhysicalConsent(content, epochNowMs());
}

void ignoreInvalidParam(const wchar_t*, const wchar_t*, const wchar_t*, unsigned int, uintptr_t) {}

// Acquires the Win32 handle inherited on CRT file descriptor 3. Called once
// during single-threaded startup before any worker thread starts. Fails closed
// unless FD 3 is an actual inherited pipe (never opens a socket or named pipe).
HANDLE acquireInheritedVideoPipe() {
#if defined(__MINGW32__)
  auto prev = _set_invalid_parameter_handler(ignoreInvalidParam);
#else
  auto prev = _set_thread_local_invalid_parameter_handler(ignoreInvalidParam);
#endif
  const intptr_t raw = _get_osfhandle(3);
  if (raw != -1 && raw != -2) {
    (void)_setmode(3, _O_BINARY);
  }
#if defined(__MINGW32__)
  _set_invalid_parameter_handler(prev);
#else
  _set_thread_local_invalid_parameter_handler(prev);
#endif
  if (raw == -1 || raw == -2) return INVALID_HANDLE_VALUE;
  HANDLE h = reinterpret_cast<HANDLE>(raw);
  if (!h || h == INVALID_HANDLE_VALUE) return INVALID_HANDLE_VALUE;
  if (GetFileType(h) != FILE_TYPE_PIPE) return INVALID_HANDLE_VALUE;
  return h;
}

double monitorScale(HMONITOR monitor) {
  using DpiForMonitorFn = HRESULT(WINAPI*)(HMONITOR, int, UINT*, UINT*);
  static const DpiForMonitorFn fn = []() -> DpiForMonitorFn {
    HMODULE shcore = LoadLibraryW(L"shcore.dll");
    return shcore ? reinterpret_cast<DpiForMonitorFn>(reinterpret_cast<void*>(GetProcAddress(shcore, "GetDpiForMonitor")))
                  : nullptr;
  }();
  UINT dpiX = 96;
  UINT dpiY = 96;
  if (fn && SUCCEEDED(fn(monitor, 0 /* MDT_EFFECTIVE_DPI */, &dpiX, &dpiY)) && dpiX >= 48) {
    return static_cast<double>(dpiX) / 96.0;
  }
  return 1.0;
}

std::map<std::wstring, std::string> queryFriendlyDisplayNames() {
  std::map<std::wstring, std::string> names;
  UINT32 pathCount = 0;
  UINT32 modeCount = 0;
  if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &pathCount, &modeCount) != ERROR_SUCCESS || pathCount == 0) {
    return names;
  }
  std::vector<DISPLAYCONFIG_PATH_INFO> paths(pathCount);
  std::vector<DISPLAYCONFIG_MODE_INFO> modes(modeCount);
  if (QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &pathCount, paths.data(), &modeCount, modes.data(), nullptr) !=
      ERROR_SUCCESS) {
    return names;
  }
  for (UINT32 i = 0; i < pathCount; ++i) {
    DISPLAYCONFIG_SOURCE_DEVICE_NAME sourceName{};
    sourceName.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
    sourceName.header.size = sizeof(sourceName);
    sourceName.header.adapterId = paths[i].sourceInfo.adapterId;
    sourceName.header.id = paths[i].sourceInfo.id;
    if (DisplayConfigGetDeviceInfo(&sourceName.header) != ERROR_SUCCESS) return {};

    DISPLAYCONFIG_TARGET_DEVICE_NAME targetName{};
    targetName.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
    targetName.header.size = sizeof(targetName);
    targetName.header.adapterId = paths[i].targetInfo.adapterId;
    targetName.header.id = paths[i].targetInfo.id;
    if (DisplayConfigGetDeviceInfo(&targetName.header) != ERROR_SUCCESS) continue;

    std::wstring friendly(targetName.monitorFriendlyDeviceName);
    if (!friendly.empty() && sourceName.viewGdiDeviceName[0] != L'\0') {
      names[sourceName.viewGdiDeviceName] = sanitizeNoticeLabel(narrow(friendly), "");
    }
  }
  return names;
}

struct PhysicalDisplay {
  HMONITOR monitor = nullptr;
  uint32_t id = 0;
  std::wstring deviceName;
  std::string name;
  PhysicalRect bounds;
  PhysicalRect workArea;
  double scale = 1.0;
  bool primary = false;
};

enum class DisplayDetails { Full, Input };

std::vector<PhysicalDisplay> enumeratePhysicalDisplays(DisplayDetails details = DisplayDetails::Full) {
  // Input still validates the live monitor id, bounds and display count.
  // Avoid querying the display driver for labels and DPI on every mouse move.
  std::map<std::wstring, std::string> friendlyNames;
  if (details == DisplayDetails::Full) friendlyNames = queryFriendlyDisplayNames();
  struct Context {
    std::vector<PhysicalDisplay> list;
    const std::map<std::wstring, std::string>* friendly;
  } ctx{{}, details == DisplayDetails::Full ? &friendlyNames : nullptr};

  EnumDisplayMonitors(
      nullptr, nullptr,
      [](HMONITOR monitor, HDC, LPRECT, LPARAM param) -> BOOL {
        auto* context = reinterpret_cast<Context*>(param);
        MONITORINFOEXW info{};
        info.cbSize = sizeof(info);
        if (!GetMonitorInfoW(monitor, &info)) return TRUE;
        PhysicalRect bounds{info.rcMonitor.left, info.rcMonitor.top, info.rcMonitor.right, info.rcMonitor.bottom};
        if (!bounds.valid()) return TRUE;

        PhysicalDisplay d;
        d.monitor = monitor;
        d.deviceName = info.szDevice;
        d.id = parseWindowsDisplayId(d.deviceName);
        d.bounds = bounds;
        d.workArea = PhysicalRect{info.rcWork.left, info.rcWork.top, info.rcWork.right, info.rcWork.bottom};
        if (!d.workArea.valid()) d.workArea = bounds;
        d.primary = (info.dwFlags & MONITORINFOF_PRIMARY) != 0;

        if (context->friendly) {
          d.scale = monitorScale(monitor);
          auto it = context->friendly->find(d.deviceName);
          if (it != context->friendly->end() && !it->second.empty()) {
            d.name = it->second;
          } else {
            d.name = d.primary ? "Primary Display" : ("Display " + std::to_string(d.id));
          }
        }
        context->list.push_back(std::move(d));
        return TRUE;
      },
      reinterpret_cast<LPARAM>(&ctx));

  // Ensure ids are unique even if a virtual/driver device omitted numeric suffixes.
  std::set<uint32_t> used;
  for (auto& d : ctx.list) {
    while (d.id == 0 || used.count(d.id) > 0) ++d.id;
    used.insert(d.id);
  }
  std::sort(ctx.list.begin(), ctx.list.end(), [](const PhysicalDisplay& a, const PhysicalDisplay& b) {
    if (a.primary != b.primary) return a.primary;
    return a.id < b.id;
  });
  return ctx.list;
}

// ---------------------------------------------------------------------------
// Primary display mode fit + out-of-process restoration guard
// ---------------------------------------------------------------------------

std::vector<PhysicalDisplayPathInfo> queryActiveDisplayPaths() {
  std::vector<PhysicalDisplayPathInfo> out;
  UINT32 pathCount = 0;
  UINT32 modeCount = 0;
  std::vector<DISPLAYCONFIG_PATH_INFO> paths;
  std::vector<DISPLAYCONFIG_MODE_INFO> modes;
  LONG status = ERROR_GEN_FAILURE;
  for (int attempt = 0; attempt < 3; ++attempt) {
    status = GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &pathCount, &modeCount);
    if (status != ERROR_SUCCESS || pathCount == 0) return out;
    paths.resize(pathCount);
    modes.resize(modeCount);
    status = QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &pathCount, paths.data(), &modeCount, modes.data(), nullptr);
    if (status == ERROR_SUCCESS) break;
    if (status != ERROR_INSUFFICIENT_BUFFER) return out;
  }
  if (status != ERROR_SUCCESS) return out;
  paths.resize(pathCount);
  modes.resize(modeCount);

  out.reserve(pathCount);
  for (UINT32 i = 0; i < pathCount; ++i) {
    const DISPLAYCONFIG_PATH_INFO& path = paths[i];
    if ((path.flags & DISPLAYCONFIG_PATH_ACTIVE) == 0) continue;

    DISPLAYCONFIG_SOURCE_DEVICE_NAME sourceName{};
    sourceName.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
    sourceName.header.size = sizeof(sourceName);
    sourceName.header.adapterId = path.sourceInfo.adapterId;
    sourceName.header.id = path.sourceInfo.id;
    if (DisplayConfigGetDeviceInfo(&sourceName.header) != ERROR_SUCCESS) return {};
    if (sourceName.viewGdiDeviceName[0] == L'\0') return {};

    PhysicalDisplayPathInfo info;
    info.gdiDeviceName = sourceName.viewGdiDeviceName;
    info.adapterLow = static_cast<uint32_t>(path.sourceInfo.adapterId.LowPart);
    info.adapterHigh = static_cast<int32_t>(path.sourceInfo.adapterId.HighPart);
    info.sourceId = path.sourceInfo.id;
    info.indirectVirtual = path.targetInfo.outputTechnology == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INDIRECT_VIRTUAL;
    const UINT32 modeIdx = path.sourceInfo.modeInfoIdx;
    if (modeIdx != DISPLAYCONFIG_PATH_MODE_IDX_INVALID && modeIdx < modes.size() &&
        modes[modeIdx].infoType == DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE) {
      info.hasPosition = true;
      info.posX = static_cast<int32_t>(modes[modeIdx].sourceMode.position.x);
      info.posY = static_cast<int32_t>(modes[modeIdx].sourceMode.position.y);
    }
    out.push_back(std::move(info));
  }
  return out;
}

bool isDisplayPrimaryDevice(const std::wstring& deviceName) {
  if (deviceName.empty()) return false;
  struct Context {
    const std::wstring* target;
    bool foundPrimary = false;
  } ctx{&deviceName, false};

  EnumDisplayMonitors(
      nullptr, nullptr,
      [](HMONITOR monitor, HDC, LPRECT, LPARAM param) -> BOOL {
        auto* context = reinterpret_cast<Context*>(param);
        MONITORINFOEXW info{};
        info.cbSize = sizeof(info);
        if (!GetMonitorInfoW(monitor, &info)) return TRUE;
        if (_wcsicmp(info.szDevice, context->target->c_str()) == 0) {
          context->foundPrimary = (info.dwFlags & MONITORINFOF_PRIMARY) != 0;
          return FALSE;
        }
        return TRUE;
      },
      reinterpret_cast<LPARAM>(&ctx));
  return ctx.foundPrimary;
}

// Queries active monitors attached to `deviceName`. Returns false if multiple
// active monitors share the device (cloned topology).
bool querySingleActiveMonitorId(const std::wstring& deviceName, std::wstring& idOut) {
  idOut.clear();
  if (deviceName.empty()) return false;
  int activeCount = 0;
  for (DWORD i = 0;; ++i) {
    DISPLAY_DEVICEW dd{};
    dd.cb = sizeof(dd);
    if (!EnumDisplayDevicesW(deviceName.c_str(), i, &dd, 0)) break;
    if ((dd.StateFlags & DISPLAY_DEVICE_ACTIVE) != 0) {
      ++activeCount;
      if (activeCount == 1 && dd.DeviceID[0] != L'\0') {
        idOut = dd.DeviceID;
      }
    }
  }
  return activeCount == 1 && !idOut.empty();
}

bool isDisplayPrimaryAndUncloned(const std::wstring& deviceName, std::wstring& monitorIdOut) {
  monitorIdOut.clear();
  if (!isDisplayPrimaryDevice(deviceName)) return false;
  if (!querySingleActiveMonitorId(deviceName, monitorIdOut)) return false;
  const auto activePaths = queryActiveDisplayPaths();
  return isUnclonedPhysicalDisplay(deviceName, activePaths);
}

PhysicalDisplayMode devModeToPhysicalMode(const DEVMODEW& dm) {
  PhysicalDisplayMode m;
  m.width = dm.dmPelsWidth;
  m.height = dm.dmPelsHeight;
  m.bitsPerPel = dm.dmBitsPerPel;
  m.frequency = dm.dmDisplayFrequency;
  m.orientation = (dm.dmFields & DM_DISPLAYORIENTATION) != 0 ? dm.dmDisplayOrientation : 0u;
  m.hasFixedOutput = (dm.dmFields & DM_DISPLAYFIXEDOUTPUT) != 0;
  m.fixedOutput = m.hasFixedOutput ? dm.dmDisplayFixedOutput : 0u;
  if ((dm.dmFields & DM_DISPLAYFLAGS) != 0) {
    m.interlaced = (dm.dmDisplayFlags & DM_INTERLACED) != 0;
#ifdef DM_GRAYSCALE
    m.grayscale = (dm.dmDisplayFlags & DM_GRAYSCALE) != 0;
#endif
  }
  return m;
}

DEVMODEW buildDevMode(const PhysicalDisplayMode& mode) {
  DEVMODEW dm{};
  dm.dmSize = sizeof(dm);
  // Never set DM_POSITION or CDS_UPDATEREGISTRY: preserve layout and registry.
  dm.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_BITSPERPEL | DM_DISPLAYFREQUENCY | DM_DISPLAYORIENTATION;
  dm.dmPelsWidth = mode.width;
  dm.dmPelsHeight = mode.height;
  dm.dmBitsPerPel = mode.bitsPerPel;
  dm.dmDisplayFrequency = mode.frequency;
  dm.dmDisplayOrientation = mode.orientation;
  if (mode.hasFixedOutput) {
    dm.dmFields |= DM_DISPLAYFIXEDOUTPUT;
    dm.dmDisplayFixedOutput = mode.fixedOutput;
  }
  return dm;
}

std::optional<PhysicalDisplayMode> readDisplayMode(const std::wstring& deviceName, DWORD modeNum) {
  if (deviceName.empty()) return std::nullopt;
  DEVMODEW dm{};
  dm.dmSize = sizeof(dm);
  if (!EnumDisplaySettingsExW(deviceName.c_str(), modeNum, &dm, 0)) return std::nullopt;
  const PhysicalDisplayMode parsed = devModeToPhysicalMode(dm);
  if (!parsed.valid()) return std::nullopt;
  return parsed;
}

std::vector<PhysicalDisplayMode> enumerateDisplayModes(const std::wstring& deviceName) {
  std::vector<PhysicalDisplayMode> modes;
  if (deviceName.empty()) return modes;
  for (DWORD i = 0;; ++i) {
    DEVMODEW dm{};
    dm.dmSize = sizeof(dm);
    if (!EnumDisplaySettingsExW(deviceName.c_str(), i, &dm, 0)) break;
    const PhysicalDisplayMode m = devModeToPhysicalMode(dm);
    if (m.valid()) modes.push_back(m);
  }
  return modes;
}

bool testDisplayMode(const std::wstring& deviceName, const PhysicalDisplayMode& mode) {
  DEVMODEW dm = buildDevMode(mode);
  return ChangeDisplaySettingsExW(deviceName.c_str(), &dm, nullptr, CDS_TEST, nullptr) == DISP_CHANGE_SUCCESSFUL;
}

bool applyFitDisplayMode(const std::wstring& deviceName, const PhysicalDisplayMode& mode) {
  DEVMODEW dm = buildDevMode(mode);
  // CDS_FULLSCREEN marks the mode temporary and never writes to the registry.
  return ChangeDisplaySettingsExW(deviceName.c_str(), &dm, nullptr, CDS_FULLSCREEN, nullptr) == DISP_CHANGE_SUCCESSFUL;
}

bool restoreOriginalDisplayMode(const std::wstring& deviceName, const PhysicalDisplayMode& original,
                                bool registryMatchesOriginal) {
  if (deviceName.empty() || !original.valid()) return false;
  if (registryMatchesOriginal) {
    const auto reg = readDisplayMode(deviceName, ENUM_REGISTRY_SETTINGS);
    if (reg.has_value() && reg->matchesActive(original)) {
      const LONG resetStatus = ChangeDisplaySettingsExW(deviceName.c_str(), nullptr, nullptr, 0, nullptr);
      const auto nowMode = readDisplayMode(deviceName, ENUM_CURRENT_SETTINGS);
      if (resetStatus == DISP_CHANGE_SUCCESSFUL && nowMode.has_value() && nowMode->matchesActive(original)) {
        return true;
      }
    }
  }
  DEVMODEW dm = buildDevMode(original);
  const LONG status = ChangeDisplaySettingsExW(deviceName.c_str(), &dm, nullptr, 0, nullptr);
  if (status == DISP_CHANGE_SUCCESSFUL) return true;
  const auto nowMode = readDisplayMode(deviceName, ENUM_CURRENT_SETTINGS);
  return nowMode.has_value() && nowMode->matchesActive(original);
}

bool canStillRestoreDisplayMode(const std::wstring& deviceName, const std::wstring& expectedMonitorId,
                                const PhysicalDisplayMode& applied) {
  std::wstring liveMonitorId;
  const bool primaryAndUncloned = isDisplayPrimaryAndUncloned(deviceName, liveMonitorId);
  const bool monitorIdMatches = !expectedMonitorId.empty() && _wcsicmp(expectedMonitorId.c_str(), liveMonitorId.c_str()) == 0;
  const auto current = readDisplayMode(deviceName, ENUM_CURRENT_SETTINGS);
  if (!current.has_value()) return false;
  return shouldRestorePhysicalDisplayMode(primaryAndUncloned, primaryAndUncloned, monitorIdMatches, *current, applied);
}

bool writeAllToPipe(HANDLE pipe, const std::string& text) {
  if (!pipe || pipe == INVALID_HANDLE_VALUE) return false;
  const char* ptr = text.data();
  size_t left = text.size();
  while (left > 0) {
    DWORD written = 0;
    if (!WriteFile(pipe, ptr, static_cast<DWORD>(left), &written, nullptr) || written == 0) {
      return false;
    }
    ptr += written;
    left -= written;
  }
  return true;
}

bool readLineFromPipeWithTimeout(HANDLE pipe, HANDLE process, std::string& buffer, std::string& lineOut,
                                 int64_t timeoutMs) {
  lineOut.clear();
  auto tryExtract = [&]() -> bool {
    const size_t nl = buffer.find('\n');
    if (nl == std::string::npos) return false;
    lineOut = buffer.substr(0, nl);
    if (!lineOut.empty() && lineOut.back() == '\r') lineOut.pop_back();
    buffer.erase(0, nl + 1);
    return true;
  };
  if (tryExtract()) return true;

  const int64_t deadline = nowMs() + timeoutMs;
  while (nowMs() < deadline) {
    DWORD avail = 0;
    if (!PeekNamedPipe(pipe, nullptr, 0, nullptr, &avail, nullptr)) {
      return tryExtract();
    }
    if (avail > 0) {
      char chunk[256];
      DWORD got = 0;
      const DWORD toRead = std::min<DWORD>(avail, static_cast<DWORD>(sizeof(chunk)));
      if (!ReadFile(pipe, chunk, toRead, &got, nullptr) || got == 0) {
        return tryExtract();
      }
      buffer.append(chunk, got);
      if (tryExtract()) return true;
      continue;
    }
    if (process && WaitForSingleObject(process, 0) == WAIT_OBJECT_0) {
      if (PeekNamedPipe(pipe, nullptr, 0, nullptr, &avail, nullptr) && avail > 0) continue;
      return tryExtract();
    }
    Sleep(10);
  }
  return tryExtract();
}

// Manages temporary display mode fit for the primary physical display and an
// out-of-process watchdog (`physical-fit-guard`) that restores the original
// mode if this process crashes or is forcefully terminated.
class PhysicalDisplayFit {
 public:
  PhysicalDisplayFit() = default;
  ~PhysicalDisplayFit() {
    restore();
    // If restoration is still pending (e.g. workstation locked at exit), close
    // our pipe handle without disarming so the guard completes restoration.
    releaseGuardHandlesWithoutDisarm();
  }

  bool isActive() const { return active_; }
  bool lostGuard() const { return active_ && (!guardProcess_ || WaitForSingleObject(guardProcess_, 0) != WAIT_TIMEOUT); }
  bool isRestorePending() const { return restorePending_; }
  const std::wstring& deviceName() const { return deviceName_; }
  std::optional<PhysicalFitSize> requestedFit() const { return active_ ? requestedFit_ : std::nullopt; }

  // Evaluates candidate modes and switches ONLY if primary, uncloned, a safe
  // mode genuinely improves aspect/size, CDS_TEST succeeds, and the out-of-
  // process restore guard arms cleanly. Returns true iff the mode changed.
  bool apply(const std::wstring& deviceName, const PhysicalFitSize& fit, bool exactOnly, const std::function<bool()>& authorized) {
    if (active_ || restorePending_) return false;
    if (deviceName.empty() || !inConsoleSession() || isSessionLocked()) return false;

    std::wstring monitorId;
    if (!isDisplayPrimaryAndUncloned(deviceName, monitorId)) return false;

    const auto original = readDisplayMode(deviceName, ENUM_CURRENT_SETTINGS);
    if (!original.has_value() || !original->valid()) return false;

    const auto registryMode = readDisplayMode(deviceName, ENUM_REGISTRY_SETTINGS);
    const bool registryMatchesOriginal = registryMode.has_value() && registryMode->matchesActive(*original);

    const auto availableModes = enumerateDisplayModes(deviceName);
    const auto ranked = rankPhysicalFitCandidates(*original, availableModes, fit, exactOnly);
    if (ranked.empty()) return false;

    std::optional<PhysicalDisplayMode> chosen;
    for (const auto& candidate : ranked) {
      if (testDisplayMode(deviceName, candidate)) {
        chosen = candidate;
        break;
      }
    }
    if (!chosen.has_value()) return false;

    // Never switch unless the crash-recovery guard is live and armed first.
    if (!spawnAndArmGuard(deviceName, monitorId, registryMatchesOriginal, *original, *chosen)) {
      logLine("physical display fit guard could not arm; staying on native mode");
      return false;
    }

    // The guard handshake can take seconds. A local change, lock or revocation
    // in that interval cancels the switch.
    if (!authorized() || isSessionLocked() || !canStillRestoreDisplayMode(deviceName, monitorId, *original) ||
        !applyFitDisplayMode(deviceName, *chosen)) {
      logLine("physical display fit switch failed; staying on native mode");
      disarmAndCloseGuard();
      return false;
    }

    const auto actual = readDisplayMode(deviceName, ENUM_CURRENT_SETTINGS);
    if (!actual.has_value() || !actual->sameResolution(*chosen) || !commitGuard(*actual)) {
      logLine("physical display fit verification or guard commit failed; restoring original mode");
      if (restoreOriginalDisplayMode(deviceName, *original, registryMatchesOriginal)) {
        disarmAndCloseGuard();
      } else {
        deviceName_ = deviceName;
        monitorDeviceId_ = monitorId;
        original_ = *original;
        applied_ = actual.has_value() ? *actual : *chosen;
        registryMatchesOriginal_ = registryMatchesOriginal;
        requestedFit_.reset();
        active_ = false;
        restorePending_ = true;
      }
      return false;
    }

    deviceName_ = deviceName;
    monitorDeviceId_ = monitorId;
    original_ = *original;
    applied_ = *actual;
    requestedFit_ = fit;
    registryMatchesOriginal_ = registryMatchesOriginal;
    active_ = true;
    restorePending_ = false;
    return true;
  }

  // Detects manual user changes to display mode/topology while unlocked and
  // immediately disarms the guard so manual changes are never overwritten.
  bool checkManualChange() {
    if (!active_) return false;
    if (!inConsoleSession() || isSessionLocked()) return false;
    if (!canStillRestoreDisplayMode(deviceName_, monitorDeviceId_, applied_)) {
      logLine("physical display changed manually; disarming fit restore");
      disarmAndCloseGuard();
      clearState();
      return true;
    }
    return false;
  }

  // Restores the original display mode unless the user changed the display
  // manually. Returns true iff the mode was restored right now.
  bool restore() {
    if (!active_ && !restorePending_) return false;

    // Check lock state BEFORE QueryDisplayConfig (which can fail while locked).
    if (!inConsoleSession() || isSessionLocked()) {
      active_ = false;
      restorePending_ = true;
      return false;
    }

    if (!canStillRestoreDisplayMode(deviceName_, monitorDeviceId_, applied_)) {
      logLine("physical display changed manually or topology changed; skipping restore");
      disarmAndCloseGuard();
      clearState();
      return false;
    }

    if (restoreOriginalDisplayMode(deviceName_, original_, registryMatchesOriginal_)) {
      disarmAndCloseGuard();
      clearState();
      return true;
    }

    // Re-check in case another change happened concurrently.
    if (!canStillRestoreDisplayMode(deviceName_, monitorDeviceId_, applied_)) {
      disarmAndCloseGuard();
      clearState();
      return false;
    }

    // Keep guard armed so unlock or exit still restores safely.
    active_ = false;
    restorePending_ = true;
    return false;
  }

 private:
  void clearState() {
    active_ = false;
    restorePending_ = false;
    deviceName_.clear();
    monitorDeviceId_.clear();
    original_ = {};
    applied_ = {};
    requestedFit_.reset();
    registryMatchesOriginal_ = false;
  }

  void closeHandleIfValid(HANDLE& h) {
    if (h && h != INVALID_HANDLE_VALUE) {
      CloseHandle(h);
    }
    h = nullptr;
  }

  void releaseGuardHandlesWithoutDisarm() {
    closeHandleIfValid(guardInWrite_);
    closeHandleIfValid(guardOutRead_);
    closeHandleIfValid(guardProcess_);
    guardReadBuffer_.clear();
  }

  void killAndCloseGuard() {
    closeHandleIfValid(guardInWrite_);
    closeHandleIfValid(guardOutRead_);
    if (guardProcess_) {
      if (WaitForSingleObject(guardProcess_, 250) != WAIT_OBJECT_0) {
        TerminateProcess(guardProcess_, 1);
      }
      CloseHandle(guardProcess_);
      guardProcess_ = nullptr;
    }
    guardReadBuffer_.clear();
  }

  void disarmAndCloseGuard() {
    if (guardInWrite_) {
      Json msg = Json::object();
      msg["op"] = "disarm";
      (void)writeAllToPipe(guardInWrite_, msg.dump() + "\n");
      if (guardOutRead_) {
        std::string ack;
        (void)readLineFromPipeWithTimeout(guardOutRead_, guardProcess_, guardReadBuffer_, ack, kFitGuardDisarmMs);
      }
    }
    closeHandleIfValid(guardInWrite_);
    closeHandleIfValid(guardOutRead_);
    if (guardProcess_) {
      WaitForSingleObject(guardProcess_, 250);
      CloseHandle(guardProcess_);
      guardProcess_ = nullptr;
    }
    guardReadBuffer_.clear();
  }

  bool spawnAndArmGuard(const std::wstring& deviceName, const std::wstring& monitorId, bool registryMatches,
                        const PhysicalDisplayMode& original, const PhysicalDisplayMode& plannedApplied) {
    killAndCloseGuard();

    const std::wstring binary = exePath();
    if (binary.empty()) return false;

    HANDLE childInRead = nullptr;
    HANDLE parentInWrite = nullptr;
    HANDLE parentOutRead = nullptr;
    HANDLE childOutWrite = nullptr;
    SECURITY_ATTRIBUTES sa{};
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = FALSE;
    if (!CreatePipe(&childInRead, &parentInWrite, &sa, 0)) return false;
    if (!CreatePipe(&parentOutRead, &childOutWrite, &sa, 0)) {
      CloseHandle(childInRead);
      CloseHandle(parentInWrite);
      return false;
    }

    auto cleanupLocalPipes = [&]() {
      if (childInRead) CloseHandle(childInRead);
      if (parentInWrite) CloseHandle(parentInWrite);
      if (parentOutRead) CloseHandle(parentOutRead);
      if (childOutWrite) CloseHandle(childOutWrite);
    };

    if (!SetHandleInformation(childInRead, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) ||
        !SetHandleInformation(childOutWrite, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) {
      cleanupLocalPipes();
      return false;
    }

    // Inherit ONLY the guard's dedicated stdin/stdout pipe ends (never FD 3 or parent stdio).
    SIZE_T attrSize = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &attrSize);
    if (attrSize == 0) {
      cleanupLocalPipes();
      return false;
    }
    std::vector<uint8_t> attrBuffer(attrSize);
    auto* attrList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attrBuffer.data());
    if (!InitializeProcThreadAttributeList(attrList, 1, 0, &attrSize)) {
      cleanupLocalPipes();
      return false;
    }
    struct AttrGuard {
      LPPROC_THREAD_ATTRIBUTE_LIST list;
      ~AttrGuard() { DeleteProcThreadAttributeList(list); }
    } attrGuard{attrList};

    HANDLE inheritHandles[2] = {childInRead, childOutWrite};
    if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inheritHandles, sizeof(inheritHandles),
                                   nullptr, nullptr)) {
      cleanupLocalPipes();
      return false;
    }

    STARTUPINFOEXW si{};
    si.StartupInfo.cb = sizeof(si);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = childInRead;
    si.StartupInfo.hStdOutput = childOutWrite;
    si.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
    si.lpAttributeList = attrList;

    PROCESS_INFORMATION pi{};
    std::wstring cmd = L"\"" + binary + L"\" physical-fit-guard";
    const DWORD baseFlags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | EXTENDED_STARTUPINFO_PRESENT;
    BOOL created = CreateProcessW(binary.c_str(), cmd.data(), nullptr, nullptr, TRUE,
                                  baseFlags | CREATE_BREAKAWAY_FROM_JOB, nullptr, nullptr, &si.StartupInfo, &pi);
    if (!created && GetLastError() == ERROR_ACCESS_DENIED) {
      cmd = L"\"" + binary + L"\" physical-fit-guard";
      created = CreateProcessW(binary.c_str(), cmd.data(), nullptr, nullptr, TRUE, baseFlags, nullptr, nullptr,
                               &si.StartupInfo, &pi);
    }

    CloseHandle(childInRead);
    CloseHandle(childOutWrite);
    childInRead = nullptr;
    childOutWrite = nullptr;

    if (!created) {
      CloseHandle(parentInWrite);
      CloseHandle(parentOutRead);
      return false;
    }
    CloseHandle(pi.hThread);

    guardInWrite_ = parentInWrite;
    guardOutRead_ = parentOutRead;
    guardProcess_ = pi.hProcess;
    guardReadBuffer_.clear();

    std::string reply;
    if (!readLineFromPipeWithTimeout(guardOutRead_, guardProcess_, guardReadBuffer_, reply, kFitGuardHandshakeMs) ||
        reply != "ready") {
      killAndCloseGuard();
      return false;
    }

    Json arm = Json::object();
    arm["op"] = "arm";
    arm["device"] = narrow(deviceName);
    arm["monitorId"] = narrow(monitorId);
    arm["registryMatches"] = registryMatches;
    arm["original"] = serializePhysicalDisplayMode(original);
    arm["applied"] = serializePhysicalDisplayMode(plannedApplied);
    if (!writeAllToPipe(guardInWrite_, arm.dump() + "\n") ||
        !readLineFromPipeWithTimeout(guardOutRead_, guardProcess_, guardReadBuffer_, reply, kFitGuardHandshakeMs) ||
        reply != "armed") {
      killAndCloseGuard();
      return false;
    }
    return true;
  }

  bool commitGuard(const PhysicalDisplayMode& actualApplied) {
    if (!guardInWrite_ || !guardOutRead_) return false;
    Json msg = Json::object();
    msg["op"] = "commit";
    msg["applied"] = serializePhysicalDisplayMode(actualApplied);
    std::string reply;
    return writeAllToPipe(guardInWrite_, msg.dump() + "\n") &&
           readLineFromPipeWithTimeout(guardOutRead_, guardProcess_, guardReadBuffer_, reply, kFitGuardHandshakeMs) &&
           reply == "committed";
  }

  bool active_ = false;
  bool restorePending_ = false;
  std::wstring deviceName_;
  std::wstring monitorDeviceId_;
  PhysicalDisplayMode original_{};
  PhysicalDisplayMode applied_{};
  std::optional<PhysicalFitSize> requestedFit_;
  bool registryMatchesOriginal_ = false;

  HANDLE guardInWrite_ = nullptr;
  HANDLE guardOutRead_ = nullptr;
  HANDLE guardProcess_ = nullptr;
  std::string guardReadBuffer_;
};

// Bilinear downscale for high-DPI displays exceeding kPhysicalMaxCaptureSide.
void scaleBgra(const Frame& src, Frame& dst, int dstW, int dstH) {
  if (src.empty() || dstW <= 0 || dstH <= 0) return;
  if (dst.width != dstW || dst.height != dstH) dst.resize(dstW, dstH);
  // At half size the bilinear sample is exactly the center of four pixels.
  // Round once, matching lround below without floating point per channel.
  if (src.width == 2 * dstW && src.height == 2 * dstH) {
    const size_t stride = static_cast<size_t>(src.width) * 4;
    for (int y = 0; y < dstH; ++y) {
      const auto* top = src.bgra.data() + 2 * y * stride;
      const auto* bottom = top + stride;
      auto* out = dst.bgra.data() + static_cast<size_t>(y) * dstW * 4;
      int x = 0;
#if defined(_M_X64) && !defined(_M_ARM64EC)
      // SSE2 is baseline on x64. Widen before summing: two successive
      // rounded byte averages can brighten a pixel by one.
      const auto twoPixels = [](const uint8_t* a, const uint8_t* b) {
        const auto t = _mm_loadu_si128(reinterpret_cast<const __m128i*>(a));
        const auto u = _mm_loadu_si128(reinterpret_cast<const __m128i*>(b));
        const auto zero = _mm_setzero_si128();
        const auto lo = _mm_add_epi16(_mm_unpacklo_epi8(t, zero), _mm_unpacklo_epi8(u, zero));
        const auto hi = _mm_add_epi16(_mm_unpackhi_epi8(t, zero), _mm_unpackhi_epi8(u, zero));
        const auto sum = _mm_add_epi16(_mm_unpacklo_epi64(lo, hi), _mm_unpackhi_epi64(lo, hi));
        return _mm_srli_epi16(_mm_add_epi16(sum, _mm_set1_epi16(2)), 2);
      };
      for (; x + 4 <= dstW; x += 4, top += 32, bottom += 32, out += 16) {
        const auto pixels = _mm_packus_epi16(twoPixels(top, bottom), twoPixels(top + 16, bottom + 16));
        _mm_storeu_si128(reinterpret_cast<__m128i*>(out), _mm_or_si128(pixels, _mm_slli_epi32(_mm_set1_epi32(255), 24)));
      }
#endif
      for (; x < dstW; ++x, top += 8, bottom += 8, out += 4) {
        for (int c = 0; c < 3; ++c) {
          out[c] = static_cast<uint8_t>((top[c] + top[c + 4] + bottom[c] + bottom[c + 4] + 2) >> 2);
        }
        out[3] = 255;
      }
    }
    return;
  }
#if defined(_M_X64) && !defined(_M_ARM64EC)
  // 3840x2160 -> 2560x1440. Each 3x3 block produces 2x2 pixels with
  // bilinear weights 3:1 and 1:3 on both axes. Round only after both passes.
  if (src.width * 2 == dstW * 3 && src.height * 2 == dstH * 3) {
    const size_t stride = static_cast<size_t>(src.width) * 4;
    const size_t outStride = static_cast<size_t>(dstW) * 4;
    const auto triple = [](__m128i v) { return _mm_add_epi16(v, _mm_slli_epi16(v, 1)); };
    const auto pair = [&](const uint8_t* row) {
      // Two overlapping 8-byte loads stay inside the three source pixels.
      const auto left = _mm_loadl_epi64(reinterpret_cast<const __m128i*>(row));
      const auto right = _mm_loadl_epi64(reinterpret_cast<const __m128i*>(row + 4));
      const auto bgra = _mm_unpacklo_epi64(left, right);
      const auto outer = _mm_shuffle_epi32(bgra, _MM_SHUFFLE(0, 0, 3, 0));
      const auto inner = _mm_shuffle_epi32(bgra, _MM_SHUFFLE(0, 0, 1, 1));
      return _mm_add_epi16(triple(_mm_unpacklo_epi8(outer, _mm_setzero_si128())),
                           _mm_unpacklo_epi8(inner, _mm_setzero_si128()));
    };
    const auto write = [&](uint8_t* out, __m128i edge, __m128i middle) {
      const auto rgb = _mm_srli_epi16(_mm_add_epi16(triple(edge), middle), 4);
      const auto pixels = _mm_or_si128(_mm_packus_epi16(rgb, rgb), _mm_slli_epi32(_mm_set1_epi32(255), 24));
      _mm_storel_epi64(reinterpret_cast<__m128i*>(out), pixels);
    };
    for (int y = 0; y < dstH; y += 2) {
      auto* in = src.bgra.data() + (y / 2) * 3 * stride;
      auto* out = dst.bgra.data() + y * outStride;
      for (int x = 0; x < dstW; x += 2, in += 12, out += 8) {
        const auto middle = _mm_add_epi16(pair(in + stride), _mm_set1_epi16(8));
        write(out, pair(in), middle);
        write(out + outStride, pair(in + 2 * stride), middle);
      }
    }
    return;
  }
#endif

  const double scaleX = static_cast<double>(src.width) / static_cast<double>(dstW);
  const double scaleY = static_cast<double>(src.height) / static_cast<double>(dstH);
  // The same horizontal sample positions apply to every scanline.
  struct Column {
    int left;
    int right;
    double weight;
  };
  std::vector<Column> columns;
  columns.reserve(dstW);
  for (int x = 0; x < dstW; ++x) {
    const double sx = (static_cast<double>(x) + 0.5) * scaleX - 0.5;
    const int left = std::clamp(static_cast<int>(std::floor(sx)), 0, src.width - 1);
    columns.push_back({left * 4, std::min(left + 1, src.width - 1) * 4, std::clamp(sx - left, 0.0, 1.0)});
  }
  const int maxSy = src.height - 1;
  for (int y = 0; y < dstH; ++y) {
    const double sy = (static_cast<double>(y) + 0.5) * scaleY - 0.5;
    const int y0 = std::clamp(static_cast<int>(std::floor(sy)), 0, maxSy);
    const int y1 = std::min(y0 + 1, maxSy);
    const double fy = std::clamp(sy - static_cast<double>(y0), 0.0, 1.0);
    const uint8_t* row0 = src.bgra.data() + static_cast<size_t>(y0) * src.width * 4;
    const uint8_t* row1 = src.bgra.data() + static_cast<size_t>(y1) * src.width * 4;
    uint8_t* out = dst.bgra.data() + static_cast<size_t>(y) * dstW * 4;
    for (int x = 0; x < dstW; ++x) {
      const auto& [left, right, fx] = columns[x];
      const uint8_t* p00 = row0 + left;
      const uint8_t* p10 = row0 + right;
      const uint8_t* p01 = row1 + left;
      const uint8_t* p11 = row1 + right;
      for (int c = 0; c < 3; ++c) {
        const double top = p00[c] * (1.0 - fx) + p10[c] * fx;
        const double bot = p01[c] * (1.0 - fx) + p11[c] * fx;
        // A convex combination of bytes stays in [0, 255].
        const double value = top * (1.0 - fy) + bot * fy;
        const int whole = static_cast<int>(value);
        out[x * 4 + c] = static_cast<uint8_t>(whole + (value - whole >= 0.5));
      }
      out[x * 4 + 3] = 255;
    }
  }
}

// ---------------------------------------------------------------------------
// Inherited FD 3 framed record writer
// ---------------------------------------------------------------------------

class PhysicalRecordPipe {
 public:
  PhysicalRecordPipe(HANDLE pipe, std::function<void()> onBroken)
      : pipe_(pipe), onBroken_(std::move(onBroken)) {
    if (valid()) {
      writer_ = std::thread([this] { writeLoop(); });
    }
  }

  ~PhysicalRecordPipe() { shutdown(); }

  bool valid() const { return pipe_ != nullptr && pipe_ != INVALID_HANDLE_VALUE; }

  // Disabling output immediately drops all queued frames so lock, disconnect,
  // revoke, or stream.stop never leaks buffered video bytes to FD 3.
  void setOutputEnabled(bool enabled) {
    std::lock_guard<std::mutex> lock(mutex_);
    outputEnabled_ = enabled;
    if (!enabled) {
      queue_.clear();
      pendingBytes_ = 0;
      awaitingKeyframe_ = false;
    }
  }

  // Sound has no frame dependencies. Drop late packets independently so
  // they cannot trigger a video keyframe wait or crowd out input feedback.
  void sendAudio(const uint8_t* bytes, size_t size) {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      if (stopping_ || broken_ || !outputEnabled_ || pendingBytes_ >= 64 * 1024) return;
      queue_.push_back(encodePhysicalVideoRecord(kPhysicalVideoTypeSystemAudio, false, bytes, size));
      pendingBytes_ += queue_.back().size();
    }
    cv_.notify_one();
  }

  void discardAudio() {
    std::lock_guard<std::mutex> lock(mutex_);
    std::erase_if(queue_, [this](const auto& record) {
      if (record.size() < kPhysicalVideoHeaderBytes || record[4] != kPhysicalVideoTypeSystemAudio) return false;
      pendingBytes_ -= record.size();
      return true;
    });
  }

  bool needsRecovery() {
    std::lock_guard<std::mutex> lock(mutex_);
    return awaitingKeyframe_ && pendingBytes_ < kMaxPipePendingBytes / 4;
  }

  void send(std::vector<uint8_t> record, bool keyframe, bool config) {
    if (!valid() || record.empty()) return;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      if (stopping_ || broken_ || !outputEnabled_) return;
      if (!config) {
        if (awaitingKeyframe_ && !keyframe) return;
        if (pendingBytes_ + record.size() > kMaxPipePendingBytes) {
          awaitingKeyframe_ = true;
          return;
        }
        awaitingKeyframe_ = false;
      }
      pendingBytes_ += record.size();
      queue_.push_back(std::move(record));
    }
    cv_.notify_one();
  }

  void shutdown() {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      if (stopping_) return;
      stopping_ = true;
      outputEnabled_ = false;
      queue_.clear();
      pendingBytes_ = 0;
    }
    cv_.notify_all();
    if (writer_.joinable() && writer_.get_id() != std::this_thread::get_id()) {
      writer_.join();
    }
  }

 private:
  void writeLoop() {
    for (;;) {
      std::vector<uint8_t> next;
      {
        std::unique_lock<std::mutex> lock(mutex_);
        cv_.wait(lock, [this] { return stopping_ || broken_ || !queue_.empty(); });
        if (stopping_ || broken_) break;
        next = std::move(queue_.front());
        queue_.pop_front();
        pendingBytes_ -= next.size();
        if (!outputEnabled_) continue;
      }
      const uint8_t* ptr = next.data();
      size_t left = next.size();
      bool ok = true;
      while (left > 0) {
        DWORD written = 0;
        if (!WriteFile(pipe_, ptr, static_cast<DWORD>(left), &written, nullptr) || written == 0) {
          ok = false;
          break;
        }
        ptr += written;
        left -= written;
      }
      if (!ok) {
        bool notify = false;
        {
          std::lock_guard<std::mutex> lock(mutex_);
          if (!broken_) {
            broken_ = true;
            outputEnabled_ = false;
            queue_.clear();
            pendingBytes_ = 0;
            notify = !stopping_;
          }
        }
        if (notify && onBroken_) onBroken_();
        break;
      }
    }
  }

  HANDLE pipe_ = INVALID_HANDLE_VALUE;
  std::function<void()> onBroken_;
  std::mutex mutex_;
  std::condition_variable cv_;
  std::deque<std::vector<uint8_t>> queue_;
  size_t pendingBytes_ = 0;
  bool awaitingKeyframe_ = false;
  bool outputEnabled_ = false;
  bool broken_ = false;
  bool stopping_ = false;
  std::thread writer_;
};

// ---------------------------------------------------------------------------
// Persistent Windows notification area status icon + "Stop sharing" menu
// ---------------------------------------------------------------------------

HICON createSharingTrayIcon(bool& ownsIcon) {
  ownsIcon = false;
  const int size = std::clamp(std::max(GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON)), 16, 64);

  BITMAPINFO bi{};
  bi.bmiHeader.biSize = sizeof(bi.bmiHeader);
  bi.bmiHeader.biWidth = size;
  bi.bmiHeader.biHeight = -size;  // top-down 32bpp BGRA
  bi.bmiHeader.biPlanes = 1;
  bi.bmiHeader.biBitCount = 32;
  bi.bmiHeader.biCompression = BI_RGB;

  void* bits = nullptr;
  HDC screenDc = GetDC(nullptr);
  HBITMAP colorBmp = CreateDIBSection(screenDc, &bi, DIB_RGB_COLORS, &bits, nullptr, 0);
  if (screenDc) ReleaseDC(nullptr, screenDc);

  if (colorBmp && bits) {
    auto* pixels = static_cast<uint8_t*>(bits);
    // CreateBitmap monochrome rows are WORD-aligned (2-byte stride).
    const size_t maskStride = static_cast<size_t>(((size + 15) / 16) * 2);
    std::vector<uint8_t> maskBits(maskStride * static_cast<size_t>(size), 0xFF);

    const double center = (static_cast<double>(size) - 1.0) * 0.5;
    const double outerR = static_cast<double>(size) * 0.44;
    const double ringWidth = std::max(1.25, static_cast<double>(size) * 0.09);
    const double innerR = outerR - ringWidth;

    for (int y = 0; y < size; ++y) {
      for (int x = 0; x < size; ++x) {
        const double dx = static_cast<double>(x) - center;
        const double dy = static_cast<double>(y) - center;
        const double dist = std::hypot(dx, dy);

        const double outerAlpha = std::clamp(outerR + 0.5 - dist, 0.0, 1.0);
        const double innerMix = std::clamp(innerR + 0.5 - dist, 0.0, 1.0);

        // Crisp white ring surrounding a red active-sharing indicator dot.
        const double r = 255.0 * (1.0 - innerMix) + 239.0 * innerMix;
        const double g = 255.0 * (1.0 - innerMix) + 68.0 * innerMix;
        const double b = 255.0 * (1.0 - innerMix) + 68.0 * innerMix;

        const uint8_t a = static_cast<uint8_t>(std::clamp(std::lround(outerAlpha * 255.0), 0L, 255L));
        const size_t idx = (static_cast<size_t>(y) * static_cast<size_t>(size) + static_cast<size_t>(x)) * 4;
        pixels[idx + 0] = static_cast<uint8_t>(std::clamp(std::lround(b * outerAlpha), 0L, 255L));
        pixels[idx + 1] = static_cast<uint8_t>(std::clamp(std::lround(g * outerAlpha), 0L, 255L));
        pixels[idx + 2] = static_cast<uint8_t>(std::clamp(std::lround(r * outerAlpha), 0L, 255L));
        pixels[idx + 3] = a;

        if (a > 0) {
          maskBits[static_cast<size_t>(y) * maskStride + static_cast<size_t>(x / 8)] &=
              static_cast<uint8_t>(~(0x80u >> (x & 7)));
        }
      }
    }

    HBITMAP maskBmp = CreateBitmap(size, size, 1, 1, maskBits.data());
    HICON icon = nullptr;
    if (maskBmp) {
      ICONINFO ii{};
      ii.fIcon = TRUE;
      ii.hbmMask = maskBmp;
      ii.hbmColor = colorBmp;
      icon = CreateIconIndirect(&ii);
      DeleteObject(maskBmp);
    }
    DeleteObject(colorBmp);
    if (icon) {
      ownsIcon = true;
      return icon;
    }
  } else if (colorBmp) {
    DeleteObject(colorBmp);
  }

  HICON fallback = LoadIconW(nullptr, IDI_SHIELD);
  if (!fallback) fallback = LoadIconW(nullptr, IDI_INFORMATION);
  return fallback;
}

std::wstring buildTrayTipWide(const std::string& message) {
  std::wstring tip = widen(truncatePhysicalTrayTip(message, kPhysicalMaxTrayTipChars));
  if (tip.size() > kPhysicalMaxTrayTipChars) tip.resize(kPhysicalMaxTrayTipChars);
  // Avoid leaving an orphaned UTF-16 high surrogate at the end.
  if (!tip.empty() && tip.back() >= L'\xD800' && tip.back() <= L'\xDBFF') {
    tip.pop_back();
  }
  return tip;
}

void copyTrayTip(NOTIFYICONDATAW& nid, const std::wstring& tip) {
  constexpr size_t kMaxWide = (sizeof(nid.szTip) / sizeof(nid.szTip[0])) - 1;
  const size_t n = std::min(tip.size(), kMaxWide);
  if (n > 0) std::wmemcpy(nid.szTip, tip.c_str(), n);
  nid.szTip[n] = L'\0';
}

class PhysicalNotice {
 public:
  PhysicalNotice(std::function<void()> onStop, std::function<void()> onLost)
      : onStop_(std::move(onStop)),
        onLost_(std::move(onLost)),
        taskbarCreatedMsg_(RegisterWindowMessageW(L"TaskbarCreated")) {}
  ~PhysicalNotice() { close(); }

  // Adds or verifies/updates the persistent Windows notification area status
  // icon. Fails closed (returns false) if the notification area is unavailable
  // or the icon was lost.
  bool show(const std::string& message) {
    if (!ensureWindow() || !ensureIcon()) {
      close();
      return false;
    }
    HWND currentTray = FindWindowW(L"Shell_TrayWnd", nullptr);
    if (!currentTray || !IsWindow(currentTray)) {
      close();
      return false;
    }

    const std::wstring tip = buildTrayTipWide(message);
    if (!added_) {
      if (!addIconToTray(currentTray, tip)) {
        close();
        return false;
      }
      text_ = message;
      tip_ = tip;
      return isShowing();
    }

    if (trayWindow_.load() != currentTray) {
      close();
      return false;
    }

    NOTIFYICONDATAW nid{};
    nid.cbSize = sizeof(nid);
    nid.hWnd = hwnd_;
    nid.uID = kTrayIconId;
    if (message != text_) {
      nid.uFlags = NIF_TIP | (v4Enabled_ ? NIF_SHOWTIP : 0u);
      copyTrayTip(nid, tip);
    } else {
      // Idempotent ping with zero tooltip/icon churn to confirm Explorer still
      // owns our registered tray icon.
      nid.uFlags = NIF_MESSAGE;
      nid.uCallbackMessage = kMsgTrayIcon;
    }
    if (!Shell_NotifyIconW(NIM_MODIFY, &nid)) {
      close();
      return false;
    }
    if (message != text_) {
      text_ = message;
      tip_ = tip;
    }
    return isShowing();
  }

  bool isShowing() const {
    if (!added_ || !trayAlive_.load() || !hwnd_ || !IsWindow(hwnd_)) return false;
    HWND expected = trayWindow_.load();
    if (!expected) return false;
    HWND current = FindWindowW(L"Shell_TrayWnd", nullptr);
    return current != nullptr && current == expected && IsWindow(current);
  }

  // Thread-safe fast check called from the video capture thread.
  bool isLiveForCapture() const {
    if (!trayAlive_.load()) return false;
    HWND expected = trayWindow_.load();
    if (!expected) return false;
    HWND current = FindWindowW(L"Shell_TrayWnd", nullptr);
    return current != nullptr && current == expected && IsWindow(current);
  }

  bool isMenuOpen() const { return menuOpen_; }
  uint32_t trayOwnerPid() const { return trayPid_.load(); }

  std::optional<PhysicalRect> trayIconRect() const {
    if (!added_ || !hwnd_ || !IsWindow(hwnd_)) return std::nullopt;
    NOTIFYICONIDENTIFIER ident{};
    ident.cbSize = sizeof(ident);
    ident.hWnd = hwnd_;
    ident.uID = kTrayIconId;
    RECT r{};
    if (FAILED(Shell_NotifyIconGetRect(&ident, &r))) return std::nullopt;
    PhysicalRect rect{r.left, r.top, r.right, r.bottom};
    return rect.valid() ? std::optional<PhysicalRect>(rect) : std::nullopt;
  }

  void close() {
    const bool wasClosing = closing_;
    closing_ = true;
    if (menuOpen_) {
      EndMenu();
    }
    removeTrayIcon();
    trayAlive_.store(false);
    trayWindow_.store(nullptr);
    trayPid_.store(0);
    text_.clear();
    tip_.clear();
    if (!menuOpen_) {
      destroyWindow();
      destroyIcon();
      closing_ = wasClosing;
    }
  }

  // Pumps pending messages for the hidden tray window only (never re-entering
  // stdin request dispatch) so a Stop click or tray loss cancels a drag or
  // type immediately.
  void pumpMessages() {
    if (!hwnd_ || !IsWindow(hwnd_)) return;
    MSG msg{};
    while (hwnd_ && IsWindow(hwnd_) && PeekMessageW(&msg, hwnd_, 0, 0, PM_REMOVE)) {
      TranslateMessage(&msg);
      DispatchMessageW(&msg);
    }
  }

 private:
  static bool ensureClass() {
    static bool registered = false;
    if (registered) return true;
    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = &PhysicalNotice::wndProc;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = kTrayClassName;
    registered = RegisterClassExW(&wc) != 0 || GetLastError() == ERROR_CLASS_ALREADY_EXISTS;
    return registered;
  }

  bool ensureWindow() {
    if (hwnd_ && IsWindow(hwnd_)) return true;
    if (!ensureClass()) return false;
    // Hidden top-level window (not HWND_MESSAGE) so it receives TaskbarCreated
    // broadcasts if Explorer rebuilds the taskbar. Never shown on screen.
    hwnd_ = CreateWindowExW(0, kTrayClassName, L"DAEX screen sharing", WS_OVERLAPPED, 0, 0, 0, 0, nullptr, nullptr,
                            GetModuleHandleW(nullptr), this);
    return hwnd_ != nullptr;
  }

  bool ensureIcon() {
    if (icon_) return true;
    icon_ = createSharingTrayIcon(ownsIcon_);
    return icon_ != nullptr;
  }

  void destroyWindow() {
    if (hwnd_) {
      if (IsWindow(hwnd_)) {
        SetWindowLongPtrW(hwnd_, GWLP_USERDATA, 0);
        DestroyWindow(hwnd_);
      }
      hwnd_ = nullptr;
    }
  }

  void destroyIcon() {
    if (icon_) {
      if (ownsIcon_) DestroyIcon(icon_);
      icon_ = nullptr;
      ownsIcon_ = false;
    }
  }

  void removeTrayIcon() {
    if (added_ && hwnd_ && IsWindow(hwnd_)) {
      NOTIFYICONDATAW nid{};
      nid.cbSize = sizeof(nid);
      nid.hWnd = hwnd_;
      nid.uID = kTrayIconId;
      Shell_NotifyIconW(NIM_DELETE, &nid);
    }
    added_ = false;
    v4Enabled_ = false;
  }

  bool addIconToTray(HWND currentTray, const std::wstring& tip) {
    NOTIFYICONDATAW nid{};
    nid.cbSize = sizeof(nid);
    nid.hWnd = hwnd_;
    nid.uID = kTrayIconId;
    nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP;
    nid.uCallbackMessage = kMsgTrayIcon;
    nid.hIcon = icon_;
    copyTrayTip(nid, tip);
    if (!Shell_NotifyIconW(NIM_ADD, &nid)) {
      return false;
    }

    NOTIFYICONDATAW ver{};
    ver.cbSize = sizeof(ver);
    ver.hWnd = hwnd_;
    ver.uID = kTrayIconId;
    ver.uVersion = NOTIFYICON_VERSION_4;
    v4Enabled_ = Shell_NotifyIconW(NIM_SETVERSION, &ver) != FALSE;

    DWORD pid = 0;
    GetWindowThreadProcessId(currentTray, &pid);
    added_ = true;
    trayPid_.store(static_cast<uint32_t>(pid));
    trayWindow_.store(currentTray);
    trayAlive_.store(true);
    return true;
  }

  void handleTaskbarCreated() {
    if (!added_ || closing_) return;
    trayAlive_.store(false);
    trayWindow_.store(nullptr);
    trayPid_.store(0);
    added_ = false;
    v4Enabled_ = false;

    HWND newTray = FindWindowW(L"Shell_TrayWnd", nullptr);
    if (newTray && IsWindow(newTray) && ensureIcon() && addIconToTray(newTray, tip_)) {
      return;
    }
    // Fail closed if the notification area icon cannot be re-established.
    if (onLost_) onLost_();
  }

  void showContextMenu(WPARAM wp) {
    if (menuOpen_ || closing_ || !added_ || !hwnd_ || !IsWindow(hwnd_)) return;

    HMENU menu = CreatePopupMenu();
    if (!menu) return;

    const std::string statusCopy = text_.empty() ? "DAEX: Sharing this screen" : text_;
    const std::wstring header = widen(escapeWin32MenuText(statusCopy));
    AppendMenuW(menu, MF_STRING | MF_GRAYED | MF_DISABLED, 0, header.c_str());
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    AppendMenuW(menu, MF_STRING, kMenuStopSharingId, L"Stop sharing");

    POINT pt{};
    bool hasPoint = false;
    if (v4Enabled_) {
      const int x = static_cast<int>(static_cast<short>(LOWORD(wp)));
      const int y = static_cast<int>(static_cast<short>(HIWORD(wp)));
      if (x != 0 || y != 0) {
        pt.x = x;
        pt.y = y;
        hasPoint = true;
      }
    }
    if (!hasPoint && GetCursorPos(&pt)) {
      hasPoint = true;
    }
    if (!hasPoint) {
      if (const auto r = trayIconRect()) {
        pt.x = r->left + r->width() / 2;
        pt.y = r->top;
      }
    }

    UINT cmd = 0;
    {
      menuOpen_ = true;
      struct MenuGuard {
        bool& open;
        HMENU handle;
        ~MenuGuard() {
          open = false;
          DestroyMenu(handle);
        }
      } guard{menuOpen_, menu};

      SetForegroundWindow(hwnd_);
      const UINT alignFlag = GetSystemMetrics(SM_MENUDROPALIGNMENT) != 0 ? TPM_RIGHTALIGN : TPM_LEFTALIGN;
      const UINT flags = TPM_RIGHTBUTTON | TPM_RETURNCMD | TPM_NONOTIFY | alignFlag;
      cmd = static_cast<UINT>(TrackPopupMenuEx(menu, flags, pt.x, pt.y, hwnd_, nullptr));
      if (hwnd_ && IsWindow(hwnd_)) {
        PostMessageW(hwnd_, WM_NULL, 0, 0);
      }
    }

    if (closing_) {
      destroyWindow();
      destroyIcon();
      closing_ = false;
      return;
    }
    if (cmd == kMenuStopSharingId && onStop_) {
      onStop_();
      // Do not touch `this` after onStop_() since it closes the notice.
    }
  }

  static LRESULT CALLBACK wndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_NCCREATE) {
      auto* cs = reinterpret_cast<CREATESTRUCTW*>(lp);
      SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(cs->lpCreateParams));
      return DefWindowProcW(hwnd, msg, wp, lp);
    }
    auto* self = reinterpret_cast<PhysicalNotice*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    if (!self) return DefWindowProcW(hwnd, msg, wp, lp);

    if (self->taskbarCreatedMsg_ != 0 && msg == self->taskbarCreatedMsg_) {
      self->handleTaskbarCreated();
      return 0;
    }
    if (msg == kMsgTrayIcon) {
      const UINT evt = LOWORD(lp);
      const bool openMenu = self->v4Enabled_
                                ? (evt == NIN_SELECT || evt == NIN_KEYSELECT || evt == WM_CONTEXTMENU)
                                : (evt == WM_LBUTTONUP || evt == WM_RBUTTONUP || evt == WM_CONTEXTMENU);
      if (openMenu) {
        self->showContextMenu(wp);
      }
      return 0;
    }
    if (msg == WM_CLOSE) {
      if (!self->closing_) {
        self->removeTrayIcon();
        self->trayAlive_.store(false);
        self->trayWindow_.store(nullptr);
        self->trayPid_.store(0);
        if (self->onLost_) self->onLost_();
      }
      return 0;
    }
    if (msg == WM_DESTROY) {
      const bool unexpected = !self->closing_ && self->added_;
      self->added_ = false;
      self->v4Enabled_ = false;
      self->trayAlive_.store(false);
      self->trayWindow_.store(nullptr);
      self->trayPid_.store(0);
      self->hwnd_ = nullptr;
      if (unexpected && self->onLost_) self->onLost_();
      return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
  }

  std::function<void()> onStop_;
  std::function<void()> onLost_;
  UINT taskbarCreatedMsg_ = 0;
  HWND hwnd_ = nullptr;
  HICON icon_ = nullptr;
  bool ownsIcon_ = false;
  bool added_ = false;
  bool v4Enabled_ = false;
  bool menuOpen_ = false;
  bool closing_ = false;
  std::atomic<bool> trayAlive_{false};
  std::atomic<HWND> trayWindow_{nullptr};
  std::atomic<uint32_t> trayPid_{0};
  std::string text_;
  std::wstring tip_;
};

// ---------------------------------------------------------------------------
// Display capture + Media Foundation H.264 encoder -> FD 3 pipe
// ---------------------------------------------------------------------------

class PhysicalCapture {
 public:
  explicit PhysicalCapture(PhysicalRecordPipe& pipe)
      : pipe_(pipe), wakeEvent_(CreateEventW(nullptr, FALSE, FALSE, nullptr)) {}
  ~PhysicalCapture() {
    stop();
    if (wakeEvent_) {
      CloseHandle(wakeEvent_);
      wakeEvent_ = nullptr;
    }
  }

  bool start(HMONITOR monitor, const PhysicalRect& rect, std::function<bool()> canEmit, std::function<void()> onLocked,
             std::function<void(const std::string&)> onError, std::string* errorOut) {
    stop();
    if (!rect.valid()) {
      if (errorOut) *errorOut = "Display bounds are empty.";
      return false;
    }

    const auto [encW, encH] = computePhysicalCaptureSize(rect.width(), rect.height(), kPhysicalMaxCaptureSide);
    int initialFps = kPhysicalDefaultFps;
    int initialBitrate = 0;
    uint64_t initialRateVersion = 0;
    {
      std::lock_guard<std::mutex> lock(rateMutex_);
      initialFps = clampPhysicalFps(fps_);
      initialBitrate = bitrateKbps_;
      initialRateVersion = rateVersion_;
    }

    std::mutex initMutex;
    std::condition_variable initCv;
    bool initDone = false;
    bool initOk = false;
    std::string initError;

    running_ = true;
    wantKeyframe_ = true;
    pipe_.setOutputEnabled(true);

    worker_ = std::thread([this, monitor, rect, encW, encH, initialFps, initialBitrate, initialRateVersion,
                           canEmit = std::move(canEmit), onLocked = std::move(onLocked), onError = std::move(onError),
                           &initMutex, &initCv, &initDone, &initOk, &initError]() {
      const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
      SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);

      auto encoder = std::make_unique<H264Encoder>();
      int encoderFps = clampPhysicalFps(initialFps);
      int defaultKbps = computePhysicalDefaultBitrateKbps(encW, encH, encoderFps);
      std::string openErr;
      bool opened = encoder->open(encW, encH, encoderFps, defaultKbps, &openErr);
      if (!opened && encoderFps > kPhysicalDefaultFps) {
        encoderFps = kPhysicalDefaultFps;
        defaultKbps = computePhysicalDefaultBitrateKbps(encW, encH, encoderFps);
        opened = encoder->open(encW, encH, encoderFps, defaultKbps, &openErr);
      }
      if (opened && initialBitrate > 0) {
        encoder->setBitrateKbps(initialBitrate);
      }

      {
        std::lock_guard<std::mutex> lock(initMutex);
        initOk = opened;
        initError = openErr;
        initDone = true;
      }
      initCv.notify_one();

      if (opened) {
        captureLoop(encoder, encoderFps, monitor, rect, encW, encH, encoderFps, initialBitrate, initialRateVersion, canEmit,
                    onLocked, onError);
        if (encoder) encoder->close();
      }
      running_ = false;
      if (SUCCEEDED(comHr)) CoUninitialize();
    });

    {
      std::unique_lock<std::mutex> lock(initMutex);
      initCv.wait(lock, [&] { return initDone; });
    }
    if (!initOk) {
      stop();
      if (errorOut) *errorOut = initError.empty() ? "The H.264 encoder did not start." : initError;
      return false;
    }
    return true;
  }

  void stop() {
    running_ = false;
    pipe_.setOutputEnabled(false);
    signalWake();
    if (worker_.joinable() && worker_.get_id() != std::this_thread::get_id()) {
      worker_.join();
    }
  }

  void requestKeyframe() {
    wantKeyframe_ = true;
    signalWake();
  }

  void setCursorVisible(bool visible) {
    const bool prev = drawCursor_.exchange(visible);
    if (prev != visible) {
      cursorDirty_.store(true);
      signalWake();
    }
  }

  void setFps(int fps) {
    {
      std::lock_guard<std::mutex> lock(rateMutex_);
      fps_ = clampPhysicalFps(fps);
      rateVersion_ += 1;
    }
    rateDirty_.store(true);
    signalWake();
  }

  void setRate(int fps, std::optional<int> bitrateKbps) {
    {
      std::lock_guard<std::mutex> lock(rateMutex_);
      fps_ = clampPhysicalFps(fps);
      if (bitrateKbps.has_value()) {
        bitrateKbps_ = *bitrateKbps <= 0 ? 0 : std::clamp(*bitrateKbps, 100, 24000);
      } else {
        bitrateKbps_ = 0;
      }
      rateVersion_ += 1;
    }
    rateDirty_.store(true);
    signalWake();
  }

  bool isRunning() const { return running_.load(); }

 private:
  void signalWake() {
    if (wakeEvent_) SetEvent(wakeEvent_);
    cv_.notify_all();
  }

  void captureLoop(std::unique_ptr<H264Encoder>& encoder, int encoderFps, HMONITOR monitor, const PhysicalRect& rect, int encW, int encH,
                   int currentFps, int currentBitrate, uint64_t appliedRateVersion,
                   const std::function<bool()>& canEmit, const std::function<void()>& onLocked,
                   const std::function<void(const std::string&)>& onError) {
    using Clock = std::chrono::steady_clock;

    HANDLE waitTimer =
        CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS);
    if (!waitTimer) {
      waitTimer = CreateWaitableTimerW(nullptr, FALSE, nullptr);
    }
    struct TimerCloser {
      HANDLE handle;
      ~TimerCloser() {
        if (handle) CloseHandle(handle);
      }
    } timerGuard{waitTimer};

    const int64_t startMs = nowMs();

    const RECT captureRect{rect.left, rect.top, rect.right, rect.bottom};
    MonitorVideo video;
    video.allowHalfSize = rect.width() == 2 * encW && rect.height() == 2 * encH;
    Frame scaled;
    std::vector<uint8_t> nv12;
    std::string sentCodec;
    int consecutiveErrors = 0;
    auto nextFrameAt = Clock::now();
    auto reportAt = nextFrameAt + std::chrono::seconds(5);
    auto lastEncode = nextFrameAt;
    auto nextRecovery = nextFrameAt;
    auto refreshAt = nextFrameAt + std::chrono::seconds(2);
    int measuredFrames = 0, reusedFrames = 0, idleSkips = 0;
    double captureMs = 0;
    double scaleMs = 0;
    double convertMs = 0;
    double encodeMs = 0;

    while (running_.load()) {
      const int64_t frameStart = nowMs();
      if (rateDirty_.exchange(false)) {
        int nextFps = currentFps;
        int nextBitrate = currentBitrate;
        bool changed = false;
        {
          std::lock_guard<std::mutex> lock(rateMutex_);
          if (rateVersion_ != appliedRateVersion) {
            appliedRateVersion = rateVersion_;
            nextFps = clampPhysicalFps(fps_);
            nextBitrate = bitrateKbps_;
            changed = true;
          }
        }
        if (changed) {
          if (nextFps != encoderFps) {
            auto nextEncoder = std::make_unique<H264Encoder>();
            const int nextDefaultKbps = computePhysicalDefaultBitrateKbps(encW, encH, nextFps);
            if (nextEncoder->open(encW, encH, nextFps, nextDefaultKbps, nullptr)) {
              if (nextBitrate > 0) nextEncoder->setBitrateKbps(nextBitrate);
              encoder = std::move(nextEncoder);
              encoderFps = nextFps;
              currentBitrate = nextBitrate;
              sentCodec.clear();
              wantKeyframe_ = true;
            } else if (nextBitrate != currentBitrate) {
              currentBitrate = nextBitrate;
              encoder->setBitrateKbps(currentBitrate);
            }
          } else if (nextBitrate != currentBitrate) {
            currentBitrate = nextBitrate;
            encoder->setBitrateKbps(currentBitrate);
          }
          // Keep the old encoder on renegotiation failure. Never pace a
          // 30 Hz fallback at the failed 60 Hz request.
          currentFps = std::min(nextFps, encoderFps);
          nextFrameAt = Clock::now();
        }
      }

      if (!canEmit()) {
        // Gate off immediately when locked, disconnected, tray lost, or revoked.
        pipe_.setOutputEnabled(false);
        if (onLocked && isSessionLocked()) onLocked();
        break;
      }

      const int64_t streamTs = (frameStart - startMs) * 10'000;
      // Consume the wake even when bitrate pacing skips this tick. The
      // desired cursor state stays latched for the next admitted capture.
      cursorDirty_.store(false);
      const auto tick = Clock::now();
      if (tick >= nextRecovery && pipe_.needsRecovery()) {
        wantKeyframe_ = true;
        nextRecovery = tick + std::chrono::milliseconds(500);
      }
      const bool forceKey = wantKeyframe_.load();
      if (encoder->shouldEncodeFrame(streamTs, forceKey)) {
        const bool includeCursor = drawCursor_.load();
        const auto captureStart = Clock::now();
        std::string capErr;
        const Frame* raw = video.read(monitor, captureRect, includeCursor, capErr);
        if (!raw) {
          if (isLockedConsoleCaptureError(capErr) || isSessionLocked()) {
            pipe_.setOutputEnabled(false);
            if (onLocked) onLocked();
            break;
          }
          if (++consecutiveErrors >= kMaxConsecutiveCaptureErrors) {
            pipe_.setOutputEnabled(false);
            if (onError) onError("No frame from the Windows display: " + capErr);
            break;
          }
        } else if (!canEmit()) {
          // Lock, tray loss, or revoke happened during capture: drop frame without encoding.
          pipe_.setOutputEnabled(false);
          if (onLocked && isSessionLocked()) onLocked();
          break;
        } else if (video.unchanged && !nv12.empty() && !sentCodec.empty() && !wantKeyframe_.load() &&
                   !consecutiveErrors && tick < refreshAt && tick - lastEncode < std::chrono::seconds(1) &&
                   encoder->canSkipUnchangedFrame()) {
          // Keep polling for input and new pictures at the requested rate.
          // As on Mac, send a keepalive once a second on a quiet screen.
          ++idleSkips;
        } else {
          const auto scaleStart = Clock::now();
          // Conversion already trims a trailing odd row or column.
          const bool reuse = video.unchanged && !nv12.empty();
          const Frame* inputFrame = raw;
          if (!reuse && (evenDown(raw->width) != encW || evenDown(raw->height) != encH)) {
            scaleBgra(*raw, scaled, encW, encH);
            inputFrame = &scaled;
          }

          const auto convertStart = Clock::now();
          // Preserve frame pacing and keyframe recovery on a static screen,
          // without resizing and converting the exact same pixels again.
          if (reuse) ++reusedFrames;
          else bgraToNv12(*inputFrame, nv12);
          // With idle suppression, a frame-count GOP can take a minute.
          // Bound decoder recovery in wall time even on a static desktop.
          if (wantKeyframe_.exchange(false) || tick >= refreshAt) {
            encoder->forceKeyframe();
            refreshAt = tick + std::chrono::seconds(2);
          }
          const int64_t encodeTs = (nowMs() - startMs) * 10'000;
          std::string encErr;
          const auto encodeStart = Clock::now();
          const bool encoded = encoder->encode(
              nv12, encodeTs,
              [&](const std::vector<uint8_t>& unit, bool key) {
                if (!running_.load() || !canEmit()) return;
                if (key) {
                  refreshAt = Clock::now() + std::chrono::seconds(2);
                  const std::string codec = avcCodecString(unit);
                  if (!codec.empty() && codec != sentCodec) {
                    sentCodec = codec;
                    const std::string configJson = buildPhysicalConfigPayload(codec, encW, encH);
                    pipe_.send(
                        encodePhysicalVideoRecord(kPhysicalVideoTypeConfig, false,
                                                  reinterpret_cast<const uint8_t*>(configJson.data()),
                                                  configJson.size()),
                        false, true);
                  }
                }
                if (sentCodec.empty()) return;
                pipe_.send(encodePhysicalVideoRecord(kPhysicalVideoTypeAccessUnit, key, unit.data(), unit.size()), key,
                           false);
              },
              &encErr);
          if (encoded) {
            consecutiveErrors = 0;
            const auto done = Clock::now();
            lastEncode = done;
            captureMs += std::chrono::duration<double, std::milli>(scaleStart - captureStart).count();
            scaleMs += std::chrono::duration<double, std::milli>(convertStart - scaleStart).count();
            convertMs += std::chrono::duration<double, std::milli>(encodeStart - convertStart).count();
            encodeMs += std::chrono::duration<double, std::milli>(done - encodeStart).count();
            ++measuredFrames;
            if (done >= reportAt) {
              std::fprintf(stderr, "physical.video frames=%d backend=%s encoder=%s meanCaptureMs=%.2f meanScaleMs=%.2f "
                           "meanConvertMs=%.2f meanEncodeMs=%.2f reused=%d idleSkips=%d\n", measuredFrames, video.backendName(),
                           encoder->backendName().c_str(), captureMs / measuredFrames,
                           scaleMs / measuredFrames, convertMs / measuredFrames, encodeMs / measuredFrames, reusedFrames, idleSkips);
              measuredFrames = reusedFrames = idleSkips = 0;
              captureMs = scaleMs = convertMs = encodeMs = 0;
              reportAt = done + std::chrono::seconds(5);
            }
          }
          if (!encoded && ++consecutiveErrors >= kMaxConsecutiveCaptureErrors) {
            pipe_.setOutputEnabled(false);
            if (onError) onError("H.264 encode failed: " + encErr);
            break;
          }
        }
      }

      const auto framePeriod = std::chrono::microseconds(1'000'000 / std::max(1, currentFps));
      nextFrameAt += framePeriod;
      const auto now = Clock::now();
      if (nextFrameAt <= now) {
        nextFrameAt = now;
        continue;
      }
      if (!running_.load() || wantKeyframe_.load() || cursorDirty_.load() || rateDirty_.load()) {
        nextFrameAt = now;
        continue;
      }
      const int64_t remainingUs = std::chrono::duration_cast<std::chrono::microseconds>(nextFrameAt - now).count();
      if (remainingUs > 0) {
        if (waitTimer && wakeEvent_) {
          LARGE_INTEGER dueTime{};
          dueTime.QuadPart = -static_cast<LONGLONG>(remainingUs) * 10LL;
          if (SetWaitableTimer(waitTimer, &dueTime, 0, nullptr, nullptr, FALSE)) {
            HANDLE handles[2] = {wakeEvent_, waitTimer};
            WaitForMultipleObjects(2, handles, FALSE, INFINITE);
            CancelWaitableTimer(waitTimer);
          } else {
            std::unique_lock<std::mutex> lock(waitMutex_);
            cv_.wait_for(lock, std::chrono::microseconds(remainingUs), [this] {
              return !running_.load() || wantKeyframe_.load() || cursorDirty_.load() || rateDirty_.load();
            });
          }
        } else {
          std::unique_lock<std::mutex> lock(waitMutex_);
          cv_.wait_for(lock, std::chrono::microseconds(remainingUs), [this] {
            return !running_.load() || wantKeyframe_.load() || cursorDirty_.load() || rateDirty_.load();
          });
        }
      }
    }
  }

  PhysicalRecordPipe& pipe_;
  HANDLE wakeEvent_ = nullptr;
  std::atomic<bool> running_{false};
  std::atomic<bool> wantKeyframe_{false};
  std::atomic<bool> drawCursor_{true};
  std::atomic<bool> cursorDirty_{false};
  std::atomic<bool> rateDirty_{false};
  std::mutex rateMutex_;
  int fps_ = kPhysicalDefaultFps;
  int bitrateKbps_ = 0;
  uint64_t rateVersion_ = 0;
  std::mutex waitMutex_;
  std::condition_variable cv_;
  std::thread worker_;
};

// ---------------------------------------------------------------------------
// Physical-screen session (UI thread owns notice, timers, and protocol state)
// ---------------------------------------------------------------------------

class PhysicalSession {
 public:
  PhysicalSession(std::wstring consentPath, HWND controlWindow, HANDLE videoPipe)
      : consentPath_(std::move(consentPath)),
        controlWindow_(controlWindow),
        output_(GetStdHandle(STD_OUTPUT_HANDLE)),
        pipe_(videoPipe, [this] { postSignal(kMsgPipeBroken); }),
        capture_(pipe_),
        notice_([this] { stopPressed(); }, [this] { onNoticeLost(); }) {}

  ~PhysicalSession() { shutdown(); }

  void enqueueLine(std::string line) {
    bool notify = false;
    {
      std::lock_guard<std::mutex> lock(queueMutex_);
      if (pendingLines_.size() < kMaxPendingLines) {
        pendingLines_.push_back(std::move(line));
        notify = true;
      }
    }
    if (notify) postSignal(kMsgRequest);
  }

  void notifyStdinClosed() {
    stdinClosed_ = true;
    postSignal(kMsgStdinClosed);
  }

  void drainRequests() {
    if (ended_ || posting_) return;
    for (;;) {
      std::string line;
      {
        std::lock_guard<std::mutex> lock(queueMutex_);
        if (pendingLines_.empty()) break;
        line = std::move(pendingLines_.front());
        pendingLines_.pop_front();
      }
      if (!ended_) acceptLine(line);
      if (ended_) break;
    }
  }

  void onStdinClosed() { end("brain_closed"); }
  void onPipeBroken() { end("pipe_closed"); }
  void onCtrlClose() { end("signal"); }
  void onSessionEnding() { end("session_ending"); }
  void onNoticeLostSignal() { end("notice_lost"); }

  void onCaptureLocked() {
    if (ended_) return;
    handleLockedTransition();
  }

  void onCaptureError() {
    std::string msg;
    {
      std::lock_guard<std::mutex> lock(errorMutex_);
      msg = pendingCaptureError_;
    }
    end("capture_stopped", msg.empty() ? "Display capture stopped." : msg);
  }

  void check() {
    if (ended_ || !target_.has_value() || switchingDisplay_) return;

    const auto consent = readConsentFile(consentPath_);
    if (!consent.has_value()) {
      end("revoked");
      return;
    }
    if (!pressedBy_.empty() &&
        (!consent->control || !isPhysicalLeaseValid(lease_, pressedBy_, epochNowMs()) ||
         nowMs() - lastPointerMove_ >= 5000 || notice_.isMenuOpen())) liftPointer();
    if (!consent->control) {
      if (lease_.has_value()) lease_.reset();
      if (fit_.isActive() || fit_.isRestorePending()) {
        restoreDisplayFit();
      }
    }

    if (!inConsoleSession()) {
      end("target_lost", "This Windows session is no longer on the console desktop.");
      return;
    }

    const bool nowLocked = isSessionLocked();
    if (nowLocked) {
      handleLockedTransition();
      // Keep notice state refreshed once unlocked; do not tear down on lock alone.
      return;
    }

    if (fit_.isRestorePending() || fit_.lostGuard()) {
      restoreDisplayFit();
    } else if (fit_.isActive()) {
      fit_.checkManualChange();
    }

    const auto displays = enumeratePhysicalDisplays();
    const auto located = findDisplay(displays, target_->id);
    if (!located.has_value()) {
      end("target_lost");
      return;
    }

    if (!showNotice(*consent)) {
      end("notice_lost");
      return;
    }

    const bool resized = located->monitor != targetMonitor_ || located->bounds != frame_ || located->scale != scale_;
    const bool unlockedNow = locked_ && !nowLocked;
    const bool changed = resized || unlockedNow;

    frame_ = located->bounds;
    scale_ = located->scale;
    targetName_ = located->name;
    targetMonitor_ = located->monitor;
    locked_ = false;
    pausedForLock_ = false;

    if (resized) liftPointer();
    if (streaming_ && wantsAudio_ && !audio_.running() && (unlockedNow || nowMs() - lastAudioAttempt_ >= 3000)) {
      startAudio();
    }
    if ((resized || unlockedNow || !capture_.isRunning()) && streaming_) {
      if (!startCaptureLoop()) {
        end("capture_stopped", "The display stream could not resume.");
        return;
      }
    }

    if (changed && !ended_) {
      output_.write(eventLine("physical.changed", snapshot()));
    }
  }

  bool isEnded() const { return ended_.load(); }

  void shutdown() {
    backstopStop_ = true;
    backstopCv_.notify_all();
    if (backstopThread_.joinable() && backstopThread_.get_id() != std::this_thread::get_id()) {
      backstopThread_.join();
    }
    liftPointer();
    stopAudio();
    capture_.stop();
    restoreDisplayFit();
    pipe_.shutdown();
    notice_.close();
    if (timerStarted_ && controlWindow_) {
      KillTimer(controlWindow_, kCheckTimerId);
      timerStarted_ = false;
    }
    SetThreadExecutionState(ES_CONTINUOUS);
  }

 private:
  void postSignal(UINT msg) const {
    if (controlWindow_) PostMessageW(controlWindow_, msg, 0, 0);
  }

  void onNoticeLost() {
    pipe_.setOutputEnabled(false);
    postSignal(kMsgNoticeLost);
  }

  static std::optional<PhysicalDisplay> findDisplay(const std::vector<PhysicalDisplay>& displays, uint32_t id) {
    for (const auto& d : displays) {
      if (d.id == id) return d;
    }
    return std::nullopt;
  }

  void handleLockedTransition() {
    const bool wasLocked = locked_;
    locked_ = true;
    pausedForLock_ = true;
    liftPointer();
    stopAudio();
    lease_.reset();
    capture_.stop();
    if (!wasLocked && target_.has_value() && !ended_) {
      output_.write(eventLine("physical.changed", snapshot()));
    }
  }

  PhysicalConsent requireConsent() const {
    if (ended_) fail(physical_code::kNotAllowed, "Sharing this PC's screen ended.");
    const auto consent = readConsentFile(consentPath_);
    if (!consent.has_value()) fail(physical_code::kNotAllowed, "Sharing this PC's screen is off.");
    return *consent;
  }

  void requireConsoleAndUnlocked() const {
    if (!inConsoleSession()) {
      fail(physical_code::kLocked, "Sign in directly at this PC's console desktop first.");
    }
    if (isSessionLocked()) {
      fail(physical_code::kLocked, "This PC is locked. Unlock it at the PC first.");
    }
  }

  void requireVideoPipe() const {
    if (!pipe_.valid()) {
      fail(code::kInternalError, "This physical screen helper has no inherited video pipe on fd 3.");
    }
  }

  std::string activeControllerLabel() const {
    if (!lease_.has_value()) return "";
    if (!std::isfinite(lease_->expiresAtMs) || lease_->expiresAtMs <= epochNowMs()) return "";
    return lease_->label;
  }

  bool showNotice(const PhysicalConsent& consent) {
    const std::string message = formatPhysicalNoticeMessage(consent.control, viewer_, activeControllerLabel());
    return notice_.show(wantsAudio_ ? "System audio · " + message : message);
  }

  void requireNoticeShown(const PhysicalConsent& consent) {
    if (!showNotice(consent)) {
      fail(physical_code::kNoNotice, "This PC cannot show the sharing status icon, so its screen is not shared.");
    }
  }

  Json snapshot() const {
    if (!target_.has_value()) fail(physical_code::kTargetGone, "That display is gone.");
    Json out = Json::object();
    out["width"] = frame_.width();
    out["height"] = frame_.height();
    out["scale"] = scale_;
    out["name"] = targetName_.empty() ? Json() : Json(targetName_);
    out["locked"] = locked_;
    return out;
  }

  void startBackstop() {
    if (backstopThread_.joinable()) return;
    backstopStop_ = false;
    backstopThread_ = std::thread([this] {
      int misses = 0;
      for (;;) {
        std::unique_lock<std::mutex> lock(backstopMutex_);
        if (backstopCv_.wait_for(lock, std::chrono::seconds(1), [this] { return backstopStop_.load(); })) {
          break;
        }
        if (ended_) break;
        if (!readConsentFile(consentPath_).has_value()) {
          ++misses;
          if (misses >= 3) {
            pipe_.setOutputEnabled(false);
            TerminateProcess(GetCurrentProcess(), 0);
          }
        } else {
          misses = 0;
        }
      }
    });
  }

  bool canEmitVideo() const {
    if (ended_.load() || stdinClosed_.load() || pausedForLock_.load()) return false;
    if (!inConsoleSession() || isSessionLocked()) return false;
    if (!notice_.isLiveForCapture()) {
      postSignal(kMsgTrayCheck);
      return false;
    }
    return readConsentFile(consentPath_).has_value();
  }

  bool startAudio() {
    lastAudioAttempt_ = nowMs();
    return audio_.start([this](const uint8_t* bytes, size_t size) {
      if (canEmitVideo()) pipe_.sendAudio(bytes, size);
    });
  }

  void stopAudio() {
    audio_.stop();
    pipe_.discardAudio();
  }

  void liftPointer() {
    if (pressedBy_.empty()) return;
    INPUT up{};
    up.type = INPUT_MOUSE;
    up.mi.dwFlags = MOUSEEVENTF_LEFTUP;
    if (SendInput(1, &up, sizeof(INPUT)) == 1 || !(GetAsyncKeyState(VK_LBUTTON) & 0x8000)) {
      pressedBy_.clear();
    }
  }

  bool startCaptureLoop() {
    if (!target_.has_value() || !pipe_.valid()) return false;
    std::string err;
    return capture_.start(
        targetMonitor_, frame_, [this] { return canEmitVideo(); }, [this] { postSignal(kMsgCaptureLocked); },
        [this](const std::string& message) {
          {
            std::lock_guard<std::mutex> lock(errorMutex_);
            pendingCaptureError_ = message;
          }
          postSignal(kMsgCaptureError);
        },
        &err);
  }

  bool applyDisplayFit(const std::wstring& deviceName, const PhysicalFitSize& fit, bool virtualOnly, const std::string& holder) {
    switchingDisplay_ = true;
    struct SwitchGuard {
      bool& flag;
      ~SwitchGuard() { flag = false; }
    } guard{switchingDisplay_};
    return fit_.apply(deviceName, fit, virtualOnly, [&] {
      const auto consent = readConsentFile(consentPath_);
      return !ended_ && !stdinClosed_ && consent && consent->control && notice_.isShowing() &&
             (!virtualOnly || (isPhysicalLeaseValid(lease_, holder, epochNowMs()) &&
                               isStandaloneVirtualDisplay(deviceName, queryActiveDisplayPaths())));
    });
  }

  bool restoreDisplayFit() {
    if (!fit_.isActive() && !fit_.isRestorePending()) return false;
    switchingDisplay_ = true;
    struct SwitchGuard {
      bool& flag;
      ~SwitchGuard() { flag = false; }
    } guard{switchingDisplay_};
    return fit_.restore();
  }

  void stopPressed() {
    // Clicking "Stop sharing" revokes local permission immediately so a remote
    // device cannot re-open the screen without a new local opt-in.
    pipe_.setOutputEnabled(false);
    DeleteFileW(consentPath_.c_str());
    end("revoked");
  }

  void end(const std::string& reason, const std::string& message = "") {
    if (ended_.exchange(true)) return;
    streaming_ = false;
    liftPointer();
    stopAudio();
    lease_.reset();
    pipe_.setOutputEnabled(false);
    capture_.stop();
    restoreDisplayFit();
    notice_.close();
    if (timerStarted_ && controlWindow_) {
      KillTimer(controlWindow_, kCheckTimerId);
      timerStarted_ = false;
    }
    SetThreadExecutionState(ES_CONTINUOUS);
    Json fields = Json::object();
    fields["reason"] = reason;
    if (!message.empty()) fields["message"] = message;
    output_.write(eventLine("physical.ended", std::move(fields)));
    if (controlWindow_) PostMessageW(controlWindow_, WM_QUIT, 0, 0);
  }

  void acceptLine(const std::string& line) {
    if (line.empty()) return;
    Json req;
    try {
      req = Json::parse(line);
    } catch (...) {
      return;
    }
    if (!req.isObject()) return;
    const std::string id = req["id"].str();
    const std::string op = req["op"].str();
    if (id.empty()) return;
    if (op.empty()) {
      output_.write(errorReply(id, {code::kProtocolError, "Malformed request.", Json()}));
      return;
    }
    try {
      Json result = handleRequest(op, req);
      output_.write(okReply(id, std::move(result)));
    } catch (const DriverError& e) {
      output_.write(errorReply(id, e));
    } catch (const std::exception& e) {
      output_.write(errorReply(id, {code::kInternalError, e.what(), Json()}));
    }
  }

  Json handleRequest(const std::string& op, const Json& req) {
    if (op == "physical.hello") {
      const bool console = inConsoleSession();
      const bool locked = !console || isSessionLocked();
      Json out = Json::object();
      out["protocol"] = kPhysicalProtocolVersion;
      out["inConsoleSession"] = console;
      out["locked"] = locked;
      out["fitSupported"] = true;
      out["canSetCursor"] = true;
      out["liveDrag"] = true;
      out["permissions"] = Json::Object{{"screenRecording", "granted"}, {"accessibility", "granted"}};
      Json targets = Json::array();
      targets.push("display");
      out["targets"] = std::move(targets);
      return out;
    }

    if (op == "physical.targets") {
      requireConsent();
      requireConsoleAndUnlocked();
      const auto displays = enumeratePhysicalDisplays();
      Json list = Json::array();
      for (const auto& d : displays) {
        Json item = Json::object();
        item["id"] = d.id;
        item["name"] = d.name;
        item["width"] = d.bounds.width();
        item["height"] = d.bounds.height();
        item["scale"] = d.scale;
        item["primary"] = d.primary;
        list.push(std::move(item));
      }
      Json out = Json::object();
      out["displays"] = std::move(list);
      out["windows"] = Json::array();
      return out;
    }

    if (op == "physical.open") {
      const auto consent = requireConsent();
      requireConsoleAndUnlocked();
      requireVideoPipe();
      if (target_.has_value()) {
        fail(physical_code::kBusy, "This helper already shares a display.");
      }
      const auto parsed = parsePhysicalTarget(req["target"]);
      if (!parsed.has_value()) {
        fail(code::kInvalidArgument, "target needs a display type and id.");
      }
      if (parsed->type != PhysicalTarget::Type::Display) {
        fail(physical_code::kUnsupported, "Windows screen sharing supports full displays only.");
      }
      const auto displays = enumeratePhysicalDisplays();
      const auto located = findDisplay(displays, parsed->id);
      if (!located.has_value()) {
        fail(physical_code::kTargetGone, "That display is not connected.");
      }
      if (req["viewer"].isString()) {
        viewer_ = sanitizeNoticeLabel(req["viewer"].asString(), "A paired device");
      }

      target_ = *parsed;
      targetName_ = located->name;
      targetMonitor_ = located->monitor;
      frame_ = located->bounds;
      scale_ = located->scale;
      locked_ = false;
      pausedForLock_ = false;

      if (!showNotice(consent)) {
        target_.reset();
        targetMonitor_ = nullptr;
        notice_.close();
        fail(physical_code::kNoNotice, "This PC cannot show the sharing status icon, so its screen is not shared.");
      }

      SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED);
      if (controlWindow_ && !timerStarted_) {
        SetTimer(controlWindow_, kCheckTimerId, kCheckIntervalMs, nullptr);
        timerStarted_ = true;
      }
      startBackstop();
      return snapshot();
    }

    if (op == "physical.status") {
      return snapshot();
    }

    if (op == "physical.notice") {
      const auto consent = requireConsent();
      if (req["viewer"].isString()) {
        viewer_ = sanitizeNoticeLabel(req["viewer"].asString(), "A paired device");
      }
      requireNoticeShown(consent);
      return Json::object();
    }

    if (op == "physical.stream.start" || op == "physical.stream.display") {
      const bool changing = op == "physical.stream.display";
      const std::string holder = req["holderId"].str();
      const auto consent = requireConsent();
      requireConsoleAndUnlocked();
      requireVideoPipe();
      if (!target_.has_value()) fail(physical_code::kTargetGone, "That display is gone.");

      std::optional<PhysicalFitSize> requestedFit;
      if (req.has("fit") && !req["fit"].isNull()) {
        requestedFit = parsePhysicalFitSize(req["fit"]);
        if (!requestedFit.has_value()) {
          fail(code::kInvalidArgument, "fit must be even whole numbers from 960x600 to 1920x1440.");
        }
      }
      if (req.has("fps") && !req["fps"].isNull()) {
        if (!req["fps"].isNumber()) {
          fail(code::kInvalidArgument, "fps must be a number.");
        }
        capture_.setFps(parsePhysicalFps(req["fps"], kPhysicalDefaultFps));
      }

      auto displays = enumeratePhysicalDisplays();
      auto located = findDisplay(displays, target_->id);
      if (!located.has_value()) fail(physical_code::kTargetGone, "That display is not connected.");
      requireNoticeShown(consent);

      const auto isVirtualTarget = [&] {
        return located->primary && isStandaloneVirtualDisplay(located->deviceName, queryActiveDisplayPaths());
      };
      if (changing) {
        if (!streaming_ || !consent.control || !isPhysicalLeaseValid(lease_, holder, epochNowMs())) {
          fail(physical_code::kLeaseRequired, "Take control of this screen first.");
        }
        if (!isVirtualTarget()) fail(physical_code::kNotAllowed, "Virtual Display is unavailable on this monitor.");
      }

      // Stop any running capture before switching modes or restarting.
      stopAudio();
      liftPointer();
      streaming_ = false;
      capture_.stop();

      bool started = false;
      struct FitRollback {
        PhysicalSession& self;
        bool& committed;
        ~FitRollback() {
          if (!committed && (self.fit_.isActive() || self.fit_.isRestorePending())) {
            self.restoreDisplayFit();
            if (self.target_.has_value()) {
              const auto d = enumeratePhysicalDisplays();
              if (const auto loc = findDisplay(d, self.target_->id)) {
                self.frame_ = loc->bounds;
                self.scale_ = loc->scale;
                self.targetName_ = loc->name;
                self.targetMonitor_ = loc->monitor;
              }
              if (const auto c = readConsentFile(self.consentPath_)) {
                self.showNotice(*c);
              }
            }
          }
        }
      } rollback{*this, started};

      if (fit_.isRestorePending() || fit_.lostGuard()) {
        restoreDisplayFit();
      }
      if (fit_.isActive()) {
        fit_.checkManualChange();
      }

      // Only fit on authorized console control, primary display, with valid consent and notice.
      const bool canFit = requestedFit.has_value() && consent.control && located->primary && notice_.isShowing();
      if (!canFit) {
        if (fit_.isActive()) {
          restoreDisplayFit();
        }
      } else {
        const bool sameFitActive =
            fit_.isActive() && fit_.deviceName() == located->deviceName && fit_.requestedFit() == requestedFit;
        if (!sameFitActive) {
          if (fit_.isActive()) {
            restoreDisplayFit();
            displays = enumeratePhysicalDisplays();
            located = findDisplay(displays, target_->id);
            if (!located.has_value()) fail(physical_code::kTargetGone, "That display is not connected.");
            requireNoticeShown(consent);
          }
          if (located->primary && notice_.isShowing()) {
            (void)applyDisplayFit(located->deviceName, *requestedFit, changing, holder);
          }
        }
      }

      displays = enumeratePhysicalDisplays();
      located = findDisplay(displays, target_->id);
      if (!located.has_value()) fail(physical_code::kTargetGone, "That display is not connected.");
      requireNoticeShown(consent);

      frame_ = located->bounds;
      scale_ = located->scale;
      targetName_ = located->name;
      targetMonitor_ = located->monitor;
      locked_ = false;
      pausedForLock_ = false;
      streaming_ = true;

      if (!startCaptureLoop()) {
        streaming_ = false;
        fail(code::kDisplayUnavailable, "The Windows display stream could not start.");
      }
      started = true;
      Json result = snapshot();
      if (wantsAudio_) startAudio();
      result["systemAudioAvailable"] = PhysicalAudio::available();
      if (isVirtualTarget()) {
        const bool exact = requestedFit && frame_.width() == requestedFit->width && frame_.height() == requestedFit->height;
        result["displayMode"] = exact ? "virtual" : "shared";
      }
      return result;
    }

    if (op == "physical.stream.audio") {
      if (!req["enabled"].isBool()) fail(code::kInvalidArgument, "enabled must be a boolean.");
      const bool enabled = req["enabled"].asBool();
      if (enabled) {
        const auto consent = requireConsent();
        requireConsoleAndUnlocked();
        if (!streaming_ || locked_ || !capture_.isRunning()) fail(physical_code::kNotAllowed, "Start sharing first.");
        wantsAudio_ = true;
        if (!showNotice(consent) || !startAudio()) {
          wantsAudio_ = false;
          stopAudio();
          requireNoticeShown(consent);
          fail(code::kDisplayUnavailable, "Windows could not share sound from the current playback device.");
        }
      } else {
        wantsAudio_ = false;
        stopAudio();
        if (const auto consent = readConsentFile(consentPath_)) requireNoticeShown(*consent);
      }
      Json result = Json::object();
      result["enabled"] = enabled;
      return result;
    }

    if (op == "physical.stream.stop") {
      liftPointer();
      wantsAudio_ = false;
      stopAudio();
      streaming_ = false;
      capture_.stop();
      restoreDisplayFit();
      if (target_.has_value()) {
        const auto displays = enumeratePhysicalDisplays();
        if (const auto located = findDisplay(displays, target_->id)) {
          frame_ = located->bounds;
          scale_ = located->scale;
          targetName_ = located->name;
          targetMonitor_ = located->monitor;
        }
        if (const auto consent = readConsentFile(consentPath_)) {
          showNotice(*consent);
        }
        return snapshot();
      }
      return Json::object();
    }

    if (op == "physical.stream.keyframe") {
      capture_.requestKeyframe();
      return Json::object();
    }

    if (op == "physical.stream.rate") {
      const int fps = parsePhysicalFps(req["fps"], kPhysicalDefaultFps);
      std::optional<int> bitrate;
      if (req["bitrateKbps"].isNumber()) {
        bitrate = static_cast<int>(req["bitrateKbps"].asInt(0));
      }
      capture_.setRate(fps, bitrate);
      return Json::object();
    }

    if (op == "physical.stream.cursor") {
      requireConsent();
      const auto visible = parsePhysicalCursorVisible(req);
      if (!visible.has_value()) {
        fail(code::kInvalidArgument, "visible must be a boolean.");
      }
      capture_.setCursorVisible(*visible);
      Json out = Json::object();
      out["visible"] = *visible;
      return out;
    }

    if (op == "physical.lease.set") {
      const auto consent = requireConsent();
      if (!consent.control) fail(physical_code::kNotAllowed, "This PC only allows viewing.");
      if (!target_.has_value()) fail(physical_code::kTargetGone, "That display is gone.");
      requireConsoleAndUnlocked();
      const std::string holderId = requireString(req, "holderId");
      if (!req["expiresAtMs"].isNumber()) fail(code::kInvalidArgument, "expiresAtMs must be a number.");
      const double expiresAtMs = req["expiresAtMs"].asDouble();
      if (!std::isfinite(expiresAtMs) || expiresAtMs <= epochNowMs()) {
        fail(physical_code::kLeaseRequired, "The input lease already expired.");
      }
      std::string label;
      if (req["label"].isString()) {
        label = sanitizeNoticeLabel(req["label"].asString(), "");
      } else if (lease_.has_value() && lease_->holderId == holderId) {
        label = lease_->label;
      }
      if (!pressedBy_.empty() && (pressedBy_ != holderId || !isPhysicalLeaseValid(lease_, holderId, epochNowMs()))) {
        liftPointer();
      }
      const auto prevLease = lease_;
      lease_ = PhysicalLease{holderId, label, expiresAtMs};
      if (!showNotice(consent)) {
        lease_ = prevLease;
        postSignal(kMsgTrayCheck);
        fail(physical_code::kNoNotice, "This PC cannot show the sharing status icon, so its screen is not shared.");
      }
      return Json::object();
    }

    if (op == "physical.lease.clear") {
      liftPointer();
      lease_.reset();
      if (const auto consent = readConsentFile(consentPath_)) {
        if (!showNotice(*consent)) {
          postSignal(kMsgTrayCheck);
        }
      }
      return Json::object();
    }

    if (op == "physical.input") {
      try {
        return handleInput(req);
      } catch (...) {
        if (req["holderId"].str() == pressedBy_) liftPointer();
        throw;
      }
    }

    fail(code::kUnknownOp, "Unknown operation " + op + ".");
  }

  // Verifies the hit window at virtual-screen point `pt` is neither our own
  // process/menu, our notification area status icon, nor an elevated
  // administrator window.
  void requirePointerAllowed(const PhysicalPoint& pt) const {
    const bool menuOpen = notice_.isMenuOpen();
    if (menuOpen) {
      fail(physical_code::kCovered, "The sharing menu is open. Nothing was sent.");
    }
    HWND hit = WindowFromPoint(POINT{pt.x, pt.y});
    HWND root = hit ? GetAncestor(hit, GA_ROOT) : nullptr;
    if (!root) root = hit;
    DWORD hitPid = 0;
    if (root) GetWindowThreadProcessId(root, &hitPid);
    const bool hitElevated = root ? isWindowElevated(root) : false;
    std::optional<PhysicalRect> protectedRect;
    const uint32_t trayPid = notice_.trayOwnerPid();
    if (trayPid != 0 && hitPid == trayPid) {
      protectedRect = notice_.trayIconRect();
    }
    if (!allowsPhysicalPointer(hitPid, hitElevated, GetCurrentProcessId(), selfElevated(), pt, protectedRect,
                               menuOpen)) {
      fail(physical_code::kCovered,
           "Something else is in front there, or an administrator window is under the pointer. Nothing was sent.");
    }
  }

  void requireKeysAllowed(int displayCount) const {
    const bool menuOpen = notice_.isMenuOpen();
    if (menuOpen) {
      fail(physical_code::kCovered, "The sharing menu is open. Nothing was sent.");
    }
    HWND fg = GetForegroundWindow();
    DWORD fgPid = 0;
    PhysicalRect fgFrame{};
    bool fgElevated = false;
    if (fg && IsWindow(fg)) {
      HWND root = GetAncestor(fg, GA_ROOT);
      if (root) fg = root;
      GetWindowThreadProcessId(fg, &fgPid);
      fgElevated = isWindowElevated(fg);
      RECT r{};
      if (FAILED(DwmGetWindowAttribute(fg, DWMWA_EXTENDED_FRAME_BOUNDS, &r, sizeof(r)))) {
        GetWindowRect(fg, &r);
      }
      fgFrame = PhysicalRect{r.left, r.top, r.right, r.bottom};
    }
    if (!allowsPhysicalKeys(displayCount, fg != nullptr && IsWindow(fg), fgPid, fgElevated, fgFrame, frame_,
                            GetCurrentProcessId(), selfElevated(), menuOpen)) {
      fail(physical_code::kCovered,
           "The keyboard focus is on another display or an administrator window. Nothing was sent.");
    }
  }

  PhysicalPoint parseGlobalPoint(const Json& obj) const {
    if (!obj.isObject() || !obj["x"].isNumber() || !obj["y"].isNumber()) {
      fail(physical_code::kOutside, "That point is outside the shared screen.");
    }
    const auto pt = mapLocalPointToGlobal(obj["x"].asDouble(), obj["y"].asDouble(), frame_);
    if (!pt.has_value()) {
      fail(physical_code::kOutside, "That point is outside the shared screen.");
    }
    return *pt;
  }

  // Guarded drag: re-checks consent, lock, lease, bounds, notice/elevation, and
  // Stop button clicks at every step, always lifting the left mouse button via
  // RAII on any early exit.
  void performGuardedDrag(const PhysicalPoint& from, const PhysicalPoint& to, int durationMs,
                          const std::string& holderId) {
    const PhysicalRect bounds = frame_;
    auto makeMouse = [](int x, int y, DWORD flags) {
      const int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
      const int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
      const int vw = std::max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN) - 1);
      const int vh = std::max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN) - 1);
      INPUT in{};
      in.type = INPUT_MOUSE;
      in.mi.dx = static_cast<LONG>((static_cast<int64_t>(x - vx) * 65535) / vw);
      in.mi.dy = static_cast<LONG>((static_cast<int64_t>(y - vy) * 65535) / vh);
      in.mi.dwFlags = flags | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
      return in;
    };
    auto sendInputs = [](std::vector<INPUT>& list) {
      return list.empty() || SendInput(static_cast<UINT>(list.size()), list.data(), sizeof(INPUT)) == list.size();
    };

    std::vector<INPUT> begin = {makeMouse(from.x, from.y, MOUSEEVENTF_MOVE),
                                makeMouse(from.x, from.y, MOUSEEVENTF_LEFTDOWN)};
    if (!sendInputs(begin)) fail(physical_code::kLocked, "This PC is locked. Unlock it at the PC first.");

    PhysicalPoint reached = from;
    bool buttonDown = true;
    struct ReleaseGuard {
      PhysicalPoint& at;
      bool& down;
      decltype(makeMouse)& build;
      decltype(sendInputs)& post;
      ~ReleaseGuard() {
        if (down) {
          std::vector<INPUT> up = {build(at.x, at.y, MOUSEEVENTF_LEFTUP)};
          post(up);
        }
      }
    } guard{reached, buttonDown, makeMouse, sendInputs};

    const int duration = std::clamp(durationMs, 0, 5000);
    const int steps = std::max(1, std::min(160, duration / 16));
    const DWORD stepSleepMs = duration > 0 ? static_cast<DWORD>(std::max(1, duration / steps)) : 0;

    for (int i = 1; i <= steps; ++i) {
      if (stepSleepMs > 0) Sleep(stepSleepMs);
      notice_.pumpMessages();
      if (ended_ || stdinClosed_) fail(physical_code::kNotAllowed, "Sharing ended.");
      const auto consent = readConsentFile(consentPath_);
      if (!consent.has_value() || !consent->control) {
        fail(physical_code::kNotAllowed, "Control of this PC was turned off.");
      }
      requireConsoleAndUnlocked();
      if (!isPhysicalLeaseValid(lease_, holderId, epochNowMs())) {
        fail(physical_code::kLeaseRequired, "Take control of this screen first.");
      }
      if (!notice_.isShowing()) {
        postSignal(kMsgTrayCheck);
        fail(physical_code::kNoNotice, "The sharing status icon is not available, so input was refused.");
      }
      if (notice_.isMenuOpen()) {
        fail(physical_code::kCovered, "The sharing menu is open. Nothing was sent.");
      }
      const double t = static_cast<double>(i) / static_cast<double>(steps);
      const PhysicalPoint pt{
          static_cast<int>(std::llround(from.x + (to.x - from.x) * t)),
          static_cast<int>(std::llround(from.y + (to.y - from.y) * t)),
      };
      if (!bounds.containsPoint(pt.x, pt.y)) {
        fail(physical_code::kCovered, "That drag left the shared display.");
      }
      requirePointerAllowed(pt);
      std::vector<INPUT> move = {makeMouse(pt.x, pt.y, MOUSEEVENTF_MOVE)};
      if (!sendInputs(move)) fail(physical_code::kLocked, "This PC is locked. Unlock it at the PC first.");
      reached = pt;
    }

    std::vector<INPUT> endInputs = {makeMouse(to.x, to.y, MOUSEEVENTF_LEFTUP)};
    buttonDown = false;
    if (!sendInputs(endInputs)) fail(physical_code::kLocked, "This PC is locked. Unlock it at the PC first.");
  }

  Json handleInput(const Json& req) {
    const std::string holderId = req["holderId"].str();
    const std::string kind = requireString(req, "kind");

    if (kind == "releaseInput") {
      // Panic release: allowed even after view-only downgrade or lease expiry,
      // unless a different device currently holds a live lease.
      if (lease_.has_value() && lease_->expiresAtMs > epochNowMs() && lease_->holderId != holderId) {
        fail(physical_code::kLeaseRequired, "Someone else is controlling this screen.");
      }
      liftPointer();
      return Json::object();
    }

    const auto consent = requireConsent();
    if (!consent.control) fail(physical_code::kNotAllowed, "This PC only allows viewing.");
    requireConsoleAndUnlocked();
    if (!isPhysicalLeaseValid(lease_, holderId, epochNowMs())) {
      fail(physical_code::kLeaseRequired, "Take control of this screen first.");
    }
    if (posting_) fail(physical_code::kBusy, "The last action is still running.");
    if (!target_.has_value()) fail(physical_code::kTargetGone, "That display is gone.");

    const auto displays = enumeratePhysicalDisplays(DisplayDetails::Input);
    const auto located = findDisplay(displays, target_->id);
    if (!located.has_value()) fail(physical_code::kTargetGone, "That display is not connected.");
    if (located->monitor != targetMonitor_ || located->bounds != frame_) {
      fail(physical_code::kCovered, "The display changed size. Try again.");
    }
    if (!notice_.isShowing()) {
      postSignal(kMsgTrayCheck);
      fail(physical_code::kNoNotice, "The sharing status icon is not available, so input was refused.");
    }
    if (notice_.isMenuOpen()) {
      fail(physical_code::kCovered, "The sharing menu is open. Nothing was sent.");
    }

    posting_ = true;
    struct PostingGuard {
      bool& flag;
      ~PostingGuard() { flag = false; }
    } postingGuard{posting_};

    if (kind == "mouseDown" || kind == "mouseUp") {
      if (!streaming_ || req["button"].str() != "left" || req.has("modifiers")) {
        fail(code::kInvalidArgument, "Only a live unmodified left drag is supported.");
      }
      const PhysicalPoint pt = parseGlobalPoint(req);
      requirePointerAllowed(pt);
      const bool down = kind == "mouseDown";
      if (!down && pressedBy_ != holderId) return Json::object();
      if (down && (!pressedBy_.empty() || (GetAsyncKeyState(VK_LBUTTON) & 0x8000))) {
        fail(physical_code::kBusy, "The left mouse button is already down.");
      }
      if (!sendMove(pt.x, pt.y)) fail(physical_code::kLocked, "Unable to move the pointer.");
      if (down) {
        INPUT press{};
        press.type = INPUT_MOUSE;
        press.mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
        if (SendInput(1, &press, sizeof(INPUT)) != 1) fail(physical_code::kLocked, "Unable to press the mouse button.");
        pressedBy_ = holderId;
        lastPointerMove_ = nowMs();
      } else {
        liftPointer();
      }
      return Json::object();
    }

    if (kind == "move") {
      if (!pressedBy_.empty()) lastPointerMove_ = nowMs();
      const PhysicalPoint pt = parseGlobalPoint(req);
      requirePointerAllowed(pt);
      if (!sendMove(pt.x, pt.y)) fail(physical_code::kLocked, "This PC is locked. Unlock it at the PC first.");
      return Json::object();
    }

    liftPointer();
    if (kind == "click") {
      const PhysicalPoint pt = parseGlobalPoint(req);
      requirePointerAllowed(pt);
      const std::string button = req["button"].str() == "right" ? "right" : "left";
      const int count = static_cast<int>(std::clamp<int64_t>(req["count"].asInt(1), 1, 3));
      if (!sendClick(pt.x, pt.y, button, count)) {
        fail(physical_code::kLocked, "This PC is locked. Unlock it at the PC first.");
      }
      return Json::object();
    }

    if (kind == "scroll") {
      const PhysicalPoint pt = parseGlobalPoint(req);
      requirePointerAllowed(pt);
      const std::string direction = requireString(req, "direction");
      if (direction != "up" && direction != "down" && direction != "left" && direction != "right") {
        fail(code::kInvalidArgument, "scroll needs direction up, down, left, or right.");
      }
      const int amount = static_cast<int>(std::clamp<int64_t>(req["amount"].asInt(3), 1, 50));
      if (!sendScroll(pt.x, pt.y, direction, amount)) {
        fail(physical_code::kLocked, "This PC is locked. Unlock it at the PC first.");
      }
      return Json::object();
    }

    if (kind == "drag") {
      const PhysicalPoint from = parseGlobalPoint(req["from"]);
      const PhysicalPoint to = parseGlobalPoint(req["to"]);
      requirePointerAllowed(from);
      requirePointerAllowed(to);
      const int durationMs = static_cast<int>(std::clamp<int64_t>(req["durationMs"].asInt(250), 0, 5000));
      performGuardedDrag(from, to, durationMs, holderId);
      return Json::object();
    }

    if (kind == "press") {
      const std::string key = requireString(req, "key");
      std::vector<std::string> modifiers;
      if (req.has("modifiers") && !req["modifiers"].isNull()) {
        if (!req["modifiers"].isArray()) {
          fail(code::kInvalidArgument, "modifiers must be an array.");
        }
        for (const auto& entry : req["modifiers"].items()) {
          if (!entry.isString() || !isSupportedPhysicalModifier(entry.asString())) {
            fail(code::kInvalidArgument, "This PC cannot press that modifier from here.");
          }
          modifiers.push_back(entry.asString());
        }
      }
      requireKeysAllowed(static_cast<int>(displays.size()));
      if (!sendKeys(key, modifiers)) {
        fail(physical_code::kLocked, "This PC is locked. Unlock it at the PC first.");
      }
      return Json::object();
    }

    if (kind == "type") {
      const std::string text = requireString(req, "text");
      const std::wstring wide = widen(text);
      if (wide.size() > kMaxTypedChars) {
        fail(code::kInvalidArgument, "Type at most " + std::to_string(kMaxTypedChars) + " characters at a time.");
      }
      for (size_t offset = 0; offset < wide.size(); offset += kTypeChunkChars) {
        if (offset > 0) {
          notice_.pumpMessages();
          if (ended_ || stdinClosed_) fail(physical_code::kNotAllowed, "Sharing ended.");
          const auto liveConsent = readConsentFile(consentPath_);
          if (!liveConsent.has_value() || !liveConsent->control) {
            fail(physical_code::kNotAllowed, "Control of this PC was turned off.");
          }
          requireConsoleAndUnlocked();
          if (!isPhysicalLeaseValid(lease_, holderId, epochNowMs())) {
            fail(physical_code::kLeaseRequired, "Take control of this screen first.");
          }
          if (!notice_.isShowing()) {
            postSignal(kMsgTrayCheck);
            fail(physical_code::kNoNotice, "The sharing status icon is not available, so input was refused.");
          }
          if (notice_.isMenuOpen()) {
            fail(physical_code::kCovered, "The sharing menu is open. Nothing was sent.");
          }
        }
        const auto currentDisplays = enumeratePhysicalDisplays(DisplayDetails::Input);
        requireKeysAllowed(static_cast<int>(currentDisplays.size()));
        const std::wstring chunk = wide.substr(offset, std::min(kTypeChunkChars, wide.size() - offset));
        if (!sendText(chunk, 0)) {
          fail(physical_code::kLocked, "This PC is locked. Unlock it at the PC first.");
        }
      }
      if (req["submit"].asBool()) {
        notice_.pumpMessages();
        const auto liveConsent = readConsentFile(consentPath_);
        if (ended_ || stdinClosed_ || !liveConsent.has_value() || !liveConsent->control) {
          fail(physical_code::kNotAllowed, "Control of this PC was turned off.");
        }
        requireConsoleAndUnlocked();
        if (!isPhysicalLeaseValid(lease_, holderId, epochNowMs())) {
          fail(physical_code::kLeaseRequired, "Take control of this screen first.");
        }
        if (!notice_.isShowing()) {
          postSignal(kMsgTrayCheck);
          fail(physical_code::kNoNotice, "The sharing status icon is not available, so input was refused.");
        }
        if (notice_.isMenuOpen()) {
          fail(physical_code::kCovered, "The sharing menu is open. Nothing was sent.");
        }
        requireKeysAllowed(static_cast<int>(enumeratePhysicalDisplays(DisplayDetails::Input).size()));
        if (!sendKeys("return", {})) {
          fail(physical_code::kLocked, "This PC is locked. Unlock it at the PC first.");
        }
      }
      return Json::object();
    }

    fail(code::kInvalidArgument, "Unknown input " + kind + ".");
  }

  std::wstring consentPath_;
  HWND controlWindow_ = nullptr;
  LineWriter output_;
  PhysicalRecordPipe pipe_;
  PhysicalCapture capture_;
  PhysicalAudio audio_;
  bool wantsAudio_ = false;
  int64_t lastAudioAttempt_ = 0;
  std::string pressedBy_;
  int64_t lastPointerMove_ = 0;
  PhysicalNotice notice_;
  PhysicalDisplayFit fit_;

  std::optional<PhysicalTarget> target_;
  std::string targetName_;
  HMONITOR targetMonitor_ = nullptr;
  PhysicalRect frame_{};
  double scale_ = 1.0;
  bool locked_ = false;
  std::atomic<bool> pausedForLock_{false};
  std::string viewer_ = "A paired device";
  std::optional<PhysicalLease> lease_;
  bool streaming_ = false;
  bool posting_ = false;
  bool switchingDisplay_ = false;
  bool timerStarted_ = false;
  std::atomic<bool> ended_{false};
  std::atomic<bool> stdinClosed_{false};

  std::mutex queueMutex_;
  std::deque<std::string> pendingLines_;

  std::mutex errorMutex_;
  std::string pendingCaptureError_;

  std::mutex backstopMutex_;
  std::condition_variable backstopCv_;
  std::atomic<bool> backstopStop_{false};
  std::thread backstopThread_;
};

LRESULT CALLBACK controlWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  auto* session = reinterpret_cast<PhysicalSession*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
  if (session) {
    switch (msg) {
      case kMsgRequest:
        session->drainRequests();
        return 0;
      case kMsgStdinClosed:
        session->onStdinClosed();
        return 0;
      case kMsgPipeBroken:
        session->onPipeBroken();
        return 0;
      case kMsgCaptureLocked:
        session->onCaptureLocked();
        return 0;
      case kMsgCaptureError:
        session->onCaptureError();
        return 0;
      case kMsgCtrlClose:
        session->onCtrlClose();
        return 0;
      case kMsgNoticeLost:
        session->onNoticeLostSignal();
        return 0;
      case kMsgTrayCheck:
        session->check();
        return 0;
      case WM_CLOSE:
        session->onCtrlClose();
        return 0;
      case WM_ENDSESSION:
        if (wp != 0) session->onSessionEnding();
        return 0;
      case WM_TIMER:
        if (wp == kCheckTimerId) session->check();
        return 0;
      case WM_DISPLAYCHANGE:
        session->check();
        return 0;
      default:
        break;
    }
  }
  return DefWindowProcW(hwnd, msg, wp, lp);
}

}  // namespace

int runPhysicalScreen(const std::wstring& consentPath) {
  if (consentPath.empty()) {
    logLine("physical-screen requires --consent-file <path>");
    return 64;
  }

  const HRESULT comHr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
  const HANDLE videoPipe = acquireInheritedVideoPipe();

  WNDCLASSEXW wc{};
  wc.cbSize = sizeof(wc);
  wc.lpfnWndProc = controlWndProc;
  wc.hInstance = GetModuleHandleW(nullptr);
  wc.lpszClassName = kControlClassName;
  RegisterClassExW(&wc);

  // Hidden top-level window (not HWND_MESSAGE) so it receives WM_DISPLAYCHANGE.
  HWND controlWindow = CreateWindowExW(0, kControlClassName, L"DAEX physical screen control", WS_OVERLAPPED, 0, 0, 0, 0,
                                       nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
  if (!controlWindow) {
    if (SUCCEEDED(comHr)) CoUninitialize();
    return 4;
  }

  PhysicalSession session(consentPath, controlWindow, videoPipe);
  SetWindowLongPtrW(controlWindow, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(&session));
  gPhysicalExited.store(false);
  gPhysicalControlWindow.store(controlWindow);
  SetConsoleCtrlHandler(physicalConsoleCtrlHandler, TRUE);
  auto exiting = std::make_shared<std::atomic<bool>>(false);

  std::thread stdinReader([&session, exiting] {
    LineReader input(GetStdHandle(STD_INPUT_HANDLE));
    std::string line;
    while (!exiting->load() && input.next(line)) {
      if (exiting->load()) return;
      if (!line.empty()) session.enqueueLine(std::move(line));
    }
    if (exiting->load()) return;
    session.notifyStdinClosed();
    // Brain closed stdin: hard backstop in case the UI thread is blocked.
    Sleep(2000);
    if (!exiting->load() && !session.isEnded()) {
      TerminateProcess(GetCurrentProcess(), 0);
    }
  });

  MSG msg{};
  while (!session.isEnded()) {
    const BOOL got = GetMessageW(&msg, nullptr, 0, 0);
    if (got <= 0) break;
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }

  exiting->store(true);
  gPhysicalControlWindow.store(nullptr);
  SetWindowLongPtrW(controlWindow, GWLP_USERDATA, 0);
  session.shutdown();
  DestroyWindow(controlWindow);
  if (SUCCEEDED(comHr)) CoUninitialize();
  gPhysicalExited.store(true);
  SetConsoleCtrlHandler(physicalConsoleCtrlHandler, FALSE);

  // Exit immediately after clean resource teardown so a blocking ReadFile on
  // stdin never stalls shutdown or races stack destruction.
  if (stdinReader.joinable()) stdinReader.detach();
  ExitProcess(0);
}

int runPhysicalFitGuard() {
  HANDLE inPipe = GetStdHandle(STD_INPUT_HANDLE);
  HANDLE outPipe = GetStdHandle(STD_OUTPUT_HANDLE);
  if (!inPipe || inPipe == INVALID_HANDLE_VALUE || !outPipe || outPipe == INVALID_HANDLE_VALUE) {
    return 2;
  }

  if (!writeAllToPipe(outPipe, "ready\n")) return 1;

  bool armed = false;
  std::wstring deviceName;
  std::wstring monitorId;
  bool registryMatches = false;
  PhysicalDisplayMode original{};
  PhysicalDisplayMode applied{};

  LineReader reader(inPipe);
  std::string line;
  while (reader.next(line)) {
    if (line.empty()) continue;
    Json msg;
    try {
      msg = Json::parse(line);
    } catch (...) {
      continue;
    }
    if (!msg.isObject()) continue;
    const std::string op = msg["op"].str();
    if (op == "arm") {
      const std::string dev = msg["device"].str();
      const auto orig = parsePhysicalDisplayMode(msg["original"]);
      const auto app = parsePhysicalDisplayMode(msg["applied"]);
      if (dev.empty() || !orig.has_value() || !app.has_value()) {
        (void)writeAllToPipe(outPipe, "error\n");
        continue;
      }
      deviceName = widen(dev);
      monitorId = widen(msg["monitorId"].str());
      registryMatches = msg["registryMatches"].asBool(false);
      original = *orig;
      applied = *app;
      armed = true;
      if (!writeAllToPipe(outPipe, "armed\n")) break;
    } else if (op == "commit") {
      const auto app = parsePhysicalDisplayMode(msg["applied"]);
      if (!armed || !app.has_value()) {
        (void)writeAllToPipe(outPipe, "error\n");
        continue;
      }
      applied = *app;
      if (!writeAllToPipe(outPipe, "committed\n")) break;
    } else if (op == "disarm") {
      armed = false;
      (void)writeAllToPipe(outPipe, "disarmed\n");
      return 0;
    }
  }

  if (!armed || deviceName.empty() || !original.valid() || !applied.valid()) {
    return 0;
  }

  // Parent process exited or crashed without disarming. Restore original mode
  // ONLY if the display is still primary, uncloned, same monitor, and still on
  // the exact mode applied by the session (respecting manual user changes).
  int lockWaits = 0;
  int unlockedFailures = 0;
  for (;;) {
    if (!inConsoleSession() || isSessionLocked()) {
      if (++lockWaits > kFitGuardMaxLockWaits) return 0;
      Sleep(500);
      continue;
    }
    if (!canStillRestoreDisplayMode(deviceName, monitorId, applied)) {
      return 0;
    }
    if (restoreOriginalDisplayMode(deviceName, original, registryMatches)) {
      return 0;
    }
    if (!inConsoleSession() || isSessionLocked()) {
      if (++lockWaits > kFitGuardMaxLockWaits) return 0;
      Sleep(500);
      continue;
    }
    if (++unlockedFailures >= kFitGuardMaxRestoreAttempts) {
      return 0;
    }
    Sleep(200);
  }
}

}  // namespace ade
