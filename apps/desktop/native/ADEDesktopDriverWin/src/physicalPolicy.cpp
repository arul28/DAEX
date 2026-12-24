#include "physicalPolicy.h"

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstring>
#include <limits>
#include <map>

namespace ade {

namespace {

constexpr size_t kMaxNoticeLabelBytes = 64;

std::string lowerAscii(const std::string& input) {
  std::string out = input;
  std::transform(out.begin(), out.end(), out.begin(),
                 [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
  return out;
}

bool isWholeNumber(const Json& value, int64_t& out) {
  if (value.kind() == Json::Kind::Int) {
    out = value.asInt();
    return true;
  }
  if (value.kind() == Json::Kind::Double) {
    const double d = value.asDouble();
    if (!std::isfinite(d) || std::floor(d) != d) return false;
    if (d < static_cast<double>(std::numeric_limits<int64_t>::min()) ||
        d >= 9223372036854775808.0) {
      return false;
    }
    out = static_cast<int64_t>(d);
    return true;
  }
  return false;
}

}  // namespace

std::optional<PhysicalConsent> parsePhysicalConsent(const std::string& jsonText, double nowEpochMs) {
  if (jsonText.empty() || !std::isfinite(nowEpochMs)) return std::nullopt;
  Json doc;
  try {
    doc = Json::parse(jsonText);
  } catch (...) {
    return std::nullopt;
  }
  if (!doc.isObject()) return std::nullopt;

  int64_t version = 0;
  if (!isWholeNumber(doc["version"], version) || version != 1) return std::nullopt;

  const Json& allow = doc["allow"];
  if (!allow.isBool() || !allow.asBool()) return std::nullopt;

  const Json& control = doc["control"];
  if (!control.isBool()) return std::nullopt;

  // `expiresAtMs` must be explicitly present (either null or a finite future timestamp).
  if (!doc.has("expiresAtMs")) return std::nullopt;
  const Json& expiry = doc["expiresAtMs"];
  if (expiry.isNull()) {
    return PhysicalConsent{control.asBool(), std::nullopt};
  }
  if (!expiry.isNumber()) return std::nullopt;
  const double expiresAtMs = expiry.asDouble();
  if (!std::isfinite(expiresAtMs) || expiresAtMs <= nowEpochMs) return std::nullopt;
  return PhysicalConsent{control.asBool(), expiresAtMs};
}

std::optional<PhysicalTarget> parsePhysicalTarget(const Json& obj) {
  if (!obj.isObject()) return std::nullopt;
  const Json& typeField = obj["type"];
  if (!typeField.isString()) return std::nullopt;
  const std::string& typeStr = typeField.asString();
  PhysicalTarget::Type type;
  if (typeStr == "display") type = PhysicalTarget::Type::Display;
  else if (typeStr == "window") type = PhysicalTarget::Type::Window;
  else return std::nullopt;

  int64_t rawId = 0;
  if (!isWholeNumber(obj["id"], rawId)) return std::nullopt;
  if (rawId < 1 || rawId > static_cast<int64_t>(std::numeric_limits<uint32_t>::max())) return std::nullopt;
  return PhysicalTarget{type, static_cast<uint32_t>(rawId)};
}

std::optional<PhysicalFitSize> parsePhysicalFitSize(const Json& obj) {
  if (!obj.isObject()) return std::nullopt;
  int64_t w = 0;
  int64_t h = 0;
  if (!isWholeNumber(obj["width"], w) || !isWholeNumber(obj["height"], h)) return std::nullopt;
  if (w < kPhysicalFitMinWidth || w > kPhysicalFitMaxWidth || (w % 2) != 0) return std::nullopt;
  if (h < kPhysicalFitMinHeight || h > kPhysicalFitMaxHeight || (h % 2) != 0) return std::nullopt;
  return PhysicalFitSize{static_cast<int>(w), static_cast<int>(h)};
}

Json serializePhysicalDisplayMode(const PhysicalDisplayMode& mode) {
  Json out = Json::object();
  out["width"] = mode.width;
  out["height"] = mode.height;
  out["bitsPerPel"] = mode.bitsPerPel;
  out["frequency"] = mode.frequency;
  out["orientation"] = mode.orientation;
  out["fixedOutput"] = mode.fixedOutput;
  out["hasFixedOutput"] = mode.hasFixedOutput;
  return out;
}

std::optional<PhysicalDisplayMode> parsePhysicalDisplayMode(const Json& obj) {
  if (!obj.isObject()) return std::nullopt;
  auto readU32 = [&](const char* key, uint32_t& out) -> bool {
    int64_t v = 0;
    if (!isWholeNumber(obj[key], v)) return false;
    if (v < 0 || v > static_cast<int64_t>(std::numeric_limits<uint32_t>::max())) return false;
    out = static_cast<uint32_t>(v);
    return true;
  };
  PhysicalDisplayMode mode;
  if (!readU32("width", mode.width) || !readU32("height", mode.height) || !readU32("bitsPerPel", mode.bitsPerPel) ||
      !readU32("frequency", mode.frequency) || !readU32("orientation", mode.orientation) ||
      !readU32("fixedOutput", mode.fixedOutput)) {
    return std::nullopt;
  }
  const Json& hasFixed = obj["hasFixedOutput"];
  if (!hasFixed.isBool()) return std::nullopt;
  mode.hasFixedOutput = hasFixed.asBool();
  if (!mode.valid()) return std::nullopt;
  return mode;
}

bool isUnclonedPhysicalDisplay(const std::wstring& deviceName,
                               const std::vector<PhysicalDisplayPathInfo>& activePaths) {
  if (deviceName.empty() || activePaths.empty()) return false;
  auto eqIgnoreAsciiCase = [](const std::wstring& a, const std::wstring& b) {
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); ++i) {
      wchar_t ca = a[i];
      wchar_t cb = b[i];
      if (ca >= L'A' && ca <= L'Z') ca = static_cast<wchar_t>(ca - L'A' + L'a');
      if (cb >= L'A' && cb <= L'Z') cb = static_cast<wchar_t>(cb - L'A' + L'a');
      if (ca != cb) return false;
    }
    return true;
  };

