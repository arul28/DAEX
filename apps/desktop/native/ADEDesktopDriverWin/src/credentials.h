#pragma once
#include "common.h"
#include <memory>

namespace ade {
// Passwords stay inside this native process and Windows Credential Manager.
// They never enter JSON, command-line arguments, logs, or the renderer.
struct WindowsCredential {
  std::wstring username;
  std::vector<wchar_t> password;
  WindowsCredential() = default;
  WindowsCredential(const WindowsCredential&) = delete;
  WindowsCredential& operator=(const WindowsCredential&) = delete;
  ~WindowsCredential() { if (!password.empty()) SecureZeroMemory(password.data(), password.size() * sizeof(wchar_t)); }
};
std::string credentialAccountKind(const std::wstring& username);
std::wstring credentialTarget(const std::wstring& home);
bool credentialSaved(const std::wstring& target);
std::unique_ptr<WindowsCredential> readCredential(const std::wstring& target);
// What the password dialog says, and whether it offers "Remember" (ticked at
// first). Null: the Save password wording, with no checkbox.
struct CredentialPrompt {
  const wchar_t* caption;
  const wchar_t* message;
  bool offerRemember;
};
// Opens the native password dialog on the calling thread, owned by a small
// topmost window of that thread so it opens in front of DAEX, not behind it.
// With `offerRemember`, `*remember` reports the checkbox.
std::unique_ptr<WindowsCredential> promptCredential(const std::atomic<bool>& stopping, int64_t deadline,
    const CredentialPrompt* prompt = nullptr, bool* remember = nullptr);
void saveCredential(const std::wstring& target, const WindowsCredential& credential);
void forgetCredential(const std::wstring& target);
}  // namespace ade
