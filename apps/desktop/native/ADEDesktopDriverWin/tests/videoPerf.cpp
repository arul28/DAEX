// Deterministic correctness + performance probe for Windows BGRA->NV12
// conversion, half-size NV12 downscaling, and Media Foundation H.264 encoding
// (auto hardware MFT -> software fallback, plus explicit software baseline).
//
// From a clean scratch directory under ADEDesktopDriverWin in an x64 MSVC prompt:
// cl /nologo /std:c++20 /EHsc /O2 /MT /W4 /DUNICODE /D_UNICODE /D_WIN32_WINNT=0x0A00 /DWINVER=0x0A00 ..\tests\videoPerf.cpp ..\src\video.cpp ..\src\common.cpp ..\src\json.cpp /link user32.lib gdi32.lib ole32.lib oleaut32.lib shell32.lib wtsapi32.lib mfplat.lib mfreadwrite.lib mfuuid.lib wmcodecdspuuid.lib strmiids.lib ws2_32.lib uuid.lib
// Run videoPerf.exe. No desktop, window or input access is required.

#include "../src/video.h"

#include <objbase.h>

#include <algorithm>
#undef NDEBUG
#include <cassert>
#include <chrono>
#include <cstdio>
#include <cstdint>
#include <string>
#include <vector>

using namespace ade;

