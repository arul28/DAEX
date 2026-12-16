#pragma once

#include <windows.h>
#include <shellapi.h>
#include <string>
#include "copilot_eyes.h"

#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "advapi32.lib")

namespace copilot {

// App Paths, a conventional installation folder or a system GUI executable.
// Never pass the request itself, a document, a protocol or arguments to ShellExecute.
inline std::wstring InstalledApp(const std::wstring& exe) {
  std::vector<std::wstring> paths;
  const std::wstring key = L"Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\" + exe;
  for (HKEY hive : {HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE}) {
    wchar_t path[4096]{};
    DWORD bytes = sizeof(path);
    if (RegGetValueW(hive, key.c_str(), nullptr, RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ, nullptr, path, &bytes) == ERROR_SUCCESS) {
      std::wstring value(path);
      if (value.size() > 1 && value.front() == L'"' && value.back() == L'"') value = value.substr(1, value.size() - 2);
      paths.push_back(value);
    }
  }
  for (const auto var : {L"ProgramFiles", L"ProgramFiles(x86)", L"LOCALAPPDATA"}) {
    wchar_t base[4096]{};
    const DWORD length = GetEnvironmentVariableW(var, base, 4096);
    if (length && length < 4096) {
      if (_wcsicmp(exe.c_str(), L"Code.exe") == 0) {
        paths.push_back(std::wstring(base) + L"\\Microsoft VS Code\\Code.exe");
        paths.push_back(std::wstring(base) + L"\\Programs\\Microsoft VS Code\\Code.exe");
      }
      const std::wstring folder = exe.substr(0, exe.size() - 4);
      paths.push_back(std::wstring(base) + L"\\" + folder + L"\\" + exe);
      paths.push_back(std::wstring(base) + L"\\Programs\\" + folder + L"\\" + exe);
    }
  }
  for (const auto known : {L"notepad.exe", L"calc.exe", L"mspaint.exe", L"charmap.exe", L"snippingtool.exe"}) {
    wchar_t system[MAX_PATH]{};
    if (_wcsicmp(known, exe.c_str()) == 0 && GetSystemDirectoryW(system, MAX_PATH)) paths.push_back(std::wstring(system) + L"\\" + known);
  }
  for (const auto& path : paths) {
    if (path.size() < 4 || path[1] != L':' || path[2] != L'\\' || path.find(L':', 2) != std::wstring::npos) continue;
    const HANDLE file = CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, 0, nullptr);
    if (file == INVALID_HANDLE_VALUE) continue;
    wchar_t canonical[4096]{};
    const DWORD length = GetFinalPathNameByHandleW(file, canonical, 4096, FILE_NAME_NORMALIZED);
    CloseHandle(file);
    if (!length || length >= 4096) continue;
    const std::wstring resolved(canonical);
    if (resolved.size() < 7 || resolved[5] != L':' || resolved[6] != L'\\') continue;
    const auto leaf = resolved.substr(resolved.find_last_of(L'\\') + 1);
    if (!ProtectedApp(leaf) && _wcsicmp(leaf.c_str(), exe.c_str()) == 0) return resolved.substr(4);
  }
  return {};
}

inline std::string WindowAction(const Act& act, Gate& gate, uint64_t epoch) {
  auto exe = WideFrom(act.app);
  if (ProtectedApp(exe)) return "app_refused";
  if (_wcsicmp(exe.c_str(), L"Visual Studio Code") == 0) exe = L"Code";
  if (_wcsicmp(exe.c_str(), L"Google Chrome") == 0) exe = L"chrome";
  if (_wcsicmp(exe.c_str(), L"Microsoft Edge") == 0) exe = L"msedge";
  if (exe.size() < 4 || _wcsicmp(exe.c_str() + exe.size() - 4, L".exe")) exe += L".exe";
  if (ProtectedApp(exe)) return "app_refused";
  // Prefer the topmost matching process, never a substring of a document title.
  HWND window = GetTopWindow(nullptr);
  DWORD pid = 0;
  for (int i = 0; window && i < 1024; ++i, window = GetWindow(window, GW_HWNDNEXT)) {
    if (!IsWindowVisible(window) || (GetWindowLongPtrW(window, GWL_EXSTYLE) & WS_EX_TOOLWINDOW)) continue;
    DWORD candidate = 0;
    GetWindowThreadProcessId(window, &candidate);
    if (candidate && _wcsicmp(Eyes::ExeName(candidate).c_str(), exe.c_str()) == 0) {
      pid = candidate;
      break;
    }
  }
  bool ok = false;
  if (!pid) {
    if (act.action != "open") return "app_missing";
    const auto path = InstalledApp(exe);
    if (path.empty()) return "app_missing";
    if (!gate.Begin(epoch)) return "human_hold_active";
    ok = reinterpret_cast<INT_PTR>(ShellExecuteW(nullptr, L"open", path.c_str(), nullptr, nullptr, SW_SHOWNORMAL)) > 32;
    return ok ? "" : "window_failed";
  }
  const auto same = [&] {
    DWORD current = 0;
    GetWindowThreadProcessId(window, &current);
    return current == pid;
  };
  if (IsIconic(window) || (act.action == "tile" && IsZoomed(window))) {
    if (!gate.Post(epoch, [&] { if (same()) ShowWindowAsync(window, SW_RESTORE); })) return "human_hold_active";
  }
  if (act.action == "tile") {
    MONITORINFO monitor{};
    monitor.cbSize = sizeof(monitor);
    if (!GetMonitorInfoW(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), &monitor)) return "window_failed";
    const RECT& work = monitor.rcWork;
    const int w = (work.right - work.left) / (act.placement == "full" ? 1 : 2);
    const int h = (work.bottom - work.top) / (act.placement.find('-') == std::string::npos ? 1 : 2);
    const int x = act.placement.find("right") != std::string::npos ? work.right - w : work.left;
    const int y = act.placement.find("bottom") == 0 ? work.bottom - h : work.top;
    if (!gate.Post(epoch, [&] { ok = same() && SetWindowPos(window, nullptr, x, y, w, h, SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS); })) return "human_hold_active";
  } else {
    if (!same()) return "target_changed";
    if (!gate.Begin(epoch)) return "human_hold_active";
    ok = SetForegroundWindow(window) != FALSE;
    if (!ok && GetForegroundWindow() != window) {
      Eyes eyes;
      auto* uia = eyes.Automation();
      Com<IUIAutomationElement> root;
      if (uia && SUCCEEDED(uia->ElementFromHandle(window, root.Out())) && root && same()) {
        if (!gate.Begin(epoch)) return "human_hold_active";
        root->SetFocus();
      }
      if (GetForegroundWindow() != window) return "activation_denied";
    }
    ok = true;
  }
  return ok ? "" : "window_failed";
}

}  // namespace copilot
