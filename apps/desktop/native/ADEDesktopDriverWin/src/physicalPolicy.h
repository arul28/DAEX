// Pure policy and framing rules for Windows physical screen sharing
// (`ade-desktop-driver.exe --physical-screen --consent-file <path>`).
//
// No Win32 window-server calls live here so every security gate — consent
// parsing, target validation, coordinate clamping, pointer/keyboard gating,
// capture sizing, lease checks, and binary video record framing — is unit-
// testable without touching a live desktop.

#pragma once

#include "json.h"

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace ade {

namespace physical_code {
constexpr const char* kNotAllowed = "physical_not_allowed";
constexpr const char* kPermission = "physical_permission_required";
constexpr const char* kTargetGone = "physical_target_gone";
constexpr const char* kCovered = "physical_target_covered";
constexpr const char* kOutside = "physical_point_outside";
constexpr const char* kLocked = "physical_locked";
constexpr const char* kBusy = "physical_busy";
constexpr const char* kNoNotice = "physical_notice_unavailable";
constexpr const char* kUnsupported = "unsupported";
constexpr const char* kLeaseRequired = "MAC_DESKTOP_INPUT_LEASE_REQUIRED";
}  // namespace physical_code

constexpr int kPhysicalProtocolVersion = 1;
constexpr uint32_t kPhysicalVideoMagic = 0xade1f00d;
constexpr uint8_t kPhysicalVideoTypeConfig = 1;
constexpr uint8_t kPhysicalVideoTypeAccessUnit = 2;
constexpr uint8_t kPhysicalVideoTypeSystemAudio = 3;
constexpr uint8_t kPhysicalVideoFlagKeyframe = 1;
constexpr size_t kPhysicalVideoHeaderBytes = 12;
constexpr int kPhysicalMaxCaptureSide = 2560;
constexpr int kPhysicalMinFps = 1;
constexpr int kPhysicalDefaultFps = 30;
constexpr int kPhysicalMaxFps = 60;
constexpr size_t kPhysicalMaxTrayTipChars = 127;
constexpr int kPhysicalFitMinWidth = 960;
constexpr int kPhysicalFitMaxWidth = 1920;
constexpr int kPhysicalFitMinHeight = 600;
constexpr int kPhysicalFitMaxHeight = 1440;

struct PhysicalConsent {
  bool control = false;
  // Empty when the consent does not expire until turned off.
  std::optional<double> expiresAtMs;
};

struct PhysicalTarget {
  enum class Type { Display, Window };
  Type type = Type::Display;
  uint32_t id = 0;
};

struct PhysicalRect {
  int left = 0;
  int top = 0;
  int right = 0;
  int bottom = 0;

  int width() const { return right - left; }
  int height() const { return bottom - top; }
  bool valid() const { return width() >= 1 && height() >= 1; }
  bool containsPoint(int x, int y) const { return x >= left && x < right && y >= top && y < bottom; }
  bool operator==(const PhysicalRect& other) const {
    return left == other.left && top == other.top && right == other.right && bottom == other.bottom;
  }
  bool operator!=(const PhysicalRect& other) const { return !(*this == other); }
};

struct PhysicalPoint {
  int x = 0;
  int y = 0;
  bool operator==(const PhysicalPoint& other) const { return x == other.x && y == other.y; }
};

struct PhysicalLease {
  std::string holderId;
  std::string label;
  double expiresAtMs = 0.0;
};

struct PhysicalFitSize {
  int width = 0;
  int height = 0;
  bool operator==(const PhysicalFitSize& other) const { return width == other.width && height == other.height; }
  bool operator!=(const PhysicalFitSize& other) const { return !(*this == other); }
};

struct PhysicalDisplayMode {
  uint32_t width = 0;
  uint32_t height = 0;
  uint32_t bitsPerPel = 0;
  uint32_t frequency = 0;
  uint32_t orientation = 0;
  uint32_t fixedOutput = 0;
  bool hasFixedOutput = false;
  bool interlaced = false;
  bool grayscale = false;

  bool valid() const { return width >= 1 && height >= 1 && bitsPerPel >= 1; }
  bool matchesActive(const PhysicalDisplayMode& other) const {
    return width == other.width && height == other.height && bitsPerPel == other.bitsPerPel &&
           frequency == other.frequency && orientation == other.orientation;
  }
  bool sameResolution(const PhysicalDisplayMode& other) const {
    return width == other.width && height == other.height;
  }
};

struct PhysicalDisplayPathInfo {
  std::wstring gdiDeviceName;
  uint32_t adapterLow = 0;
  int32_t adapterHigh = 0;
  uint32_t sourceId = 0;
  bool hasPosition = false;
  int32_t posX = 0;
  int32_t posY = 0;
  bool indirectVirtual = false;
};

// Strict v1 consent parser matching `machineDesktopPhysicalConsent.ts` and
// `PhysicalScreenPolicy.swift`. Returns nullopt on any missing, malformed,
// disallowed, or expired record.
std::optional<PhysicalConsent> parsePhysicalConsent(const std::string& jsonText, double nowEpochMs);

// Parses `{ type, id }` with integer id in [1, UINT32_MAX].
std::optional<PhysicalTarget> parsePhysicalTarget(const Json& obj);

// Parses `{ width, height }` bounded even whole numbers in [960..1920] x [600..1440].
std::optional<PhysicalFitSize> parsePhysicalFitSize(const Json& obj);

// Serializes/parses a display mode snapshot for the out-of-process restore guard.
Json serializePhysicalDisplayMode(const PhysicalDisplayMode& mode);
std::optional<PhysicalDisplayMode> parsePhysicalDisplayMode(const Json& obj);

// Returns true only when `deviceName` appears on exactly one active display
// path and shares neither its (adapter, sourceId) nor its desktop origin with
// another active path. Fails closed on empty/missing topology.
bool isUnclonedPhysicalDisplay(const std::wstring& deviceName,
                               const std::vector<PhysicalDisplayPathInfo>& activePaths);

// Windows must identify the output itself as virtual. A friendly name,
// a second display, or a USB/indirect wired monitor is insufficient.
bool isStandaloneVirtualDisplay(const std::wstring& deviceName,
                                const std::vector<PhysicalDisplayPathInfo>& activePaths);

// Ranks safe supported display modes against `fit` (best first) only when
// switching genuinely improves aspect/size over `current`. Returns empty when
// staying on `current` is better or close enough.
std::vector<PhysicalDisplayMode> rankPhysicalFitCandidates(const PhysicalDisplayMode& current,
                                                           const std::vector<PhysicalDisplayMode>& availableModes,
                                                           const PhysicalFitSize& fit, bool exactOnly = false);

std::optional<PhysicalDisplayMode> selectPhysicalFitMode(const PhysicalDisplayMode& current,
                                                         const std::vector<PhysicalDisplayMode>& availableModes,
                                                         const PhysicalFitSize& fit);

// Whether it is safe to restore the original mode: display is still primary,
// uncloned, same monitor identity (if known), and still on the exact mode this
// session applied (respecting any manual user change).
bool shouldRestorePhysicalDisplayMode(bool primary, bool uncloned, bool monitorIdMatches,
                                      const PhysicalDisplayMode& current, const PhysicalDisplayMode& applied);

// Maps a target-local point [0..width] x [0..height] to virtual-screen
// coordinates strictly inside `frame`. Pulls the far edge in by 1 px so
// coordinates never spill onto a neighboring display.
std::optional<PhysicalPoint> mapLocalPointToGlobal(double x, double y, const PhysicalRect& frame);

// Encoded H.264 dimensions: longest side at most `maxSide`, both even, >= 2.
std::pair<int, int> computePhysicalCaptureSize(int width, int height, int maxSide = kPhysicalMaxCaptureSide);

// Clamps requested physical capture fps into [1, 60].
int clampPhysicalFps(int fps);

// Parses a JSON fps number (rounding finite doubles) and clamps to [1, 60].
int parsePhysicalFps(const Json& value, int fallback = kPhysicalDefaultFps);

// Default uncapped H.264 target bitrate in kbps scaled by resolution and fps.
int computePhysicalDefaultBitrateKbps(int width, int height, int fps);

// Parses `{ visible: bool }` for `physical.stream.cursor`. Returns nullopt when
// `visible` is missing or not a JSON boolean.
std::optional<bool> parsePhysicalCursorVisible(const Json& req);

// Whether a pointer event at a hit window may be posted. Refuses when our
// tray menu is open, when hitting this helper's own windows or protected tray
// icon rect, or when targeting an elevated window from an un-elevated process.
bool allowsPhysicalPointer(uint32_t hitPid, bool hitElevated, uint32_t ownPid, bool selfElevated,
                           const std::optional<PhysicalPoint>& point = std::nullopt,
                           const std::optional<PhysicalRect>& protectedRect = std::nullopt, bool menuOpen = false);

// Whether keyboard input may be posted to the shared display. Refuses when our
// tray menu is open, when foreground belongs to this helper, when foreground is
// elevated (while un-elevated), and on multi-monitor setups when the foreground
// window center is outside `targetFrame` (or unknown).
bool allowsPhysicalKeys(int displayCount, bool hasForeground, uint32_t fgPid, bool fgElevated,
                        const PhysicalRect& fgFrame, const PhysicalRect& targetFrame, uint32_t ownPid,
                        bool selfElevated, bool menuOpen = false);

// Validates a modifier name supported by `sendKeys`. Refuses unknown names
// (such as `fn`) so no modifier is silently dropped.
bool isSupportedPhysicalModifier(const std::string& name);

// Checks whether `lease` authorizes `holderId` at `nowEpochMs`.
bool isPhysicalLeaseValid(const std::optional<PhysicalLease>& lease, const std::string& holderId, double nowEpochMs);

// Builds one 12-byte big-endian framed video record (`videoRecords.ts`).
std::vector<uint8_t> encodePhysicalVideoRecord(uint8_t type, bool keyframe, const uint8_t* data, size_t size);

// Builds the type-1 JSON config payload (`{codec, width, height, annexB}`).
std::string buildPhysicalConfigPayload(const std::string& codec, int width, int height);

// Derives a stable non-zero uint32 display id from a Windows GDI device name
// such as `\\.\DISPLAY1`, with a deterministic FNV-1a fallback.
uint32_t parseWindowsDisplayId(const std::wstring& deviceName);

// Strips control characters, collapses whitespace, caps at 64 ASCII-safe bytes.
std::string sanitizeNoticeLabel(const std::string& raw, const std::string& fallback);

// Builds the status copy shown in the Windows notification area tooltip and menu.
std::string formatPhysicalNoticeMessage(bool control, const std::string& viewer, const std::string& controller);

// Truncates UTF-8 text to at most `maxChars` Unicode code points for the
// Windows notification area tooltip (`NOTIFYICONDATAW::szTip`).
std::string truncatePhysicalTrayTip(const std::string& message, size_t maxChars = kPhysicalMaxTrayTipChars);

// Doubles '&' so Win32 menu items render literal ampersands instead of mnemonics.
std::string escapeWin32MenuText(const std::string& text);

}  // namespace ade