  size_t matchIdx = activePaths.size();
  size_t matchCount = 0;
  for (size_t i = 0; i < activePaths.size(); ++i) {
    if (eqIgnoreAsciiCase(activePaths[i].gdiDeviceName, deviceName)) {
      matchIdx = i;
      ++matchCount;
    }
  }
  if (matchCount != 1) return false;

  const PhysicalDisplayPathInfo& target = activePaths[matchIdx];
  for (size_t i = 0; i < activePaths.size(); ++i) {
    if (i == matchIdx) continue;
    const PhysicalDisplayPathInfo& other = activePaths[i];
    if (other.adapterLow == target.adapterLow && other.adapterHigh == target.adapterHigh &&
        other.sourceId == target.sourceId) {
      return false;
    }
    if (target.hasPosition && other.hasPosition && other.posX == target.posX && other.posY == target.posY) {
      return false;
    }
  }
  return true;
}

bool isStandaloneVirtualDisplay(const std::wstring& deviceName,
                                const std::vector<PhysicalDisplayPathInfo>& activePaths) {
  if (!isUnclonedPhysicalDisplay(deviceName, activePaths)) return false;
  for (const auto& path : activePaths) {
    if (path.gdiDeviceName == deviceName && path.indirectVirtual && path.hasPosition) return true;
  }
  return false;
}

std::vector<PhysicalDisplayMode> rankPhysicalFitCandidates(const PhysicalDisplayMode& current,
                                                           const std::vector<PhysicalDisplayMode>& availableModes,
                                                           const PhysicalFitSize& fit, bool exactOnly) {
  if (!current.valid() || current.bitsPerPel < 24) return {};
  if (fit.width < kPhysicalFitMinWidth || fit.width > kPhysicalFitMaxWidth || (fit.width % 2) != 0) return {};
  if (fit.height < kPhysicalFitMinHeight || fit.height > kPhysicalFitMaxHeight || (fit.height % 2) != 0) return {};

  const double fitW = static_cast<double>(fit.width);
  const double fitH = static_cast<double>(fit.height);
  const double fitAspect = fitW / fitH;

  auto aspectError = [fitAspect](uint32_t w, uint32_t h) {
    const double aspect = static_cast<double>(w) / static_cast<double>(h);
    return std::abs(std::log(aspect / fitAspect));
  };
  auto sizeError = [fitW, fitH](uint32_t w, uint32_t h) {
    const double sw = std::abs(std::log(static_cast<double>(w) / fitW));
    const double sh = std::abs(std::log(static_cast<double>(h) / fitH));
    return 0.5 * (sw + sh);
  };
  auto totalScore = [](double aErr, double sErr) { return 2.0 * aErr + sErr; };

  const double curAspectErr = aspectError(current.width, current.height);
  const double curSizeErr = sizeError(current.width, current.height);
  const double curScore = totalScore(curAspectErr, curSizeErr);

  // Already close enough in both aspect and size: keep native mode.
  if (!exactOnly && curAspectErr <= 0.08 && curSizeErr <= 0.22) return {};

  const uint32_t maxAllowedW = std::max(current.width, static_cast<uint32_t>(kPhysicalFitMaxWidth));
  const uint32_t maxAllowedH = std::max(current.height, static_cast<uint32_t>(kPhysicalFitMaxHeight));
  const uint32_t minSafeFreq = (current.frequency > 0 && current.frequency < 50u) ? current.frequency : 50u;
  const uint32_t maxSafeFreq = std::max(current.frequency, 60u);

  auto freqDiff = [](uint32_t a, uint32_t b) -> uint32_t { return a > b ? (a - b) : (b - a); };
  auto freqRank = [&](uint32_t freq) -> int {
    if (freq == current.frequency) return 0;
    if (freqDiff(freq, current.frequency) <= 1u) return 1;
    if (freq <= current.frequency) return 2;
    return 3;
  };
  auto fixedOutputRank = [&](const PhysicalDisplayMode& m) -> int {
    if (m.hasFixedOutput == current.hasFixedOutput && (!m.hasFixedOutput || m.fixedOutput == current.fixedOutput)) {
      return 0;
    }
    if (!m.hasFixedOutput || m.fixedOutput == 0u) return 1;  // DMDFO_DEFAULT
    if (m.fixedOutput == 1u) return 2;                       // DMDFO_STRETCH
    return 3;
  };
  auto betterVariant = [&](const PhysicalDisplayMode& a, const PhysicalDisplayMode& b) -> bool {
    const int ra = freqRank(a.frequency);
    const int rb = freqRank(b.frequency);
    if (ra != rb) return ra < rb;
    const uint32_t da = freqDiff(a.frequency, current.frequency);
    const uint32_t db = freqDiff(b.frequency, current.frequency);
    if (da != db) return da < db;
    const int fa = fixedOutputRank(a);
    const int fb = fixedOutputRank(b);
    if (fa != fb) return fa < fb;
    return a.frequency > b.frequency;
  };

  std::map<std::pair<uint32_t, uint32_t>, PhysicalDisplayMode> bestBySize;
  for (const auto& m : availableModes) {
    if (!m.valid() || m.interlaced || m.grayscale) continue;
    if (m.bitsPerPel != current.bitsPerPel) continue;
    if (m.orientation != current.orientation) continue;
    if (m.width < static_cast<uint32_t>(kPhysicalFitMinWidth) ||
        m.height < static_cast<uint32_t>(kPhysicalFitMinHeight)) {
      continue;
    }
    if (m.width > maxAllowedW || m.height > maxAllowedH) continue;
    if (m.frequency < minSafeFreq || m.frequency > maxSafeFreq) continue;
    if (m.sameResolution(current)) continue;

    const auto key = std::make_pair(m.width, m.height);
    auto it = bestBySize.find(key);
    if (it == bestBySize.end() || betterVariant(m, it->second)) {
      bestBySize[key] = m;
    }
  }

  struct Scored {
    PhysicalDisplayMode mode;
    double aspectErr = 0.0;
    double sizeErr = 0.0;
    double score = 0.0;
  };

  std::vector<Scored> qualified;
  for (const auto& kv : bestBySize) {
    const PhysicalDisplayMode& m = kv.second;
    // Virtual displays must match the phone precisely, even for a small
    // posture change. Keep all of the colour, refresh and safety checks.
    if (exactOnly) {
      if (m.width == static_cast<uint32_t>(fit.width) && m.height == static_cast<uint32_t>(fit.height)) return {m};
      continue;
    }
    const double aErr = aspectError(m.width, m.height);
    const double sErr = sizeError(m.width, m.height);
    const double sc = totalScore(aErr, sErr);

    // Never trade into a materially worse aspect ratio.
    if (aErr > curAspectErr + 0.05) continue;

    const bool improvesAspect = (curAspectErr - aErr >= 0.10) && (curScore - sc >= 0.15);
    const bool improvesSize = (curSizeErr - sErr >= 0.25) && (curScore - sc >= 0.20);
    if (!improvesAspect && !improvesSize) continue;

    qualified.push_back(Scored{m, aErr, sErr, sc});
  }

  std::sort(qualified.begin(), qualified.end(), [&](const Scored& a, const Scored& b) {
    if (std::abs(a.score - b.score) > 0.015) return a.score < b.score;
    if (std::abs(a.aspectErr - b.aspectErr) > 0.01) return a.aspectErr < b.aspectErr;
    const uint32_t da = freqDiff(a.mode.frequency, current.frequency);
    const uint32_t db = freqDiff(b.mode.frequency, current.frequency);
    if (da != db) return da < db;
    const uint64_t areaA = static_cast<uint64_t>(a.mode.width) * a.mode.height;
    const uint64_t areaB = static_cast<uint64_t>(b.mode.width) * b.mode.height;
    if (areaA != areaB) return areaA > areaB;
    return a.mode.width > b.mode.width;
  });

  std::vector<PhysicalDisplayMode> out;
  out.reserve(qualified.size());
  for (const auto& s : qualified) out.push_back(s.mode);
  return out;
}

std::optional<PhysicalDisplayMode> selectPhysicalFitMode(const PhysicalDisplayMode& current,
                                                         const std::vector<PhysicalDisplayMode>& availableModes,
                                                         const PhysicalFitSize& fit) {
  const auto ranked = rankPhysicalFitCandidates(current, availableModes, fit);
  if (ranked.empty()) return std::nullopt;
  return ranked.front();
}

bool shouldRestorePhysicalDisplayMode(bool primary, bool uncloned, bool monitorIdMatches,
                                      const PhysicalDisplayMode& current, const PhysicalDisplayMode& applied) {
  if (!primary || !uncloned || !monitorIdMatches) return false;
  if (!current.valid() || !applied.valid()) return false;
  return current.matchesActive(applied);
}

std::optional<PhysicalPoint> mapLocalPointToGlobal(double x, double y, const PhysicalRect& frame) {
  if (!frame.valid() || !std::isfinite(x) || !std::isfinite(y)) return std::nullopt;
  const double w = static_cast<double>(frame.width());
  const double h = static_cast<double>(frame.height());
  if (x < 0.0 || y < 0.0 || x > w || y > h) return std::nullopt;
  const int localX = std::clamp(static_cast<int>(std::llround(x)), 0, frame.width() - 1);
  const int localY = std::clamp(static_cast<int>(std::llround(y)), 0, frame.height() - 1);
  return PhysicalPoint{frame.left + localX, frame.top + localY};
}

std::pair<int, int> computePhysicalCaptureSize(int width, int height, int maxSide) {
  const int w = std::max(2, width);
  const int h = std::max(2, height);
  const int limit = std::max(2, maxSide);
  const int longest = std::max(w, h);
  const double factor = longest > limit ? static_cast<double>(limit) / static_cast<double>(longest) : 1.0;
  auto evenClamped = [factor](int v) {
    const int scaled = static_cast<int>(std::llround(static_cast<double>(v) * factor));
    return std::max(2, (scaled / 2) * 2);
  };
  return {evenClamped(w), evenClamped(h)};
}

int clampPhysicalFps(int fps) {
  return std::clamp(fps, kPhysicalMinFps, kPhysicalMaxFps);
}

int parsePhysicalFps(const Json& value, int fallback) {
  if (!value.isNumber()) return clampPhysicalFps(fallback);
  const double raw = value.asDouble(static_cast<double>(fallback));
  if (!std::isfinite(raw)) return clampPhysicalFps(fallback);
  const double clamped = std::clamp(raw, static_cast<double>(kPhysicalMinFps), static_cast<double>(kPhysicalMaxFps));
  return clampPhysicalFps(static_cast<int>(std::llround(clamped)));
}

int computePhysicalDefaultBitrateKbps(int width, int height, int fps) {
  const int64_t safeW = std::max(2, width);
  const int64_t safeH = std::max(2, height);
  const int64_t safeFps = clampPhysicalFps(fps);
  return static_cast<int>(std::clamp<int64_t>(safeW * safeH * safeFps / 12500, 2000, 24000));
}

std::optional<bool> parsePhysicalCursorVisible(const Json& req) {
  if (!req.isObject() || !req.has("visible") || !req["visible"].isBool()) return std::nullopt;
  return req["visible"].asBool();
}

bool allowsPhysicalPointer(uint32_t hitPid, bool hitElevated, uint32_t ownPid, bool selfElevated,
                           const std::optional<PhysicalPoint>& point,
                           const std::optional<PhysicalRect>& protectedRect, bool menuOpen) {
  if (menuOpen) return false;
  if (ownPid != 0 && hitPid == ownPid) return false;
  if (!selfElevated && hitElevated) return false;
  if (point.has_value() && protectedRect.has_value() && protectedRect->valid() &&
      protectedRect->containsPoint(point->x, point->y)) {
    return false;
  }
  return true;
}

bool allowsPhysicalKeys(int displayCount, bool hasForeground, uint32_t fgPid, bool fgElevated,
                        const PhysicalRect& fgFrame, const PhysicalRect& targetFrame, uint32_t ownPid,
                        bool selfElevated, bool menuOpen) {
  if (menuOpen) return false;
  if (!targetFrame.valid()) return false;
  if (hasForeground) {
    if (ownPid != 0 && fgPid == ownPid) return false;
    if (!selfElevated && fgElevated) return false;
  }
  if (displayCount <= 1) return true;
  if (!hasForeground || !fgFrame.valid()) return false;
  const int midX = fgFrame.left + fgFrame.width() / 2;
  const int midY = fgFrame.top + fgFrame.height() / 2;
  return targetFrame.containsPoint(midX, midY);
}

bool isSupportedPhysicalModifier(const std::string& name) {
  const std::string n = lowerAscii(name);
  return n == "cmd" || n == "command" || n == "ctrl" || n == "control" ||
         n == "alt" || n == "opt" || n == "option" || n == "shift" ||
         n == "win" || n == "meta" || n == "super";
}

bool isPhysicalLeaseValid(const std::optional<PhysicalLease>& lease, const std::string& holderId, double nowEpochMs) {
  if (!lease.has_value() || holderId.empty() || !std::isfinite(nowEpochMs)) return false;
  if (lease->holderId != holderId) return false;
  return std::isfinite(lease->expiresAtMs) && lease->expiresAtMs > nowEpochMs;
}

std::vector<uint8_t> encodePhysicalVideoRecord(uint8_t type, bool keyframe, const uint8_t* data, size_t size) {
  std::vector<uint8_t> out(kPhysicalVideoHeaderBytes + size);
  out[0] = static_cast<uint8_t>(kPhysicalVideoMagic >> 24);
  out[1] = static_cast<uint8_t>(kPhysicalVideoMagic >> 16);
  out[2] = static_cast<uint8_t>(kPhysicalVideoMagic >> 8);
  out[3] = static_cast<uint8_t>(kPhysicalVideoMagic);
  out[4] = type;
  out[5] = keyframe ? kPhysicalVideoFlagKeyframe : 0;
  out[6] = 0;
  out[7] = 0;
  out[8] = static_cast<uint8_t>((size >> 24) & 0xFF);
  out[9] = static_cast<uint8_t>((size >> 16) & 0xFF);
  out[10] = static_cast<uint8_t>((size >> 8) & 0xFF);
  out[11] = static_cast<uint8_t>(size & 0xFF);
  if (size > 0 && data != nullptr) {
    std::memcpy(out.data() + kPhysicalVideoHeaderBytes, data, size);
  }
  return out;
}

std::string buildPhysicalConfigPayload(const std::string& codec, int width, int height) {
  Json config = Json::object();
  config["codec"] = codec;
  config["width"] = width;
  config["height"] = height;
  config["annexB"] = true;
  return config.dump();
}

uint32_t parseWindowsDisplayId(const std::wstring& deviceName) {
  uint64_t parsed = 0;
  bool foundDigit = false;
  for (wchar_t c : deviceName) {
    if (c >= L'0' && c <= L'9') {
      foundDigit = true;
      parsed = parsed * 10 + static_cast<uint64_t>(c - L'0');
      if (parsed > std::numeric_limits<uint32_t>::max()) {
        parsed = 0;
        foundDigit = false;
        break;
      }
    }
  }
  if (foundDigit && parsed >= 1) return static_cast<uint32_t>(parsed);
  // Deterministic non-zero fallback hash when Windows omits a display index.
  uint32_t hash = 2166136261u;
  for (wchar_t c : deviceName) {
    hash ^= static_cast<uint32_t>(c);
    hash *= 16777619u;
  }
  return hash == 0 ? 1u : hash;
}

std::string sanitizeNoticeLabel(const std::string& raw, const std::string& fallback) {
  std::string out;
  out.reserve(std::min(raw.size(), kMaxNoticeLabelBytes));
  bool prevSpace = true;
  for (unsigned char c : raw) {
    if (c < 0x20 || c == 0x7F) {
      if (!prevSpace) {
        out.push_back(' ');
        prevSpace = true;
      }
      continue;
    }
    if (c == ' ') {
      if (!prevSpace) {
        out.push_back(' ');
        prevSpace = true;
      }
      continue;
    }
    out.push_back(static_cast<char>(c));
    prevSpace = false;
    if (out.size() >= kMaxNoticeLabelBytes) break;
  }
  while (!out.empty() && out.back() == ' ') out.pop_back();
  return out.empty() ? fallback : out;
}

std::string formatPhysicalNoticeMessage(bool control, const std::string& viewer, const std::string& controller) {
  if (control && !controller.empty()) {
    return "DAEX: " + controller + " is controlling this screen";
  }
  const std::string who = viewer.empty() ? "A paired device" : viewer;
  return "DAEX: " + who + (control ? " can see and control this screen" : " can see this screen");
}

std::string truncatePhysicalTrayTip(const std::string& message, size_t maxChars) {
  if (maxChars == 0) return {};
  size_t count = 0;
  size_t bytePos = 0;
  while (bytePos < message.size()) {
    const unsigned char c = static_cast<unsigned char>(message[bytePos]);
    size_t len = 1;
    if ((c & 0x80u) == 0) len = 1;
    else if ((c & 0xE0u) == 0xC0u) len = 2;
    else if ((c & 0xF0u) == 0xE0u) len = 3;
    else if ((c & 0xF8u) == 0xF0u) len = 4;
    if (bytePos + len > message.size()) len = 1;
    if (count >= maxChars) break;
    bytePos += len;
    ++count;
  }
  return message.substr(0, bytePos);
}

std::string escapeWin32MenuText(const std::string& text) {
  std::string out;
  out.reserve(text.size());
  for (char c : text) {
    out.push_back(c);
    if (c == '&') out.push_back('&');
  }
  return out;
}

}  // namespace ade
