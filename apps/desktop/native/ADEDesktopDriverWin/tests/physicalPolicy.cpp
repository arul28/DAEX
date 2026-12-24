// From a clean scratch directory under ADEDesktopDriverWin in an x64 MSVC prompt:
// cl /std:c++20 /EHsc /W4 /DUNICODE /D_UNICODE ..\tests\physicalPolicy.cpp ..\src\physicalPolicy.cpp ..\src\json.cpp
// Run physicalPolicy.exe. No desktop, window or input access is required.
#include "../src/physicalPolicy.h"

#undef NDEBUG
#include <cassert>
#include <cmath>
#include <limits>
#include <string>

using namespace ade;

int main() {
  const double now = 1'700'000'000'000.0;

  // Consent: valid view-only, valid view+control, and future expiry.
  {
    const auto viewOnly = parsePhysicalConsent(
        R"({"version":1,"allow":true,"control":false,"expiresAtMs":null})", now);
    assert(viewOnly.has_value() && !viewOnly->control && !viewOnly->expiresAtMs.has_value());

    const auto withControl = parsePhysicalConsent(
        R"({"version":1,"allow":true,"control":true,"expiresAtMs":1700000060000})", now);
    assert(withControl.has_value() && withControl->control && withControl->expiresAtMs.has_value());
    assert(*withControl->expiresAtMs == 1'700'000'060'000.0);
  }

  // Consent: fail closed on missing, expired, disallowed, wrong version, or malformed records.
  {
    const char* badRecords[] = {
        "",
        "{}",
        "not json",
        R"({"version":2,"allow":true,"control":false,"expiresAtMs":null})",
        R"({"version":1,"allow":false,"control":false,"expiresAtMs":null})",
        R"({"version":1,"allow":true,"control":"yes","expiresAtMs":null})",
        R"({"version":1,"allow":true,"control":true})",  // missing expiresAtMs
        R"({"version":1,"allow":true,"control":true,"expiresAtMs":"never"})",
        R"({"version":1,"allow":true,"control":true,"expiresAtMs":1700000000000})",  // exact expiry
        R"({"version":1,"allow":true,"control":true,"expiresAtMs":1699999999999})",  // past expiry
    };
    for (const char* record : badRecords) {
      assert(!parsePhysicalConsent(record, now).has_value());
    }
  }

  // Target parsing.
  {
    const auto display = parsePhysicalTarget(Json::parse(R"({"type":"display","id":2})"));
    assert(display.has_value() && display->type == PhysicalTarget::Type::Display && display->id == 2);

    const auto window = parsePhysicalTarget(Json::parse(R"({"type":"window","id":42})"));
    assert(window.has_value() && window->type == PhysicalTarget::Type::Window && window->id == 42);

    assert(!parsePhysicalTarget(Json::parse(R"({"type":"display","id":0})")).has_value());
    assert(!parsePhysicalTarget(Json::parse(R"({"type":"display","id":-1})")).has_value());
    assert(!parsePhysicalTarget(Json::parse(R"({"type":"display","id":1.5})")).has_value());
    assert(!parsePhysicalTarget(Json::parse(R"({"type":"lane","id":1})")).has_value());
    assert(!parsePhysicalTarget(Json::parse(R"({})")).has_value());
  }

  // Coordinate mapping: clamps far edge inside the display, supports negative monitor origins.
  {
    const PhysicalRect leftMonitor{-1920, 0, 0, 1080};
    const auto origin = mapLocalPointToGlobal(0, 0, leftMonitor);
    assert(origin.has_value() && origin->x == -1920 && origin->y == 0);

    const auto farEdge = mapLocalPointToGlobal(1920, 1080, leftMonitor);
    assert(farEdge.has_value() && farEdge->x == -1 && farEdge->y == 1079);
    assert(leftMonitor.containsPoint(farEdge->x, farEdge->y));

    assert(!mapLocalPointToGlobal(-0.1, 10, leftMonitor).has_value());
    assert(!mapLocalPointToGlobal(1920.1, 10, leftMonitor).has_value());
    assert(!mapLocalPointToGlobal(10, 1080.1, leftMonitor).has_value());
    assert(!mapLocalPointToGlobal(std::numeric_limits<double>::quiet_NaN(), 10, leftMonitor).has_value());
    assert(!mapLocalPointToGlobal(std::numeric_limits<double>::infinity(), 10, leftMonitor).has_value());
  }

  // Pointer gate: blocks our own windows, elevated windows (when un-elevated),
  // our protected tray icon rect, and any input while the tray menu is open.
  {
    assert(allowsPhysicalPointer(200, false, 100, false));
    assert(!allowsPhysicalPointer(100, false, 100, false));
    assert(!allowsPhysicalPointer(200, true, 100, false));
    assert(allowsPhysicalPointer(200, true, 100, true));

    const PhysicalRect trayRect{1820, 1040, 1860, 1080};
    assert(!allowsPhysicalPointer(200, false, 100, false, PhysicalPoint{1840, 1060}, trayRect, false));
    assert(allowsPhysicalPointer(200, false, 100, false, PhysicalPoint{1819, 1060}, trayRect, false));
    assert(!allowsPhysicalPointer(200, false, 100, false, PhysicalPoint{500, 500}, std::nullopt, true));
  }

  // Keyboard gate: multi-monitor requires foreground window center on the shared display,
  // and an open tray menu blocks all keyboard input.
  {
    const PhysicalRect primary{0, 0, 2560, 1440};
    const PhysicalRect onPrimary{100, 100, 900, 700};
    const PhysicalRect onSecondary{2600, 100, 3400, 700};

    // Single display allows normal foreground (even if unknown), still blocks self, elevated & open menu.
    assert(allowsPhysicalKeys(1, false, 0, false, {}, primary, 100, false));
    assert(allowsPhysicalKeys(1, true, 200, false, onPrimary, primary, 100, false));
    assert(!allowsPhysicalKeys(1, true, 100, false, onPrimary, primary, 100, false));
    assert(!allowsPhysicalKeys(1, true, 200, true, onPrimary, primary, 100, false));
    assert(!allowsPhysicalKeys(1, true, 200, false, onPrimary, primary, 100, false, true));

    // Multi-display requires foreground center inside target display.
    assert(allowsPhysicalKeys(2, true, 200, false, onPrimary, primary, 100, false));
    assert(!allowsPhysicalKeys(2, true, 200, false, onSecondary, primary, 100, false));
    assert(!allowsPhysicalKeys(2, false, 0, false, {}, primary, 100, false));
    assert(!allowsPhysicalKeys(2, true, 200, true, onPrimary, primary, 100, false));
    assert(!allowsPhysicalKeys(2, true, 200, false, onPrimary, primary, 100, false, true));
  }

  // Modifiers: reject unsupported modifier names so nothing is silently dropped.
  {
    assert(isSupportedPhysicalModifier("ctrl"));
    assert(isSupportedPhysicalModifier("cmd"));
    assert(isSupportedPhysicalModifier("alt"));
    assert(isSupportedPhysicalModifier("shift"));
    assert(isSupportedPhysicalModifier("win"));
    assert(!isSupportedPhysicalModifier("fn"));
    assert(!isSupportedPhysicalModifier(""));
  }

  // Lease checks.
  {
    const std::optional<PhysicalLease> lease = PhysicalLease{"machine:c1:t1", "iPhone", now + 60'000.0};
    assert(isPhysicalLeaseValid(lease, "machine:c1:t1", now));
    assert(!isPhysicalLeaseValid(lease, "machine:c2:t1", now));
    assert(!isPhysicalLeaseValid(lease, "machine:c1:t1", now + 60'000.0));
    assert(!isPhysicalLeaseValid(std::nullopt, "machine:c1:t1", now));
  }

  // Capture size scaling: capped at 2560, always even, >= 2.
  {
    const auto fhd = computePhysicalCaptureSize(1920, 1080);
    assert(fhd.first == 1920 && fhd.second == 1080);

    const auto uhd = computePhysicalCaptureSize(3840, 2160);
    assert(uhd.first == 2560 && uhd.second == 1440);

    const auto odd = computePhysicalCaptureSize(1365, 767);
    assert(odd.first == 1364 && odd.second == 766);

    const auto tiny = computePhysicalCaptureSize(1, 1);
    assert(tiny.first == 2 && tiny.second == 2);
  }

  // Binary video record framing and JSON config payload.
  {
    const std::string cfg = buildPhysicalConfigPayload("avc1.64002a", 2560, 1440);
    const Json parsedCfg = Json::parse(cfg);
    assert(parsedCfg["codec"].str() == "avc1.64002a");
    assert(parsedCfg["width"].asInt() == 2560);
    assert(parsedCfg["height"].asInt() == 1440);
    assert(parsedCfg["annexB"].asBool());

    const uint8_t payload[] = {0x00, 0x00, 0x00, 0x01, 0x65};
    const auto rec = encodePhysicalVideoRecord(kPhysicalVideoTypeAccessUnit, true, payload, sizeof(payload));
    assert(rec.size() == kPhysicalVideoHeaderBytes + sizeof(payload));
    assert(rec[0] == 0xAD && rec[1] == 0xE1 && rec[2] == 0xF0 && rec[3] == 0x0D);
    assert(rec[4] == kPhysicalVideoTypeAccessUnit);
    assert(rec[5] == kPhysicalVideoFlagKeyframe);
    assert(rec[6] == 0 && rec[7] == 0);
    assert(rec[8] == 0 && rec[9] == 0 && rec[10] == 0 && rec[11] == 5);
    assert(rec[12] == 0x00 && rec[16] == 0x65);
  }

  // Display id parsing and notice formatting.
  {
    assert(parseWindowsDisplayId(L"\\\\.\\DISPLAY1") == 1u);
    assert(parseWindowsDisplayId(L"\\\\.\\DISPLAY2") == 2u);
    assert(parseWindowsDisplayId(L"\\\\.\\DISPLAY12") == 12u);
    assert(parseWindowsDisplayId(L"VirtualMonitor") >= 1u);

    assert(sanitizeNoticeLabel("  Arul's\n\tiPhone  ", "fallback") == "Arul's iPhone");
    assert(sanitizeNoticeLabel("   ", "fallback") == "fallback");
    assert(formatPhysicalNoticeMessage(false, "iPhone", "") == "DAEX: iPhone can see this screen");
    assert(formatPhysicalNoticeMessage(true, "iPhone", "") == "DAEX: iPhone can see and control this screen");
    assert(formatPhysicalNoticeMessage(true, "iPhone", "iPad") == "DAEX: iPad is controlling this screen");
    // Even if controller is set, view-only consent never claims control.
    assert(formatPhysicalNoticeMessage(false, "iPhone", "iPad") == "DAEX: iPhone can see this screen");

    // Tray tooltip truncation respects UTF-8 code points and menu escaping doubles '&'.
    assert(truncatePhysicalTrayTip("DAEX sharing", 4) == "DAEX");
    assert(truncatePhysicalTrayTip("a\xC3\xA9""b", 2) == "a\xC3\xA9");
    assert(escapeWin32MenuText("R&D & QA") == "R&&D && QA");
  }

  // Physical stream fps (up to 60), default bitrate scaling, and cursor visibility parsing.
  {
    assert(clampPhysicalFps(0) == 1);
    assert(clampPhysicalFps(30) == 30);
    assert(clampPhysicalFps(60) == 60);
    assert(clampPhysicalFps(120) == 60);

    assert(parsePhysicalFps(Json(60)) == 60);
    assert(parsePhysicalFps(Json(59.6)) == 60);
    assert(parsePhysicalFps(Json(144)) == 60);
    assert(parsePhysicalFps(Json(-5)) == 1);
    assert(parsePhysicalFps(Json("60")) == 30);
    assert(parsePhysicalFps(Json()) == 30);

    assert(computePhysicalDefaultBitrateKbps(1920, 1080, 30) == 4976);
    assert(computePhysicalDefaultBitrateKbps(1920, 1080, 60) == 9953);
    assert(computePhysicalDefaultBitrateKbps(2560, 1440, 60) == 17694);
    assert(computePhysicalDefaultBitrateKbps(640, 360, 10) == 2000);

    const auto showCursor = parsePhysicalCursorVisible(Json::parse(R"({"visible":true})"));
    assert(showCursor.has_value() && *showCursor);
    const auto hideCursor = parsePhysicalCursorVisible(Json::parse(R"({"visible":false})"));
    assert(hideCursor.has_value() && !*hideCursor);
    assert(!parsePhysicalCursorVisible(Json::parse(R"({})")).has_value());
    assert(!parsePhysicalCursorVisible(Json::parse(R"({"visible":1})")).has_value());
    assert(!parsePhysicalCursorVisible(Json::parse(R"({"visible":"false"})")).has_value());
    assert(!parsePhysicalCursorVisible(Json::parse(R"({"visible":null})")).has_value());
  }

  // Fit size parsing: bounded even integers 960..1920 x 600..1440 (landscape or portrait).
  {
    const auto duo = parsePhysicalFitSize(Json::parse(R"({"width":1688,"height":1200})"));
    assert(duo.has_value() && duo->width == 1688 && duo->height == 1200);

    const auto minBound = parsePhysicalFitSize(Json::parse(R"({"width":960,"height":600})"));
    assert(minBound.has_value() && minBound->width == 960 && minBound->height == 600);

    const auto maxBound = parsePhysicalFitSize(Json::parse(R"({"width":1920,"height":1440})"));
    assert(maxBound.has_value() && maxBound->width == 1920 && maxBound->height == 1440);

    const auto portrait = parsePhysicalFitSize(Json::parse(R"({"width":960,"height":1440})"));
    assert(portrait.has_value() && portrait->width == 960 && portrait->height == 1440);

    const char* badFits[] = {
        "{}",
        "null",
        "[]",
        R"({"width":958,"height":600})",
        R"({"width":1922,"height":1080})",
        R"({"width":1280,"height":598})",
        R"({"width":1280,"height":1442})",
        R"({"width":961,"height":600})",
        R"({"width":1280,"height":721})",
        R"({"width":1280.5,"height":720})",
        R"({"width":"1280","height":720})",
        R"({"width":1280})",
    };
    for (const char* bad : badFits) {
      assert(!parsePhysicalFitSize(Json::parse(bad)).has_value());
    }
  }

  // Display mode serialization round-trip (used by out-of-process restore guard).
  {
    const PhysicalDisplayMode mode{1600, 1200, 32, 60, 0, 1, true, false, false};
    const Json serialized = serializePhysicalDisplayMode(mode);
    const auto parsed = parsePhysicalDisplayMode(serialized);
    assert(parsed.has_value());
    assert(parsed->matchesActive(mode));
    assert(parsed->hasFixedOutput && parsed->fixedOutput == 1u);

    assert(!parsePhysicalDisplayMode(Json::parse("{}")).has_value());
    assert(!parsePhysicalDisplayMode(Json::parse(
        R"({"width":0,"height":1080,"bitsPerPel":32,"frequency":60,"orientation":0,"fixedOutput":0,"hasFixedOutput":false})"))
                .has_value());
  }

  // Clone detection: fails closed on empty/missing, rejects same-source and overlapping-origin clones.
  {
    assert(!isUnclonedPhysicalDisplay(L"\\\\.\\DISPLAY1", {}));

    const PhysicalDisplayPathInfo p1{L"\\\\.\\DISPLAY1", 100, 0, 0, true, 0, 0};
    const PhysicalDisplayPathInfo p2{L"\\\\.\\DISPLAY2", 100, 0, 1, true, 2560, 0};
    assert(isUnclonedPhysicalDisplay(L"\\\\.\\DISPLAY1", {p1}));
    assert(isUnclonedPhysicalDisplay(L"\\\\.\\display1", {p1, p2}));
    assert(!isUnclonedPhysicalDisplay(L"\\\\.\\DISPLAY3", {p1, p2}));

    // Same GDI device / same (adapter, sourceId) clone -> reject.
    const PhysicalDisplayPathInfo sameSourceClone{L"\\\\.\\DISPLAY1", 100, 0, 0, true, 0, 0};
    assert(!isUnclonedPhysicalDisplay(L"\\\\.\\DISPLAY1", {p1, sameSourceClone}));

    // Cross-adapter clone sharing the same desktop origin -> reject.
    const PhysicalDisplayPathInfo crossAdapterClone{L"\\\\.\\DISPLAY2", 200, 0, 0, true, 0, 0};
    assert(!isUnclonedPhysicalDisplay(L"\\\\.\\DISPLAY1", {p1, crossAdapterClone}));

    auto virtualPath = p1;
    virtualPath.indirectVirtual = true;
    assert(!isStandaloneVirtualDisplay(p1.gdiDeviceName, {p1}));
    assert(isStandaloneVirtualDisplay(p1.gdiDeviceName, {virtualPath, p2}));
    assert(!isStandaloneVirtualDisplay(p1.gdiDeviceName, {virtualPath, sameSourceClone}));
    assert(!isStandaloneVirtualDisplay(p1.gdiDeviceName, {virtualPath, crossAdapterClone}));
    virtualPath.hasPosition = false;
    assert(!isStandaloneVirtualDisplay(p1.gdiDeviceName, {virtualPath}));
  }

  // Fit mode selection: improves aspect/size safely, refuses unsafe or marginal switches.
  {
    auto mkMode = [](uint32_t w, uint32_t h, uint32_t freq = 60, uint32_t bpp = 32, uint32_t orient = 0,
                     uint32_t fixed = 0, bool hasFixed = false, bool interlaced = false, bool gray = false) {
      return PhysicalDisplayMode{w, h, bpp, freq, orient, fixed, hasFixed, interlaced, gray};
    };

    // A small fold change must resize a virtual monitor exactly, without
    // letting a close physical mode or an unsafe refresh rate substitute.
    {
      const auto current = mkMode(960, 680);
      const PhysicalFitSize laptop{960, 684};
      assert(rankPhysicalFitCandidates(current, {mkMode(960, 684)}, laptop, true).size() == 1);
      assert(rankPhysicalFitCandidates(current, {mkMode(960, 682), mkMode(960, 684, 10)}, laptop, true).empty());
    }

    // Ultrawide 3440x1440 with Duo fit 1688x1200 -> picks 1600x1200 at matching refresh & default fixed output.
    {
      const auto cur = mkMode(3440, 1440, 60);
      const std::vector<PhysicalDisplayMode> modes = {
          mkMode(3440, 1440, 60),
          mkMode(2560, 1440, 60),
          mkMode(1920, 1080, 60),
          mkMode(1600, 1200, 60, 32, 0, 2, true),   // DMDFO_CENTER
          mkMode(1600, 1200, 60, 32, 0, 0, true),   // DMDFO_DEFAULT (preferred)
          mkMode(1600, 1200, 120, 32, 0, 0, true),  // > current 60Hz (filtered)
          mkMode(800, 600, 60),                     // below 960x600 floor (filtered)
      };
      const auto chosen = selectPhysicalFitMode(cur, modes, PhysicalFitSize{1688, 1200});
      assert(chosen.has_value());
      assert(chosen->width == 1600u && chosen->height == 1200u);
      assert(chosen->frequency == 60u && chosen->fixedOutput == 0u);
    }

    // 1920x1080 already matches 1920x1080 or close 1600x900 -> stay native.
    {
      const auto cur = mkMode(1920, 1080, 60);
      const std::vector<PhysicalDisplayMode> modes = {
          mkMode(1920, 1080, 60),
          mkMode(1600, 900, 60),
          mkMode(1280, 720, 60),
      };
      assert(!selectPhysicalFitMode(cur, modes, PhysicalFitSize{1920, 1080}).has_value());
      assert(!selectPhysicalFitMode(cur, modes, PhysicalFitSize{1600, 900}).has_value());
      // Same 16:9-only monitor asked for 1688x1200: 1600x900 doesn't improve aspect/size -> stay native.
      assert(!selectPhysicalFitMode(cur, modes, PhysicalFitSize{1688, 1200}).has_value());
    }

    // 1920x1080 with 4:3 1440x1080 available for 1688x1200 fit -> picks 1440x1080.
    {
      const auto cur = mkMode(1920, 1080, 60);
      const std::vector<PhysicalDisplayMode> modes = {
          mkMode(1920, 1080, 60),
          mkMode(1440, 1080, 60),
          mkMode(1600, 900, 60),
      };
      const auto chosen = selectPhysicalFitMode(cur, modes, PhysicalFitSize{1688, 1200});
      assert(chosen.has_value() && chosen->width == 1440u && chosen->height == 1080u);
    }

    // 4K 3840x2160 with 1920x1080 fit -> picks 1920x1080 (real size improvement).
    {
      const auto cur = mkMode(3840, 2160, 60);
      const std::vector<PhysicalDisplayMode> modes = {
          mkMode(3840, 2160, 60),
          mkMode(2560, 1440, 60),
          mkMode(1920, 1080, 60),
      };
      const auto chosen = selectPhysicalFitMode(cur, modes, PhysicalFitSize{1920, 1080});
      assert(chosen.has_value() && chosen->width == 1920u && chosen->height == 1080u);
    }

    // Portrait fit 960x1440 on landscape monitor NEVER rotates orientation (rejects orientation=1).
    {
      const auto cur = mkMode(2560, 1440, 60, 32, 0);
      const std::vector<PhysicalDisplayMode> modes = {
          mkMode(2560, 1440, 60, 32, 0),
          mkMode(960, 1440, 60, 32, 1),   // rotated: forbidden!
          mkMode(1600, 1200, 60, 32, 0),  // landscape 4:3: safe!
      };
      const auto chosen = selectPhysicalFitMode(cur, modes, PhysicalFitSize{960, 1440});
      assert(chosen.has_value() && chosen->orientation == 0u && chosen->width == 1600u && chosen->height == 1200u);
    }

    // Unsafe modes (interlaced, grayscale, 16-bit, 24Hz, <960x600) are never selected.
    {
      const auto cur = mkMode(3440, 1440, 60, 32, 0);
      const std::vector<PhysicalDisplayMode> modes = {
          mkMode(1600, 1200, 60, 16, 0),                // 16-bit
          mkMode(1600, 1200, 24, 32, 0),                // 24Hz
          mkMode(1600, 1200, 60, 32, 0, 0, false, true, false),  // interlaced
          mkMode(1600, 1200, 60, 32, 0, 0, false, false, true),  // grayscale
          mkMode(1600, 1200, 60, 32, 1),                // rotated
          mkMode(800, 600, 60, 32, 0),                  // too small
      };
      assert(!selectPhysicalFitMode(cur, modes, PhysicalFitSize{1688, 1200}).has_value());
    }
  }

  // Restore safety gate: respects manual user changes and topology changes.
  {
    const PhysicalDisplayMode applied{1600, 1200, 32, 60, 0, 0, false, false, false};
    const PhysicalDisplayMode manualRes{1920, 1080, 32, 60, 0, 0, false, false, false};
    const PhysicalDisplayMode manualHz{1600, 1200, 32, 120, 0, 0, false, false, false};
    const PhysicalDisplayMode manualRotate{1600, 1200, 32, 60, 1, 0, false, false, false};

    assert(shouldRestorePhysicalDisplayMode(true, true, true, applied, applied));
    assert(!shouldRestorePhysicalDisplayMode(false, true, true, applied, applied));
    assert(!shouldRestorePhysicalDisplayMode(true, false, true, applied, applied));
    assert(!shouldRestorePhysicalDisplayMode(true, true, false, applied, applied));
    assert(!shouldRestorePhysicalDisplayMode(true, true, true, manualRes, applied));
    assert(!shouldRestorePhysicalDisplayMode(true, true, true, manualHz, applied));
    assert(!shouldRestorePhysicalDisplayMode(true, true, true, manualRotate, applied));
  }

  return 0;
}