namespace {

using Clock = std::chrono::steady_clock;

void bgraToNv12Reference(const Frame& frame, std::vector<uint8_t>& nv12) {
  const int w = evenDown(frame.width);
  const int h = evenDown(frame.height);
  nv12.resize(static_cast<size_t>(w) * static_cast<size_t>(h) * 3 / 2);
  uint8_t* yPlane = nv12.data();
  uint8_t* uvPlane = nv12.data() + static_cast<size_t>(w) * static_cast<size_t>(h);
  const uint8_t* src = frame.bgra.data();
  const size_t stride = static_cast<size_t>(frame.width) * 4;
  for (int y = 0; y < h; ++y) {
    const uint8_t* row = src + static_cast<size_t>(y) * stride;
    uint8_t* out = yPlane + static_cast<size_t>(y) * static_cast<size_t>(w);
    for (int x = 0; x < w; ++x) {
      const int b = row[x * 4], g = row[x * 4 + 1], r = row[x * 4 + 2];
      out[x] = static_cast<uint8_t>(((66 * r + 129 * g + 25 * b + 128) >> 8) + 16);
    }
  }
  for (int y = 0; y < h; y += 2) {
    const uint8_t* row0 = src + static_cast<size_t>(y) * stride;
    const uint8_t* row1 = row0 + stride;
    uint8_t* out = uvPlane + static_cast<size_t>(y / 2) * static_cast<size_t>(w);
    for (int x = 0; x < w; x += 2) {
      int b = 0, g = 0, r = 0;
      for (int dy = 0; dy < 2; ++dy) {
        const uint8_t* p = (dy ? row1 : row0) + static_cast<size_t>(x) * 4;
        b += p[0] + p[4];
        g += p[1] + p[5];
        r += p[2] + p[6];
      }
      b >>= 2;
      g >>= 2;
      r >>= 2;
      out[x] = static_cast<uint8_t>(((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128);
      out[x + 1] = static_cast<uint8_t>(((112 * r - 94 * g - 18 * b + 128) >> 8) + 128);
    }
  }
}

void fillDeterministicDesktopPattern(Frame& frame, int step) {
  const int w = frame.width;
  const int h = frame.height;
  // Deterministic UI-like backdrop with gradients, high-contrast lines, and extreme RGB corners.
  for (int y = 0; y < h; ++y) {
    uint8_t* row = frame.bgra.data() + static_cast<size_t>(y) * static_cast<size_t>(w) * 4;
    for (int x = 0; x < w; ++x) {
      const bool bar = ((x + step * 7) % 64) < 2 || ((y + step * 5) % 48) < 2;
      row[x * 4 + 0] = bar ? uint8_t{255} : static_cast<uint8_t>((x * 5 + y * 3 + step * 11) & 0xFF);
      row[x * 4 + 1] = bar ? uint8_t{0} : static_cast<uint8_t>((x * 3 + y * 7 + step * 17) & 0xFF);
      row[x * 4 + 2] = bar ? uint8_t{255} : static_cast<uint8_t>((x * 11 + y * 2 + step * 13) & 0xFF);
      row[x * 4 + 3] = static_cast<uint8_t>((x ^ y) & 0xFF);
    }
  }
  // Seed all extreme RGB vertices in the first pixels when large enough.
  const uint8_t corners[6][3] = {
      {0, 0, 0}, {255, 255, 255}, {255, 0, 0}, {0, 255, 0}, {0, 0, 255}, {128, 64, 192},
  };
  for (int i = 0; i < 6 && i < w; ++i) {
    frame.bgra[static_cast<size_t>(i) * 4 + 0] = corners[i][0];
    frame.bgra[static_cast<size_t>(i) * 4 + 1] = corners[i][1];
    frame.bgra[static_cast<size_t>(i) * 4 + 2] = corners[i][2];
    frame.bgra[static_cast<size_t>(i) * 4 + 3] = 0;
  }
}

bool containsNalType(const std::vector<uint8_t>& annexB, uint8_t targetType) {
  for (size_t i = 0; i + 3 < annexB.size(); ++i) {
    if (annexB[i] == 0 && annexB[i + 1] == 0) {
      size_t start = 0;
      if (annexB[i + 2] == 1) start = i + 3;
      else if (annexB[i + 2] == 0 && i + 4 < annexB.size() && annexB[i + 3] == 1) start = i + 4;
      if (start && start < annexB.size() && (annexB[start] & 0x1F) == targetType) return true;
    }
  }
  return false;
}

double percentile(std::vector<double> values, double p) {
  if (values.empty()) return 0.0;
  std::sort(values.begin(), values.end());
  const size_t idx = std::min(values.size() - 1, static_cast<size_t>(p * static_cast<double>(values.size() - 1)));
  return values[idx];
}

void verifyConversionExactness() {
  const int sizes[][2] = {
      {2, 2}, {4, 2}, {6, 4}, {14, 6}, {15, 7}, {1366, 768}, {1921, 1081}, {2560, 1440},
  };
  std::vector<uint8_t> actual, expected;
  for (const auto& sz : sizes) {
    Frame frame;
    frame.resize(sz[0], sz[1]);
    fillDeterministicDesktopPattern(frame, sz[0] + sz[1]);
    bgraToNv12(frame, actual);
    bgraToNv12Reference(frame, expected);
    assert(actual.size() == expected.size());
    assert(actual == expected);
  }
  std::printf("verify.bgraToNv12 ok (8 geometries bit-exact)\n");
}

void verifyCodecString() {
  const std::vector<uint8_t> main4 = {0, 0, 0, 1, 0x67, 0x4D, 0x00, 0x2A, 0x96};
  const std::vector<uint8_t> high3 = {0, 0, 1, 0x67, 0x64, 0x00, 0x33, 0xAC};
  const std::vector<uint8_t> noSps = {0, 0, 0, 1, 0x41, 0x9A, 0x01, 0x02};
  assert(avcCodecString(main4) == "avc1.4d002a");
  assert(avcCodecString(high3) == "avc1.640033");
  assert(avcCodecString(noSps).empty());
  std::printf("verify.avcCodecString ok\n");
}

void benchConversion(int width, int height, int iterations) {
  Frame frame;
  frame.resize(width, height);
  fillDeterministicDesktopPattern(frame, 3);
  std::vector<uint8_t> nv12;
  for (int i = 0; i < 10; ++i) bgraToNv12(frame, nv12);

  std::vector<double> samples;
  samples.reserve(static_cast<size_t>(iterations));
  double totalMs = 0.0;
  for (int i = 0; i < iterations; ++i) {
    const auto t0 = Clock::now();
    bgraToNv12(frame, nv12);
    const double ms = std::chrono::duration<double, std::milli>(Clock::now() - t0).count();
    samples.push_back(ms);
    totalMs += ms;
  }
  const double meanMs = totalMs / static_cast<double>(iterations);
  const double mpixPerSec =
      (static_cast<double>(evenDown(width)) * static_cast<double>(evenDown(height)) / 1'000'000.0) / (meanMs / 1000.0);
  std::printf("bench.bgraToNv12 size=%dx%d iters=%d meanMs=%.3f p50Ms=%.3f p95Ms=%.3f mpixPerSec=%.1f\n", width,
              height, iterations, meanMs, percentile(samples, 0.50), percentile(samples, 0.95), mpixPerSec);
}

void verifyAndBenchEncoder(const char* label, bool softwareOnly, int width, int height, int fps, int bitrateKbps,
                           int frames, int capKbps) {
  H264Encoder encoder;
  std::string err;
  const bool opened = softwareOnly ? encoder.openSoftware(width, height, fps, bitrateKbps, &err)
                                   : encoder.open(width, height, fps, bitrateKbps, &err);
  assert(opened);
  if (softwareOnly) assert(!encoder.isHardware());

  // Pre-generate 4 moving NV12 frames so conversion time is excluded from encode timings.
  std::vector<std::vector<uint8_t>> pool(4);
  for (int i = 0; i < 4; ++i) {
    Frame frame;
    frame.resize(width, height);
    fillDeterministicDesktopPattern(frame, i * 5);
    bgraToNv12(frame, pool[static_cast<size_t>(i)]);
  }

  const int64_t step100ns = 10'000'000LL / fps;
  int64_t ts = 0;
  std::string codec;
  int warmupEmitted = 0;
  bool sawInitialKey = false;
  for (int i = 0; i < 5; ++i, ts += step100ns) {
    const bool ok = encoder.encode(
        pool[static_cast<size_t>(i & 3)], ts,
        [&](const std::vector<uint8_t>& unit, bool key) {
          ++warmupEmitted;
          if (key) {
            sawInitialKey = true;
            assert(containsNalType(unit, 7));
            assert(containsNalType(unit, 8));
            const std::string c = avcCodecString(unit);
            assert(!c.empty());
            if (codec.empty()) codec = c;
          }
        },
        &err);
    assert(ok);
  }
  assert(warmupEmitted >= 3 && sawInitialKey && !codec.empty());

  if (capKbps > 0) {
    assert(encoder.setBitrateKbps(capKbps));
    assert(encoder.capBitrateKbps() == capKbps);
  }

  std::vector<double> samples;
  samples.reserve(static_cast<size_t>(frames));
  double totalMs = 0.0;
  size_t totalBytes = 0;
  int emitted = 0;
  int keyframes = 0;
  bool forcedKeySeen = false;
  const int forceAt = frames / 2;
  for (int i = 0; i < frames; ++i, ts += step100ns) {
    if (i == forceAt) encoder.forceKeyframe();
    const auto t0 = Clock::now();
    const bool ok = encoder.encode(
        pool[static_cast<size_t>(i & 3)], ts,
        [&](const std::vector<uint8_t>& unit, bool key) {
          ++emitted;
          totalBytes += unit.size();
          if (key) {
            ++keyframes;
            assert(containsNalType(unit, 7));
            if (i >= forceAt && i <= forceAt + 2) forcedKeySeen = true;
          }
        },
        &err);
    const double ms = std::chrono::duration<double, std::milli>(Clock::now() - t0).count();
    assert(ok);
    samples.push_back(ms);
    totalMs += ms;
  }
  assert(emitted >= frames - 2);
  assert(keyframes >= 1);
  if (capKbps == 0) assert(forcedKeySeen);

  if (capKbps > 0) {
    // Restore uncapped full resolution and verify one more clean keyframe.
    assert(encoder.setBitrateKbps(0));
    assert(encoder.capBitrateKbps() == 0);
    bool restoredKey = false;
    for (int i = 0; i < 3 && !restoredKey; ++i, ts += step100ns) {
      assert(encoder.encode(
          pool[static_cast<size_t>(i & 3)], ts,
          [&](const std::vector<uint8_t>& unit, bool key) {
            if (key) {
              assert(containsNalType(unit, 7));
              restoredKey = true;
            }
          },
          &err));
    }
    assert(restoredKey);
  }

  const double meanMs = totalMs / static_cast<double>(frames);
  const double avgBytes = emitted > 0 ? static_cast<double>(totalBytes) / static_cast<double>(emitted) : 0.0;
  std::printf(
      "bench.h264 label=%s backend=%s hw=%d codec=%s size=%dx%d fps=%d capKbps=%d frames=%d emitted=%d keys=%d "
      "meanMs=%.3f p50Ms=%.3f p95Ms=%.3f maxMs=%.3f fpsCap=%.1f avgBytes=%.0f\n",
      label, encoder.backendName().c_str(), encoder.isHardware() ? 1 : 0, codec.c_str(), width, height, fps, capKbps,
      frames, emitted, keyframes, meanMs, percentile(samples, 0.50), percentile(samples, 0.95),
      percentile(samples, 1.0), meanMs > 0.0 ? 1000.0 / meanMs : 0.0, avgBytes);
  encoder.close();
}

}  // namespace

int main() {
  const HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  assert(SUCCEEDED(hr));
  {
    verifyConversionExactness();
    verifyCodecString();

    benchConversion(1366, 768, 100);
    benchConversion(1920, 1080, 100);
    benchConversion(2560, 1440, 100);

    verifyAndBenchEncoder("auto_1080p60", false, 1920, 1080, 60, 12000, 60, 0);
    verifyAndBenchEncoder("sw_1080p60", true, 1920, 1080, 60, 12000, 60, 0);
    verifyAndBenchEncoder("auto_1440p30", false, 2560, 1440, 30, 12000, 60, 0);
    verifyAndBenchEncoder("sw_1440p30", true, 2560, 1440, 30, 12000, 60, 0);
    verifyAndBenchEncoder("auto_1080p30_halfcap", false, 1920, 1080, 30, 6000, 40, 800);
    verifyAndBenchEncoder("sw_1080p30_halfcap", true, 1920, 1080, 30, 6000, 40, 800);
  }
  CoUninitialize();
  return 0;
}
