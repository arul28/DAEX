#include "video.h"

#include <winsock2.h>
#include <ws2tcpip.h>

#include <codecapi.h>
#if defined(_M_X64) && !defined(_M_ARM64EC)
#include <immintrin.h>
#if defined(_MSC_VER)
#include <intrin.h>
#endif
#endif
#include <mferror.h>
#include <strmif.h>
#include <wmcodecdsp.h>

#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <deque>

using Microsoft::WRL::ComPtr;

namespace ade {

namespace {

constexpr uint32_t kRecordMagic = 0xade1f00d;  // VIDEO_RECORD_MAGIC in videoRecords.ts
constexpr size_t kHeaderBytes = 12;
constexpr int kMinBitrateKbps = 100;
constexpr int kMaxBitrateKbps = 24000;
// Pre-capture adaptive pacing bounds (active only while a bitrate cap is set):
// - Up to 250 ms of positive burst credit absorbs normal GOP keyframe/delta
//   jitter without skipping frames when actual output is at or below the cap.
// - Retain up to two seconds of debt. Pay back oversized keyframes over
//   subsequent intervals so small deltas can still show input feedback.
constexpr double kPacingMaxBurstSeconds = 0.25;
constexpr double kPacingMaxDebtSeconds = 2.0;

constexpr DWORD kMinOutputBufferBytes = 1024 * 1024;
constexpr int64_t kAsyncOpenTimeoutMs = 250;
constexpr int64_t kAsyncEventTimeoutMs = 500;
constexpr int64_t kAsyncFirstFrameWaitMs = 80;
constexpr int64_t kAsyncOutputWaitMs = 25;
constexpr int kMaxBufferedHwFramesWithoutOutput = 3;

std::string hrText(const char* what, HRESULT hr) {
  char buf[64];
  std::snprintf(buf, sizeof(buf), " (hr=0x%08lx)", static_cast<unsigned long>(hr));
  return std::string(what) + buf;
}

// Finds the next 3-byte start code `00 00 01` at or after `from`, skipping
// non-zero/non-one bytes in 3-byte steps. Sets `codeStart` (including an
// immediately preceding `00` for 4-byte start codes) and returns the first byte
// of the NAL payload (`pos + 3`), or `size` if none is found.
size_t findStartCode(const uint8_t* data, size_t size, size_t from, size_t& codeStart) {
  size_t i = from;
  while (i + 2 < size) {
    if (data[i + 2] > 1) {
      i += 3;
    } else if (data[i + 2] == 1 && data[i] == 0 && data[i + 1] == 0) {
      codeStart = (i > from && data[i - 1] == 0) ? (i - 1) : i;
      return i + 3;
    } else {
      ++i;
    }
  }
  codeStart = size;
  return size;
}

struct AnnexBInfo {
  bool hasIdr = false;
  bool hasSps = false;
  bool hasPps = false;
};

AnnexBInfo scanAnnexB(const uint8_t* data, size_t size, std::vector<uint8_t>* spsPpsOut) {
  AnnexBInfo info;
  if (spsPpsOut) spsPpsOut->clear();
  size_t codeStart = 0;
  size_t nalStart = findStartCode(data, size, 0, codeStart);
  while (nalStart < size) {
    size_t nextCodeStart = 0;
    const size_t nextNalStart = findStartCode(data, size, nalStart, nextCodeStart);
    const uint8_t type = data[nalStart] & 0x1F;
    if (type == 5) info.hasIdr = true;
    else if (type == 7) {
      info.hasSps = true;
      if (spsPpsOut) spsPpsOut->insert(spsPpsOut->end(), data + codeStart, data + nextCodeStart);
    } else if (type == 8) {
      info.hasPps = true;
      if (spsPpsOut) spsPpsOut->insert(spsPpsOut->end(), data + codeStart, data + nextCodeStart);
    }
    codeStart = nextCodeStart;
    nalStart = nextNalStart;
  }
  return info;
}

#if defined(_MSC_VER) && defined(_M_X64) && !defined(_M_ARM64EC)
bool cpuSupportsAvx2() {
  static const bool supported = [] {
    int info[4] = {};
    __cpuid(info, 0);
    if (info[0] < 7) return false;
    __cpuid(info, 1);
    const bool osxsave = (info[2] & (1 << 27)) != 0;
    const bool avx = (info[2] & (1 << 28)) != 0;
    if (!osxsave || !avx) return false;
    const unsigned long long xcr0 = _xgetbv(0);
    if ((xcr0 & 0x6ULL) != 0x6ULL) return false;
    __cpuidex(info, 7, 0);
    return (info[1] & (1 << 5)) != 0;
  }();
  return supported;
}
#endif

inline void bgraToNv12ScalarTail(const uint8_t* row0, const uint8_t* row1, uint8_t* luma0, uint8_t* luma1,
                                 uint8_t* chroma, int startX, int w) {
  for (int x = startX; x < w; x += 2) {
    const uint8_t* p0 = row0 + static_cast<size_t>(x) * 4;
    const uint8_t* p1 = row1 + static_cast<size_t>(x) * 4;
    const int b00 = p0[0], g00 = p0[1], r00 = p0[2];
    const int b01 = p0[4], g01 = p0[5], r01 = p0[6];
    const int b10 = p1[0], g10 = p1[1], r10 = p1[2];
    const int b11 = p1[4], g11 = p1[5], r11 = p1[6];
    luma0[x] = static_cast<uint8_t>(((66 * r00 + 129 * g00 + 25 * b00 + 128) >> 8) + 16);
    luma0[x + 1] = static_cast<uint8_t>(((66 * r01 + 129 * g01 + 25 * b01 + 128) >> 8) + 16);
    luma1[x] = static_cast<uint8_t>(((66 * r10 + 129 * g10 + 25 * b10 + 128) >> 8) + 16);
    luma1[x + 1] = static_cast<uint8_t>(((66 * r11 + 129 * g11 + 25 * b11 + 128) >> 8) + 16);
    const int b = (b00 + b01 + b10 + b11) >> 2;
    const int g = (g00 + g01 + g10 + g11) >> 2;
    const int r = (r00 + r01 + r10 + r11) >> 2;
    chroma[x] = static_cast<uint8_t>(((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128);
    chroma[x + 1] = static_cast<uint8_t>(((112 * r - 94 * g - 18 * b + 128) >> 8) + 128);
  }
}

#if defined(_MSC_VER) && defined(_M_X64) && !defined(_M_ARM64EC)
// Processes 8x2 BGRA blocks per iteration with AVX2, bit-exact with the scalar
// BT.601 limited-range path. Kept out-of-line so AVX2 instructions never hoist
// ahead of `cpuSupportsAvx2()`.
#if defined(__clang__)
__attribute__((target("avx2")))
#endif
__declspec(noinline) void bgraToNv12Avx2(const uint8_t* src, size_t stride, uint8_t* yPlane, uint8_t* uvPlane, int w,
                                         int h) {
  const __m256i zero = _mm256_setzero_si256();
  const __m128i zero128 = _mm_setzero_si128();
  const __m256i yWeights = _mm256_setr_epi16(25, 129, 66, 0, 25, 129, 66, 0, 25, 129, 66, 0, 25, 129, 66, 0);
  const __m256i uWeights = _mm256_setr_epi16(112, -74, -38, 0, 112, -74, -38, 0, 112, -74, -38, 0, 112, -74, -38, 0);
  const __m256i vWeights = _mm256_setr_epi16(-18, -94, 112, 0, -18, -94, 112, 0, -18, -94, 112, 0, -18, -94, 112, 0);
  const __m256i yBias = _mm256_set1_epi32(16 * 256 + 128);
  const __m256i uvBias = _mm256_set1_epi32(128 * 256 + 128);
  const __m256i yOrder = _mm256_setr_epi8(0, 1, 4, 5, 2, 3, 6, 7, -1, -1, -1, -1, -1, -1, -1, -1,
                                          0, 1, 4, 5, 2, 3, 6, 7, -1, -1, -1, -1, -1, -1, -1, -1);
  const __m128i uvOrder = _mm_setr_epi8(0, 2, 4, 6, 1, 3, 5, 7, -1, -1, -1, -1, -1, -1, -1, -1);

  for (int y = 0; y < h; y += 2) {
    const uint8_t* row0 = src + static_cast<size_t>(y) * stride;
    const uint8_t* row1 = row0 + stride;
    uint8_t* luma0 = yPlane + static_cast<size_t>(y) * w;
    uint8_t* luma1 = luma0 + w;
    uint8_t* chroma = uvPlane + static_cast<size_t>(y / 2) * w;
    int x = 0;
    for (; x + 8 <= w; x += 8) {
      const __m256i t0 = _mm256_cvtepu8_epi16(_mm_loadu_si128(reinterpret_cast<const __m128i*>(row0 + x * 4)));
      const __m256i t1 = _mm256_cvtepu8_epi16(_mm_loadu_si128(reinterpret_cast<const __m128i*>(row0 + x * 4 + 16)));
      const __m256i b0 = _mm256_cvtepu8_epi16(_mm_loadu_si128(reinterpret_cast<const __m128i*>(row1 + x * 4)));
      const __m256i b1 = _mm256_cvtepu8_epi16(_mm_loadu_si128(reinterpret_cast<const __m128i*>(row1 + x * 4 + 16)));

      const __m256i yt0 = _mm256_madd_epi16(t0, yWeights);
      const __m256i yt1 = _mm256_madd_epi16(t1, yWeights);
      const __m256i yb0 = _mm256_madd_epi16(b0, yWeights);
      const __m256i yb1 = _mm256_madd_epi16(b1, yWeights);
      const __m256i y0_32 = _mm256_srli_epi32(_mm256_add_epi32(_mm256_hadd_epi32(yt0, yt1), yBias), 8);
      const __m256i y1_32 = _mm256_srli_epi32(_mm256_add_epi32(_mm256_hadd_epi32(yb0, yb1), yBias), 8);
      const __m256i y16 = _mm256_permute4x64_epi64(_mm256_packus_epi32(y0_32, y1_32), _MM_SHUFFLE(3, 1, 2, 0));
      const __m256i y8 = _mm256_shuffle_epi8(_mm256_packus_epi16(y16, zero), yOrder);
      _mm_storel_epi64(reinterpret_cast<__m128i*>(luma0 + x), _mm256_castsi256_si128(y8));
      _mm_storel_epi64(reinterpret_cast<__m128i*>(luma1 + x), _mm256_extracti128_si256(y8, 1));

      const __m256i s0 = _mm256_add_epi16(t0, b0);
      const __m256i s1 = _mm256_add_epi16(t1, b1);
      const __m256i even = _mm256_unpacklo_epi64(s0, s1);
      const __m256i odd = _mm256_unpackhi_epi64(s0, s1);
      const __m256i avg = _mm256_srli_epi16(_mm256_add_epi16(even, odd), 2);
      const __m256i u = _mm256_madd_epi16(avg, uWeights);
      const __m256i v = _mm256_madd_epi16(avg, vWeights);
      const __m256i uv32 = _mm256_srli_epi32(_mm256_add_epi32(_mm256_hadd_epi32(u, v), uvBias), 8);
      const __m256i uv16 = _mm256_permute4x64_epi64(_mm256_packus_epi32(uv32, zero), _MM_SHUFFLE(3, 1, 2, 0));
      const __m128i uv8 = _mm_shuffle_epi8(_mm_packus_epi16(_mm256_castsi256_si128(uv16), zero128), uvOrder);
      _mm_storel_epi64(reinterpret_cast<__m128i*>(chroma + x), uv8);
    }
    if (x < w) bgraToNv12ScalarTail(row0, row1, luma0, luma1, chroma, x, w);
  }
}
#endif

#if defined(_M_X64) && !defined(_M_ARM64EC)
void bgraToNv12Sse2(const uint8_t* src, size_t stride, uint8_t* yPlane, uint8_t* uvPlane, int w, int h) {
  const auto zero = _mm_setzero_si128();
  const auto yWeights = _mm_setr_epi16(25, 129, 66, 0, 25, 129, 66, 0);
  const auto uWeights = _mm_setr_epi16(112, -74, -38, 0, 112, -74, -38, 0);
  const auto vWeights = _mm_setr_epi16(-18, -94, 112, 0, -18, -94, 112, 0);
  // Combine adjacent dot products (BG + RA) for four output bytes.
  auto pack = [zero](__m128i first, __m128i second, int bias) {
    first = _mm_shuffle_epi32(first, _MM_SHUFFLE(3, 1, 2, 0));
    second = _mm_shuffle_epi32(second, _MM_SHUFFLE(3, 1, 2, 0));
    const auto bg = _mm_unpacklo_epi64(first, second);
    const auto ra = _mm_unpackhi_epi64(first, second);
    const auto rounded = _mm_add_epi32(_mm_add_epi32(bg, ra), _mm_set1_epi32(bias * 256 + 128));
    const auto words = _mm_packs_epi32(_mm_srli_epi32(rounded, 8), zero);
    return _mm_cvtsi128_si32(_mm_packus_epi16(words, zero));
  };
  for (int y = 0; y < h; y += 2) {
    const auto* row = src + static_cast<size_t>(y) * stride;
    auto* luma = yPlane + static_cast<size_t>(y) * w;
    auto* chroma = uvPlane + static_cast<size_t>(y / 2) * w;
    int x = 0;
    for (; x + 4 <= w; x += 4) {
      const auto top = _mm_loadu_si128(reinterpret_cast<const __m128i*>(row + x * 4));
      const auto bottom = _mm_loadu_si128(reinterpret_cast<const __m128i*>(row + stride + x * 4));
      const auto a = _mm_unpacklo_epi8(top, zero), b = _mm_unpackhi_epi8(top, zero);
      const auto c = _mm_unpacklo_epi8(bottom, zero), d = _mm_unpackhi_epi8(bottom, zero);
      const auto y0 = pack(_mm_madd_epi16(a, yWeights), _mm_madd_epi16(b, yWeights), 16);
      const auto y1 = pack(_mm_madd_epi16(c, yWeights), _mm_madd_epi16(d, yWeights), 16);
      std::memcpy(luma + x, &y0, 4);
      std::memcpy(luma + w + x, &y1, 4);
      const auto left = _mm_add_epi16(a, c), right = _mm_add_epi16(b, d);
      const auto sum = _mm_add_epi16(_mm_unpacklo_epi64(left, right), _mm_unpackhi_epi64(left, right));
      const auto avg = _mm_srli_epi16(sum, 2);
      const auto u = _mm_madd_epi16(avg, uWeights), v = _mm_madd_epi16(avg, vWeights);
      const auto uv = pack(_mm_unpacklo_epi64(u, v), _mm_unpackhi_epi64(u, v), 128);
      std::memcpy(chroma + x, &uv, 4);
    }
    if (x < w) bgraToNv12ScalarTail(row, row + stride, luma, luma + w, chroma, x, w);
  }
}
#endif

#if defined(_MSC_VER) && defined(_M_X64) && !defined(_M_ARM64EC)
#if defined(__clang__)
__attribute__((target("avx2")))
#endif
__declspec(noinline) void halfNv12Avx2(const BYTE* src, BYTE* dst, int width, int height) {
  const int w = evenDown(width / 2);
  const int h = evenDown(height / 2);
  const __m256i mask = _mm256_set1_epi16(0x00FF);
  const __m256i two = _mm256_set1_epi16(2);
  const __m256i zero = _mm256_setzero_si256();
  for (int y = 0; y < h; ++y) {
    const BYTE* a = src + static_cast<size_t>(y) * 2 * width;
    const BYTE* b = a + width;
    BYTE* out = dst + static_cast<size_t>(y) * w;
    int x = 0;
    for (; x + 16 <= w; x += 16) {
      const __m256i va = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(a + x * 2));
      const __m256i vb = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(b + x * 2));
      const __m256i sumA = _mm256_add_epi16(_mm256_and_si256(va, mask), _mm256_srli_epi16(va, 8));
      const __m256i sumB = _mm256_add_epi16(_mm256_and_si256(vb, mask), _mm256_srli_epi16(vb, 8));
      const __m256i avg = _mm256_srli_epi16(_mm256_add_epi16(_mm256_add_epi16(sumA, sumB), two), 2);
      const __m256i packed = _mm256_permute4x64_epi64(_mm256_packus_epi16(avg, zero), _MM_SHUFFLE(3, 1, 2, 0));
      _mm_storeu_si128(reinterpret_cast<__m128i*>(out + x), _mm256_castsi256_si128(packed));
    }
    for (; x < w; ++x) {
      const int i = x * 2;
      out[x] = static_cast<BYTE>((a[i] + a[i + 1] + b[i] + b[i + 1] + 2) >> 2);
    }
  }
  const BYTE* srcUv = src + static_cast<size_t>(width) * height;
  BYTE* dstUv = dst + static_cast<size_t>(w) * h;
  for (int y = 0; y < h / 2; ++y) {
    const BYTE* a = srcUv + static_cast<size_t>(y) * 2 * width;
    const BYTE* b = a + width;
    BYTE* out = dstUv + static_cast<size_t>(y) * w;
    int x = 0;
    for (; x + 16 <= w; x += 16) {
      const __m256i a0 = _mm256_cvtepu8_epi16(_mm_loadu_si128(reinterpret_cast<const __m128i*>(a + x * 2)));
      const __m256i b0 = _mm256_cvtepu8_epi16(_mm_loadu_si128(reinterpret_cast<const __m128i*>(b + x * 2)));
      const __m256i a1 = _mm256_cvtepu8_epi16(_mm_loadu_si128(reinterpret_cast<const __m128i*>(a + x * 2 + 16)));
      const __m256i b1 = _mm256_cvtepu8_epi16(_mm_loadu_si128(reinterpret_cast<const __m128i*>(b + x * 2 + 16)));
      const __m256i s0 = _mm256_shuffle_epi32(_mm256_add_epi16(a0, b0), _MM_SHUFFLE(3, 1, 2, 0));
      const __m256i s1 = _mm256_shuffle_epi32(_mm256_add_epi16(a1, b1), _MM_SHUFFLE(3, 1, 2, 0));
      const __m256i evens = _mm256_unpacklo_epi64(s0, s1);
      const __m256i odds = _mm256_unpackhi_epi64(s0, s1);
      const __m256i avg = _mm256_srli_epi16(_mm256_add_epi16(_mm256_add_epi16(evens, odds), two), 2);
      const __m256i ordered = _mm256_permute4x64_epi64(avg, _MM_SHUFFLE(3, 1, 2, 0));
      const __m128i packed =
          _mm_packus_epi16(_mm256_castsi256_si128(ordered), _mm256_extracti128_si256(ordered, 1));
      _mm_storeu_si128(reinterpret_cast<__m128i*>(out + x), packed);
    }
    for (; x < w; x += 2) {
      const int i = x * 2;
      out[x] = static_cast<BYTE>((a[i] + a[i + 2] + b[i] + b[i + 2] + 2) >> 2);
      out[x + 1] = static_cast<BYTE>((a[i + 1] + a[i + 3] + b[i + 1] + b[i + 3] + 2) >> 2);
    }
  }
}
#endif

// Box filter each NV12 plane. UV pairs are one chroma sample. Round the
// output down to even dimensions, leaving at most two source pixels unused.
void halfNv12(const BYTE* src, BYTE* dst, int width, int height) {
#if defined(_MSC_VER) && defined(_M_X64) && !defined(_M_ARM64EC)
  if (cpuSupportsAvx2()) {
    halfNv12Avx2(src, dst, width, height);
    return;
  }
#endif
  const int w = evenDown(width / 2);
  const int h = evenDown(height / 2);
#if defined(_M_X64) && !defined(_M_ARM64EC)
  const __m128i mask = _mm_set1_epi16(0x00FF);
  const __m128i two = _mm_set1_epi16(2);
  const __m128i zero = _mm_setzero_si128();
  for (int y = 0; y < h; ++y) {
    const BYTE* a = src + static_cast<size_t>(y) * 2 * width;
    const BYTE* b = a + width;
    BYTE* out = dst + static_cast<size_t>(y) * w;
    int x = 0;
    for (; x + 8 <= w; x += 8) {
      const __m128i va = _mm_loadu_si128(reinterpret_cast<const __m128i*>(a + x * 2));
      const __m128i vb = _mm_loadu_si128(reinterpret_cast<const __m128i*>(b + x * 2));
      const __m128i sumA = _mm_add_epi16(_mm_and_si128(va, mask), _mm_srli_epi16(va, 8));
      const __m128i sumB = _mm_add_epi16(_mm_and_si128(vb, mask), _mm_srli_epi16(vb, 8));
      const __m128i avg = _mm_srli_epi16(_mm_add_epi16(_mm_add_epi16(sumA, sumB), two), 2);
      _mm_storel_epi64(reinterpret_cast<__m128i*>(out + x), _mm_packus_epi16(avg, zero));
    }
    for (; x < w; ++x) {
      const int i = x * 2;
      out[x] = static_cast<BYTE>((a[i] + a[i + 1] + b[i] + b[i + 1] + 2) >> 2);
    }
  }
  const BYTE* srcUv = src + static_cast<size_t>(width) * height;
  BYTE* dstUv = dst + static_cast<size_t>(w) * h;
  for (int y = 0; y < h / 2; ++y) {
    const BYTE* a = srcUv + static_cast<size_t>(y) * 2 * width;
    const BYTE* b = a + width;
    BYTE* out = dstUv + static_cast<size_t>(y) * w;
    int x = 0;
    for (; x + 8 <= w; x += 8) {
      const __m128i va = _mm_loadu_si128(reinterpret_cast<const __m128i*>(a + x * 2));
      const __m128i vb = _mm_loadu_si128(reinterpret_cast<const __m128i*>(b + x * 2));
      const __m128i s0 = _mm_shuffle_epi32(
          _mm_add_epi16(_mm_unpacklo_epi8(va, zero), _mm_unpacklo_epi8(vb, zero)), _MM_SHUFFLE(3, 1, 2, 0));
      const __m128i s1 = _mm_shuffle_epi32(
          _mm_add_epi16(_mm_unpackhi_epi8(va, zero), _mm_unpackhi_epi8(vb, zero)), _MM_SHUFFLE(3, 1, 2, 0));
      const __m128i evens = _mm_unpacklo_epi64(s0, s1);
      const __m128i odds = _mm_unpackhi_epi64(s0, s1);
      const __m128i avg = _mm_srli_epi16(_mm_add_epi16(_mm_add_epi16(evens, odds), two), 2);
      _mm_storel_epi64(reinterpret_cast<__m128i*>(out + x), _mm_packus_epi16(avg, zero));
    }
    for (; x < w; x += 2) {
      const int i = x * 2;
      out[x] = static_cast<BYTE>((a[i] + a[i + 2] + b[i] + b[i + 2] + 2) >> 2);
      out[x + 1] = static_cast<BYTE>((a[i + 1] + a[i + 3] + b[i + 1] + b[i + 3] + 2) >> 2);
    }
  }
#else
  for (int step : {1, 2}) {
    for (int y = 0; y < h / step; ++y) {
      const BYTE* a = src + static_cast<size_t>(y) * 2 * width;
      const BYTE* b = a + width;
      for (int x = 0; x < w; x += step) {
        for (int c = 0; c < step; ++c) {
          const int i = x * 2 + c;
          *dst++ = static_cast<BYTE>((a[i] + a[i + step] + b[i] + b[i + step] + 2) / 4);
        }
      }
    }
    if (step == 1) src += static_cast<size_t>(width) * height;
  }
#endif
}

struct SampleSlot {
  ComPtr<IMFSample> sample;
  ComPtr<IMFMediaBuffer> buffer;
  DWORD capacity = 0;
};

DWORD mfAlignmentMask(DWORD alignment) {
  if (alignment <= 1) return MF_16_BYTE_ALIGNMENT;
  DWORD power = 16;
  while (power < alignment && power < 4096) power <<= 1;
  return power - 1;
}

bool createSampleSlot(DWORD length, DWORD alignmentMask, SampleSlot& out, std::string* error) {
  out = {};
  ComPtr<IMFMediaBuffer> buffer;
  HRESULT hr = MFCreateAlignedMemoryBuffer(length, alignmentMask, &buffer);
  if (FAILED(hr)) hr = MFCreateMemoryBuffer(length, &buffer);
  if (FAILED(hr) || !buffer) {
    if (error) *error = hrText("MFCreateMemoryBuffer", hr);
    return false;
  }
  ComPtr<IMFSample> sample;
  hr = MFCreateSample(&sample);
  if (FAILED(hr) || !sample) {
    if (error) *error = hrText("MFCreateSample", hr);
    return false;
  }
  hr = sample->AddBuffer(buffer.Get());
  if (FAILED(hr)) {
    if (error) *error = hrText("AddBuffer", hr);
    return false;
  }
  out.sample = std::move(sample);
  out.buffer = std::move(buffer);
  out.capacity = length;
  return true;
}

struct AsyncEventQueue {
  std::mutex mutex;
  std::condition_variable cv;
  std::deque<MediaEventType> events;
  HRESULT error = S_OK;
  bool closed = false;
};

class AsyncEventCallback final : public IMFAsyncCallback {
 public:
  AsyncEventCallback(ComPtr<IMFMediaEventGenerator> gen, std::shared_ptr<AsyncEventQueue> queue)
      : gen_(std::move(gen)), queue_(std::move(queue)) {}

  STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == __uuidof(IUnknown) || riid == __uuidof(IMFAsyncCallback)) {
      *ppv = static_cast<IMFAsyncCallback*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }

  STDMETHODIMP_(ULONG) AddRef() override { return ++refs_; }

  STDMETHODIMP_(ULONG) Release() override {
    const ULONG count = --refs_;
    if (count == 0) delete this;
    return count;
  }

  STDMETHODIMP GetParameters(DWORD* flags, DWORD* queue) override {
    if (flags) *flags = 0;
    if (queue) *queue = 0;
    return E_NOTIMPL;
  }

  STDMETHODIMP Invoke(IMFAsyncResult* result) override {
    ComPtr<IMFMediaEvent> event;
    const HRESULT endHr = gen_->EndGetEvent(result, &event);
    bool rearm = false;
    {
      std::lock_guard<std::mutex> lock(queue_->mutex);
      if (queue_->closed) return S_OK;
      if (FAILED(endHr) || !event) {
        if (SUCCEEDED(queue_->error)) queue_->error = FAILED(endHr) ? endHr : E_FAIL;
      } else {
        MediaEventType type = MEUnknown;
        HRESULT status = S_OK;
        const HRESULT typeHr = event->GetType(&type);
        (void)event->GetStatus(&status);
        if (FAILED(typeHr)) {
          if (SUCCEEDED(queue_->error)) queue_->error = typeHr;
        } else if (type == MEError || FAILED(status)) {
          if (SUCCEEDED(queue_->error)) queue_->error = FAILED(status) ? status : E_FAIL;
        } else {
          queue_->events.push_back(type);
          rearm = true;
        }
      }
    }
    queue_->cv.notify_all();
    if (rearm) {
      const HRESULT nextHr = gen_->BeginGetEvent(this, nullptr);
      if (FAILED(nextHr)) {
        std::lock_guard<std::mutex> lock(queue_->mutex);
        if (!queue_->closed && SUCCEEDED(queue_->error)) queue_->error = nextHr;
        queue_->cv.notify_all();
      }
    }
    return S_OK;
  }

 private:
  std::atomic<ULONG> refs_{1};
  ComPtr<IMFMediaEventGenerator> gen_;
  std::shared_ptr<AsyncEventQueue> queue_;
};

struct CodecPropState {
  bool lowLatency = false;
  bool rateControl = false;
  bool gopSize = false;
  bool meanBitrate = false;
  bool bPictures = false;
  bool qualityVsSpeed = false;
  bool maxNumRef = false;
  bool cabac = false;
};

void applyCodecProperties(IMFTransform* mft, int fps, int bitrateKbps, bool isSoftware, CodecPropState& applied) {
  ComPtr<ICodecAPI> codec;
  if (FAILED(mft->QueryInterface(IID_PPV_ARGS(&codec))) || !codec) return;
  auto setBool = [&](const GUID& guid, VARIANT_BOOL value, bool& done) {
    if (done) return;
    VARIANT v;
    VariantInit(&v);
    v.vt = VT_BOOL;
    v.boolVal = value;
    if (SUCCEEDED(codec->SetValue(&guid, &v))) done = true;
  };
  auto setUi4 = [&](const GUID& guid, ULONG value, bool& done) {
    if (done) return;
    VARIANT v;
    VariantInit(&v);
    v.vt = VT_UI4;
    v.ulVal = value;
    if (SUCCEEDED(codec->SetValue(&guid, &v))) done = true;
  };
  setBool(CODECAPI_AVLowLatencyMode, VARIANT_TRUE, applied.lowLatency);
  setUi4(CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_CBR, applied.rateControl);
  setUi4(CODECAPI_AVEncMPVGOPSize, static_cast<ULONG>(fps), applied.gopSize);
  setUi4(CODECAPI_AVEncCommonMeanBitRate, static_cast<ULONG>(bitrateKbps) * 1000, applied.meanBitrate);
  setUi4(CODECAPI_AVEncMPVDefaultBPictureCount, 0, applied.bPictures);
  // 0 selects the lowest-complexity / fastest encoding tier.
  setUi4(CODECAPI_AVEncCommonQualityVsSpeed, 0, applied.qualityVsSpeed);
  // Keep DPB and motion-search reference count at 1 (matches macOS low-latency).
  setUi4(CODECAPI_AVEncVideoMaxNumRefFrame, 1, applied.maxNumRef);
  if (isSoftware) {
    // CAVLC trims software CPU entropy-coding work while staying Main profile.
    setBool(CODECAPI_AVEncH264CABACEnable, VARIANT_FALSE, applied.cabac);
  }
}

void refreshSequenceHeader(IMFTransform* mft, DWORD outputStreamId, std::vector<uint8_t>& sequenceHeader) {
  ComPtr<IMFMediaType> current;
  if (SUCCEEDED(mft->GetOutputCurrentType(outputStreamId, &current)) && current) {
    UINT32 size = 0;
    if (SUCCEEDED(current->GetBlobSize(MF_MT_MPEG_SEQUENCE_HEADER, &size)) && size > 0) {
      sequenceHeader.resize(size);
      current->GetBlob(MF_MT_MPEG_SEQUENCE_HEADER, sequenceHeader.data(), size, nullptr);
    }
  }
}

void refreshOutputStreamInfo(IMFTransform* mft, DWORD outputStreamId, bool& providesSamples, DWORD& minSize) {
  MFT_OUTPUT_STREAM_INFO info = {};
  if (SUCCEEDED(mft->GetOutputStreamInfo(outputStreamId, &info))) {
    providesSamples =
        (info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
    minSize = std::max<DWORD>(info.cbSize, kMinOutputBufferBytes);
  } else {
    providesSamples = false;
    minSize = kMinOutputBufferBytes;
  }
}

}  // namespace

bool ensureMediaFoundation() {
  static std::once_flag once;
  static bool ok = false;
  std::call_once(once, [] { ok = SUCCEEDED(MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET)); });
  return ok;
}

void bgraToNv12(const Frame& frame, std::vector<uint8_t>& nv12) {
  const int w = evenDown(frame.width);
  const int h = evenDown(frame.height);
  const size_t nv12Bytes = static_cast<size_t>(w) * static_cast<size_t>(h) * 3 / 2;
  nv12.resize(nv12Bytes);
  if (w <= 0 || h <= 0) return;
  uint8_t* yPlane = nv12.data();
  uint8_t* uvPlane = nv12.data() + static_cast<size_t>(w) * h;
  const uint8_t* src = frame.bgra.data();
  const size_t stride = static_cast<size_t>(frame.width) * 4;
#if defined(_MSC_VER) && defined(_M_X64) && !defined(_M_ARM64EC)
  if (w >= 8 && cpuSupportsAvx2()) {
    bgraToNv12Avx2(src, stride, yPlane, uvPlane, w, h);
    return;
  }
#endif
#if defined(_M_X64) && !defined(_M_ARM64EC)
  if (w >= 4) {
    bgraToNv12Sse2(src, stride, yPlane, uvPlane, w, h);
    return;
  }
#endif
  for (int y = 0; y < h; y += 2) {
    const uint8_t* row0 = src + static_cast<size_t>(y) * stride;
    bgraToNv12ScalarTail(row0, row0 + stride, yPlane + static_cast<size_t>(y) * w,
                         yPlane + static_cast<size_t>(y + 1) * w, uvPlane + static_cast<size_t>(y / 2) * w, 0, w);
  }
}

std::string avcCodecString(const std::vector<uint8_t>& data) {
  size_t codeStart = 0;
  size_t nalStart = findStartCode(data.data(), data.size(), 0, codeStart);
  while (nalStart + 3 < data.size()) {
    if ((data[nalStart] & 0x1F) == 7) {
      char buf[32];
      std::snprintf(buf, sizeof(buf), "avc1.%02x%02x%02x", data[nalStart + 1], data[nalStart + 2], data[nalStart + 3]);
      return buf;
    }
    nalStart = findStartCode(data.data(), data.size(), nalStart, codeStart);
  }
  return "";
}

// ---------------------------------------------------------------------------
// H264Encoder
// ---------------------------------------------------------------------------

struct H264Encoder::Session {
  ComPtr<IMFTransform> mft;
  ComPtr<IMFActivate> activate;
  ComPtr<IMFMediaEventGenerator> eventGen;
  std::shared_ptr<AsyncEventQueue> asyncQueue;
  std::vector<uint8_t> sequenceHeader;
  SampleSlot inputSlot;
  bool canReuseInput = false;
  SampleSlot outputSlot;
  std::string backendName;
  DWORD inputStreamId = 0;
  DWORD outputStreamId = 0;
  DWORD inputAlignmentMask = MF_16_BYTE_ALIGNMENT;
  DWORD outputMinSize = kMinOutputBufferBytes;
  bool outputProvidesSamples = false;
  bool isHardware = false;
  bool isAsync = false;
  int pendingNeedInput = 0;
  int pendingHaveOutput = 0;
  int inFlightFrames = 0;
  int64_t emittedFrames = 0;

  ~Session() { shutdown(); }

  void shutdown() {
    if (asyncQueue) {
      {
        std::lock_guard<std::mutex> lock(asyncQueue->mutex);
        asyncQueue->closed = true;
      }
      asyncQueue->cv.notify_all();
    }
    if (mft) {
      mft->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
      mft->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
      ComPtr<IMFShutdown> sd;
      if (SUCCEEDED(mft.As(&sd)) && sd) sd->Shutdown();
    }
    eventGen.Reset();
    mft.Reset();
    if (activate) {
      activate->ShutdownObject();
      activate.Reset();
    }
    asyncQueue.reset();
    inputSlot = {};
    outputSlot = {};
  }

  bool pumpEvents(int64_t waitMs, HRESULT& outError) {
    outError = S_OK;
    if (!asyncQueue) return false;
    std::unique_lock<std::mutex> lock(asyncQueue->mutex);
    if (waitMs > 0 && asyncQueue->events.empty() && SUCCEEDED(asyncQueue->error) && !asyncQueue->closed) {
      asyncQueue->cv.wait_for(lock, std::chrono::milliseconds(waitMs), [this] {
        return !asyncQueue->events.empty() || FAILED(asyncQueue->error) || asyncQueue->closed;
      });
    }
    if (FAILED(asyncQueue->error)) {
      outError = asyncQueue->error;
      return false;
    }
    if (asyncQueue->closed) {
      outError = MF_E_SHUTDOWN;
      return false;
    }
    const bool gotAny = !asyncQueue->events.empty();
    while (!asyncQueue->events.empty()) {
      const MediaEventType type = asyncQueue->events.front();
      asyncQueue->events.pop_front();
      if (type == METransformNeedInput) ++pendingNeedInput;
      else if (type == METransformHaveOutput) ++pendingHaveOutput;
    }
    return gotAny;
  }

  SampleSlot* acquireInputSlot(DWORD length, std::string* error) {
    // Only reuse memory when the transform promises to release the
    // sample before ProcessInput returns. Async transforms may still be
    // reading it. COM reference counts cannot establish ownership here.
    if (canReuseInput && inputSlot.capacity >= length) return &inputSlot;
    return createSampleSlot(length, inputAlignmentMask, inputSlot, error) ? &inputSlot : nullptr;
  }

  bool ensureOutputSlot(std::string* error) {
    const DWORD needed = std::max<DWORD>(outputMinSize, kMinOutputBufferBytes);
    if (outputSlot.capacity >= needed) return true;
    return createSampleSlot(needed, MF_16_BYTE_ALIGNMENT, outputSlot, error);
  }
};

std::unique_ptr<H264Encoder::Session> H264Encoder::configureMftSession(ComPtr<IMFTransform> mft,
                                                                       ComPtr<IMFActivate> activate,
                                                                       std::string backendName, bool isHardware,
                                                                       int encW, int encH, int fps, int bitrateKbps,
                                                                       std::string* error) {
  auto session = std::make_unique<H264Encoder::Session>();
  session->mft = std::move(mft);
  session->activate = std::move(activate);
  session->backendName = std::move(backendName);
  session->isHardware = isHardware;

  ComPtr<IMFAttributes> attrs;
  if (SUCCEEDED(session->mft->GetAttributes(&attrs)) && attrs) {
    session->isAsync = MFGetAttributeUINT32(attrs.Get(), MF_TRANSFORM_ASYNC, FALSE) != FALSE;
    if (session->isAsync) {
      const HRESULT unlockHr = attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE);
      if (FAILED(unlockHr)) {
        if (error) *error = hrText("failed to unlock async H.264 encoder", unlockHr);
        return nullptr;
      }
      const HRESULT genHr = session->mft.As(&session->eventGen);
      if (FAILED(genHr) || !session->eventGen) {
        if (error) *error = hrText("async H.264 encoder missing event generator", genHr);
        return nullptr;
      }
    }
  }

  DWORD inId = 0, outId = 0;
  if (SUCCEEDED(session->mft->GetStreamIDs(1, &inId, 1, &outId))) {
    session->inputStreamId = inId;
    session->outputStreamId = outId;
  }

  CodecPropState propState;
  applyCodecProperties(session->mft.Get(), fps, bitrateKbps, !isHardware, propState);

  // Main profile matches the macOS encoder and avoids Chromium WebCodecs's
  // 4-frame High-profile reorder buffer (w3c/webcodecs#732); fall back to
  // High/Base only if an encoder MFT refuses Main.
  const UINT32 profiles[] = {eAVEncH264VProfile_Main, eAVEncH264VProfile_High, eAVEncH264VProfile_Base};
  HRESULT outHr = E_FAIL;
  for (UINT32 profile : profiles) {
    ComPtr<IMFMediaType> out;
    MFCreateMediaType(&out);
    out->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    out->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
    out->SetUINT32(MF_MT_AVG_BITRATE, static_cast<UINT32>(bitrateKbps) * 1000);
    MFSetAttributeSize(out.Get(), MF_MT_FRAME_SIZE, encW, encH);
    MFSetAttributeRatio(out.Get(), MF_MT_FRAME_RATE, fps, 1);
    MFSetAttributeRatio(out.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
    out->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    out->SetUINT32(MF_MT_MPEG2_PROFILE, profile);
    outHr = session->mft->SetOutputType(session->outputStreamId, out.Get(), 0);
    if (SUCCEEDED(outHr)) break;
  }
  if (FAILED(outHr)) {
    if (error) *error = hrText("the encoder refused the output type", outHr);
    return nullptr;
  }

  auto buildInputType = [&](bool withStride) {
    ComPtr<IMFMediaType> in;
    MFCreateMediaType(&in);
    in->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    in->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
    MFSetAttributeSize(in.Get(), MF_MT_FRAME_SIZE, encW, encH);
    MFSetAttributeRatio(in.Get(), MF_MT_FRAME_RATE, fps, 1);
    MFSetAttributeRatio(in.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
    in->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    if (withStride) in->SetUINT32(MF_MT_DEFAULT_STRIDE, static_cast<UINT32>(encW));
    return in;
  };
  ComPtr<IMFMediaType> inWithStride = buildInputType(true);
  HRESULT inHr = session->mft->SetInputType(session->inputStreamId, inWithStride.Get(), 0);
  if (FAILED(inHr)) {
    ComPtr<IMFMediaType> inPlain = buildInputType(false);
    inHr = session->mft->SetInputType(session->inputStreamId, inPlain.Get(), 0);
  }
  if (FAILED(inHr)) {
    if (error) *error = hrText("the encoder refused the input type", inHr);
    return nullptr;
  }

  // Some hardware MFTs only accept ICodecAPI properties after media types are set.
  applyCodecProperties(session->mft.Get(), fps, bitrateKbps, !isHardware, propState);

  refreshSequenceHeader(session->mft.Get(), session->outputStreamId, session->sequenceHeader);
  MFT_INPUT_STREAM_INFO inInfo = {};
  if (SUCCEEDED(session->mft->GetInputStreamInfo(session->inputStreamId, &inInfo))) {
    session->inputAlignmentMask = mfAlignmentMask(inInfo.cbAlignment);
    session->canReuseInput = (inInfo.dwFlags & MFT_INPUT_STREAM_DOES_NOT_ADDREF) != 0;
  }
  refreshOutputStreamInfo(session->mft.Get(), session->outputStreamId, session->outputProvidesSamples,
                          session->outputMinSize);

  HRESULT streamHr = session->mft->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
  if (FAILED(streamHr) && streamHr != E_NOTIMPL) {
    if (error) *error = hrText("BEGIN_STREAMING", streamHr);
    return nullptr;
  }
  streamHr = session->mft->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
  if (FAILED(streamHr) && streamHr != E_NOTIMPL) {
    if (error) *error = hrText("START_OF_STREAM", streamHr);
    return nullptr;
  }

  if (session->isAsync) {
    session->asyncQueue = std::make_shared<AsyncEventQueue>();
    ComPtr<IMFAsyncCallback> callback;
    callback.Attach(new AsyncEventCallback(session->eventGen, session->asyncQueue));
    const HRESULT beginHr = session->eventGen->BeginGetEvent(callback.Get(), nullptr);
    if (FAILED(beginHr)) {
      if (error) *error = hrText("BeginGetEvent", beginHr);
      return nullptr;
    }
    const int64_t deadline = nowMs() + kAsyncOpenTimeoutMs;
    while (session->pendingNeedInput == 0) {
      const int64_t remaining = deadline - nowMs();
      if (remaining <= 0) {
        if (error) *error = "async H.264 encoder timed out before requesting input";
        return nullptr;
      }
      HRESULT evHr = S_OK;
      (void)session->pumpEvents(remaining, evHr);
      if (FAILED(evHr)) {
        if (error) *error = hrText("async H.264 encoder startup error", evHr);
        return nullptr;
      }
    }
  }
  return session;
}

H264Encoder::H264Encoder() = default;
H264Encoder::~H264Encoder() { close(); }

void H264Encoder::close() {
  std::lock_guard<std::mutex> lock(mutex_);
  session_.reset();
  encodedFrames_ = 0;
  halfSize_ = false;
  hardwareDisabled_ = false;
  defaultBitrateKbps_ = 0;
  capBitrateKbps_ = 0;
  pacingTokensBits_ = 0.0;
  keyframeDebtBits_ = 0.0;
  pacingLastTs100ns_ = -1;
  keyframeRequested_ = false;
}

std::unique_ptr<H264Encoder::Session> H264Encoder::openSessionLocked(int encW, int encH, int fps, int bitrateKbps,
                                                                     bool allowHardware, std::string* error) {
  if (allowHardware) {
    MFT_REGISTER_TYPE_INFO outInfo = {MFMediaType_Video, MFVideoFormat_H264};
    IMFActivate** activates = nullptr;
    UINT32 count = 0;
    const HRESULT enumHr = MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER,
                                     MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
                                     nullptr, &outInfo, &activates, &count);
    if (SUCCEEDED(enumHr) && activates) {
      std::unique_ptr<Session> chosen;
      for (UINT32 i = 0; i < count; ++i) {
        ComPtr<IMFActivate> act;
        act.Attach(activates[i]);
        activates[i] = nullptr;
        if (chosen || !act) continue;
        ComPtr<IMFTransform> mft;
        if (FAILED(act->ActivateObject(IID_PPV_ARGS(&mft))) || !mft) {
          act->ShutdownObject();
          continue;
        }
        std::string name = "hardware";
        LPWSTR friendly = nullptr;
        UINT32 friendlyLen = 0;
        if (SUCCEEDED(act->GetAllocatedString(MFT_FRIENDLY_NAME_Attribute, &friendly, &friendlyLen)) && friendly) {
          name = "hardware:" + narrow(friendly);
          CoTaskMemFree(friendly);
        }
        std::string ignoredErr;
        chosen = configureMftSession(std::move(mft), std::move(act), std::move(name), true, encW, encH, fps,
                                     bitrateKbps, &ignoredErr);
      }
      CoTaskMemFree(activates);
      if (chosen) return chosen;
    }
  }

  ComPtr<IMFTransform> mft;
  const HRESULT hr = CoCreateInstance(CLSID_CMSH264EncoderMFT, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&mft));
  if (FAILED(hr) || !mft) {
    if (error) *error = hrText("the H.264 encoder is not available", hr);
    return nullptr;
  }
  return configureMftSession(std::move(mft), nullptr, "software:CMSH264EncoderMFT", false, encW, encH, fps,
                             bitrateKbps, error);
}

bool H264Encoder::openInternal(int width, int height, int fps, int bitrateKbps, bool allowHardware,
                               std::string* error) {
  close();
  std::lock_guard<std::mutex> lock(mutex_);
  if (!ensureMediaFoundation()) {
    if (error) *error = "Media Foundation did not start";
    return false;
  }
  width_ = evenDown(width);
  height_ = evenDown(height);
  fps_ = std::max(1, fps);
  defaultBitrateKbps_ = std::max(kMinBitrateKbps, std::min(kMaxBitrateKbps, bitrateKbps));
  capBitrateKbps_ = 0;
  hardwareDisabled_ = !allowHardware;
  pacingTokensBits_ = 0.0;
  keyframeDebtBits_ = 0.0;
  pacingLastTs100ns_ = -1;
  session_ = openSessionLocked(width_, height_, fps_, defaultBitrateKbps_, allowHardware, error);
  if (!session_) return false;
  keyframeRequested_ = true;
  return true;
}

bool H264Encoder::open(int width, int height, int fps, int bitrateKbps, std::string* error) {
  return openInternal(width, height, fps, bitrateKbps, true, error);
}

bool H264Encoder::openSoftware(int width, int height, int fps, int bitrateKbps, std::string* error) {
  return openInternal(width, height, fps, bitrateKbps, false, error);
}

void H264Encoder::advancePacingLocked(int64_t timestamp100ns) {
  if (capBitrateKbps_ <= 0) return;
  if (pacingLastTs100ns_ < 0) {
    pacingLastTs100ns_ = timestamp100ns;
    return;
  }
  if (timestamp100ns <= pacingLastTs100ns_) return;
  const double rateBps = static_cast<double>(capBitrateKbps_) * 1000.0;
  const double dtSec = static_cast<double>(timestamp100ns - pacingLastTs100ns_) / 10'000'000.0;
  const double maxBurstBits = rateBps * kPacingMaxBurstSeconds;
  const double credit = rateBps * dtSec;
  // Apply spare bandwidth to the debt before discarding burst overflow.
  // After a quiet period the next interaction gets the entire budget back.
  const double overflow = pacingTokensBits_ + credit - maxBurstBits;
  const double repayment = std::min(keyframeDebtBits_, std::max(credit * 0.5, overflow));
  keyframeDebtBits_ -= repayment;
  pacingTokensBits_ = std::min(maxBurstBits, pacingTokensBits_ + credit - repayment);
  pacingLastTs100ns_ = timestamp100ns;
}

void H264Encoder::accountEmittedBytesLocked(int64_t timestamp100ns, size_t bytes, bool keyframe) {
  if (capBitrateKbps_ <= 0 || bytes == 0) return;
  advancePacingLocked(timestamp100ns);
  const double rateBps = static_cast<double>(capBitrateKbps_) * 1000.0;
  const double maxDebtBits = rateBps * kPacingMaxDebtSeconds;
  const double cost = static_cast<double>(bytes) * 8.0;
  // Only defer the keyframe's own excess. Existing delta debt stays due,
  // and repeated forced refreshes cannot accumulate unlimited credit.
  const double deferred = keyframe ? std::max(0.0, cost - std::max(0.0, pacingTokensBits_) - rateBps / fps_) : 0.0;
  pacingTokensBits_ = std::max(-maxDebtBits, pacingTokensBits_ - cost + deferred);
  keyframeDebtBits_ = std::min(maxDebtBits + std::min(0.0, pacingTokensBits_), keyframeDebtBits_ + deferred);
}

bool H264Encoder::shouldEncodeFrame(int64_t timestamp100ns, bool forceKeyframe) {
  std::lock_guard<std::mutex> lock(mutex_);
  if (!session_ || capBitrateKbps_ <= 0) return true;
  advancePacingLocked(timestamp100ns);
  if (forceKeyframe || keyframeRequested_) return true;
  return pacingTokensBits_ >= 0.0;
}

bool H264Encoder::canSkipUnchangedFrame() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return session_ && session_->emittedFrames > 0 && !keyframeRequested_ && session_->inFlightFrames == 0;
}

void H264Encoder::forceKeyframe() {
  std::lock_guard<std::mutex> lock(mutex_);
  keyframeRequested_ = true;
}

bool H264Encoder::setBitrateKbps(int bitrateKbps) {
  std::lock_guard<std::mutex> lock(mutex_);
  if (!session_ || !session_->mft) return false;
  const int newCap = bitrateKbps <= 0 ? 0 : std::max(kMinBitrateKbps, std::min(kMaxBitrateKbps, bitrateKbps));
  if (newCap == capBitrateKbps_) return true;
  const int target = newCap > 0 ? newCap : defaultBitrateKbps_;
  // A full resolution encoder can substantially overshoot on weak links.
  // Use hysteresis to avoid switching repeatedly near the size boundary.
  const bool half = newCap > 0 && width_ >= 960 && height_ >= 600 &&
      newCap < (halfSize_ ? defaultBitrateKbps_ * 2 / 3 : defaultBitrateKbps_ / 2);
  if (half != halfSize_) {
    // Prepare the replacement before retiring the current transform. Screen
    // geometry and pointer coordinates stay in full-size desktop pixels.
    const int nextW = half ? evenDown(width_ / 2) : width_;
    const int nextH = half ? evenDown(height_ / 2) : height_;
    auto next = openSessionLocked(nextW, nextH, fps_, target, !hardwareDisabled_, nullptr);
    if (!next) return false;
    session_ = std::move(next);
    halfSize_ = half;
    encodedFrames_ = 0;
    keyframeRequested_ = true;
  } else {
    ComPtr<ICodecAPI> codec;
    bool updated = false;
    if (SUCCEEDED(session_->mft.As(&codec)) && codec) {
      VARIANT v;
      VariantInit(&v);
      v.vt = VT_UI4;
      v.ulVal = static_cast<ULONG>(target) * 1000;
      updated = SUCCEEDED(codec->SetValue(&CODECAPI_AVEncCommonMeanBitRate, &v));
    }
    if (!updated) {
      if (!session_->isHardware) return false;
      const int activeW = halfSize_ ? evenDown(width_ / 2) : width_;
      const int activeH = halfSize_ ? evenDown(height_ / 2) : height_;
      auto next = openSessionLocked(activeW, activeH, fps_, target, !hardwareDisabled_, nullptr);
      if (!next) return false;
      session_ = std::move(next);
      encodedFrames_ = 0;
      keyframeRequested_ = true;
    }
  }
  capBitrateKbps_ = newCap;
  pacingTokensBits_ = 0.0;
  keyframeDebtBits_ = 0.0;
  pacingLastTs100ns_ = -1;
  return true;
}

int H264Encoder::capBitrateKbps() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return capBitrateKbps_;
}

bool H264Encoder::isHardware() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return session_ && session_->isHardware;
}

std::string H264Encoder::backendName() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return session_ ? session_->backendName : "";
}

bool H264Encoder::emitOutputSampleLocked(Session& session, IMFSample* sample, int64_t ts,
                                         const std::function<void(const std::vector<uint8_t>&, bool)>& onUnit) {
  ComPtr<IMFMediaBuffer> contiguous;
  if (FAILED(sample->ConvertToContiguousBuffer(&contiguous)) || !contiguous) return false;
  BYTE* data = nullptr;
  DWORD length = 0;
  if (FAILED(contiguous->Lock(&data, nullptr, &length))) return false;
  if (!data || length == 0) {
    contiguous->Unlock();
    return false;
  }
  UINT32 clean = 0;
  sample->GetUINT32(MFSampleExtension_CleanPoint, &clean);
  std::vector<uint8_t> extractedSpsPps;
  const AnnexBInfo info = scanAnnexB(data, length, clean != 0 ? &extractedSpsPps : nullptr);
  const bool keyframe = clean != 0 || info.hasIdr;
  if (keyframe && info.hasSps && info.hasPps) {
    if (extractedSpsPps.empty()) (void)scanAnnexB(data, length, &extractedSpsPps);
    if (!extractedSpsPps.empty() && extractedSpsPps != session.sequenceHeader) {
      session.sequenceHeader.swap(extractedSpsPps);
    }
  }
  const bool prependSeq = keyframe && !info.hasSps && !session.sequenceHeader.empty();
  const size_t prefix = prependSeq ? session.sequenceHeader.size() : 0;
  outputUnit_.resize(prefix + length);
  if (prefix > 0) std::memcpy(outputUnit_.data(), session.sequenceHeader.data(), prefix);
  std::memcpy(outputUnit_.data() + prefix, data, length);
  contiguous->Unlock();

  if (session.inFlightFrames > 0) --session.inFlightFrames;
  ++session.emittedFrames;
  accountEmittedBytesLocked(ts, outputUnit_.size(), keyframe);
  onUnit(outputUnit_, keyframe);
  return true;
}

bool H264Encoder::drainSyncLocked(Session& session, int64_t ts,
                                  const std::function<void(const std::vector<uint8_t>&, bool)>& onUnit,
                                  std::string* error) {
  for (;;) {
    MFT_OUTPUT_DATA_BUFFER out = {};
    out.dwStreamID = session.outputStreamId;
    if (!session.outputProvidesSamples) {
      if (!session.ensureOutputSlot(error)) return false;
      session.outputSlot.sample->DeleteAllItems();
      session.outputSlot.buffer->SetCurrentLength(0);
      out.pSample = session.outputSlot.sample.Get();
    }
    DWORD status = 0;
    const HRESULT hr = session.mft->ProcessOutput(0, 1, &out, &status);
    ComPtr<IMFSample> ownedSample;
    if (session.outputProvidesSamples && out.pSample) ownedSample.Attach(out.pSample);
    if (out.pEvents) out.pEvents->Release();
    if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) return true;
    if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
      ComPtr<IMFMediaType> type;
      if (SUCCEEDED(session.mft->GetOutputAvailableType(session.outputStreamId, 0, &type)) && type) {
        session.mft->SetOutputType(session.outputStreamId, type.Get(), 0);
        refreshSequenceHeader(session.mft.Get(), session.outputStreamId, session.sequenceHeader);
        refreshOutputStreamInfo(session.mft.Get(), session.outputStreamId, session.outputProvidesSamples,
                                session.outputMinSize);
      }
      continue;
    }
    if (FAILED(hr)) {
      if (error) *error = hrText("ProcessOutput", hr);
      return false;
    }
    if ((out.dwStatus & MFT_OUTPUT_DATA_BUFFER_NO_SAMPLE) == 0 && out.pSample) {
      emitOutputSampleLocked(session, out.pSample, ts, onUnit);
    }
  }
}

bool H264Encoder::encodeWithSessionLocked(Session& session, const std::vector<uint8_t>& nv12, int64_t ts,
                                          const std::function<void(const std::vector<uint8_t>&, bool)>& onUnit,
                                          std::string* error) {
  auto drainOneAsync = [&](bool& emittedOut) -> bool {
    if (session.pendingHaveOutput <= 0) return true;
    --session.pendingHaveOutput;
    MFT_OUTPUT_DATA_BUFFER out = {};
    out.dwStreamID = session.outputStreamId;
    if (!session.outputProvidesSamples) {
      if (!session.ensureOutputSlot(error)) return false;
      session.outputSlot.sample->DeleteAllItems();
      session.outputSlot.buffer->SetCurrentLength(0);
      out.pSample = session.outputSlot.sample.Get();
    }
    DWORD status = 0;
    const HRESULT hr = session.mft->ProcessOutput(0, 1, &out, &status);
    ComPtr<IMFSample> ownedSample;
    if (session.outputProvidesSamples && out.pSample) ownedSample.Attach(out.pSample);
    if (out.pEvents) out.pEvents->Release();
    if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) return true;
    if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
      ComPtr<IMFMediaType> type;
      if (SUCCEEDED(session.mft->GetOutputAvailableType(session.outputStreamId, 0, &type)) && type) {
        session.mft->SetOutputType(session.outputStreamId, type.Get(), 0);
        refreshSequenceHeader(session.mft.Get(), session.outputStreamId, session.sequenceHeader);
        refreshOutputStreamInfo(session.mft.Get(), session.outputStreamId, session.outputProvidesSamples,
                                session.outputMinSize);
      }
      return true;
    }
    if (FAILED(hr)) {
      if (error) *error = hrText("ProcessOutput", hr);
      return false;
    }
    if ((out.dwStatus & MFT_OUTPUT_DATA_BUFFER_NO_SAMPLE) == 0 && out.pSample) {
      if (emitOutputSampleLocked(session, out.pSample, ts, onUnit)) emittedOut = true;
    }
    return true;
  };

  if (session.isAsync) {
    HRESULT evHr = S_OK;
    (void)session.pumpEvents(0, evHr);
    if (FAILED(evHr)) {
      if (error) *error = hrText("async encoder event", evHr);
      return false;
    }
    const int64_t needDeadline = nowMs() + kAsyncEventTimeoutMs;
    while (session.pendingNeedInput == 0) {
      if (session.pendingHaveOutput > 0) {
        bool ignored = false;
        if (!drainOneAsync(ignored)) return false;
        (void)session.pumpEvents(0, evHr);
        if (FAILED(evHr)) {
          if (error) *error = hrText("async encoder event", evHr);
          return false;
        }
        continue;
      }
      const int64_t remaining = needDeadline - nowMs();
      if (remaining <= 0) {
        if (error) *error = "async encoder timed out waiting for input readiness";
        return false;
      }
      (void)session.pumpEvents(remaining, evHr);
      if (FAILED(evHr)) {
        if (error) *error = hrText("async encoder event", evHr);
        return false;
      }
    }
  }

  if (keyframeRequested_) {
    ComPtr<ICodecAPI> codec;
    if (SUCCEEDED(session.mft.As(&codec)) && codec) {
      VARIANT v;
      VariantInit(&v);
      v.vt = VT_UI4;
      v.ulVal = 1;
      codec->SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &v);
    }
    keyframeRequested_ = false;
  }

  const DWORD length = static_cast<DWORD>(
      halfSize_ ? static_cast<size_t>(evenDown(width_ / 2)) * static_cast<size_t>(evenDown(height_ / 2)) * 3 / 2
                : nv12.size());
  SampleSlot* slot = session.acquireInputSlot(length, error);
  if (!slot) return false;
  BYTE* dst = nullptr;
  HRESULT hr = slot->buffer->Lock(&dst, nullptr, nullptr);
  if (FAILED(hr) || !dst) {
    if (error) *error = hrText("Lock", hr);
    return false;
  }
  if (halfSize_) halfNv12(nv12.data(), dst, width_, height_);
  else std::memcpy(dst, nv12.data(), length);
  slot->buffer->Unlock();
  slot->buffer->SetCurrentLength(length);
  slot->sample->DeleteAllItems();
  // The raw stream has no presentation timestamps. Keep the encoder's
  // frame budget steady after skipped captures, independent of wall time.
  slot->sample->SetSampleTime(encodedFrames_++ * 10'000'000LL / fps_);
  slot->sample->SetSampleDuration(10'000'000LL / fps_);

  if (session.isAsync) {
    --session.pendingNeedInput;
    hr = session.mft->ProcessInput(session.inputStreamId, slot->sample.Get(), 0);
    if (FAILED(hr)) {
      if (error) *error = hrText("ProcessInput", hr);
      return false;
    }
    ++session.inFlightFrames;

    bool emittedThisCall = false;
    const int64_t waitMs = session.emittedFrames == 0 ? kAsyncFirstFrameWaitMs : kAsyncOutputWaitMs;
    const int64_t lowLatencyDeadline = nowMs() + waitMs;
    const int64_t hardDeadline = nowMs() + kAsyncEventTimeoutMs;
    for (;;) {
      HRESULT evHr = S_OK;
      (void)session.pumpEvents(0, evHr);
      if (FAILED(evHr)) {
        if (error) *error = hrText("async encoder event", evHr);
        return false;
      }
      while (session.pendingHaveOutput > 0) {
        if (!drainOneAsync(emittedThisCall)) return false;
      }
      if (emittedThisCall || session.inFlightFrames == 0) {
        // Drain any remaining already-queued outputs without blocking.
        (void)session.pumpEvents(0, evHr);
        if (FAILED(evHr)) {
          if (error) *error = hrText("async encoder event", evHr);
          return false;
        }
        while (session.pendingHaveOutput > 0) {
          if (!drainOneAsync(emittedThisCall)) return false;
        }
        return true;
      }
      const int64_t now = nowMs();
      const int64_t deadline = session.pendingNeedInput == 0 ? hardDeadline : lowLatencyDeadline;
      if (now >= deadline) {
        if (session.pendingNeedInput == 0) {
          if (error) *error = "async encoder timed out waiting for output";
          return false;
        }
        if (session.inFlightFrames >= kMaxBufferedHwFramesWithoutOutput) {
          if (error) *error = "hardware encoder buffered too many frames without output";
          return false;
        }
        return true;
      }
      (void)session.pumpEvents(deadline - now, evHr);
      if (FAILED(evHr)) {
        if (error) *error = hrText("async encoder event", evHr);
        return false;
      }
    }
  }

  hr = session.mft->ProcessInput(session.inputStreamId, slot->sample.Get(), 0);
  if (hr == MF_E_NOTACCEPTING) {
    if (!drainSyncLocked(session, ts, onUnit, error)) return false;
    hr = session.mft->ProcessInput(session.inputStreamId, slot->sample.Get(), 0);
  }
  if (FAILED(hr)) {
    if (error) *error = hrText("ProcessInput", hr);
    return false;
  }
  ++session.inFlightFrames;
  return drainSyncLocked(session, ts, onUnit, error);
}

bool H264Encoder::encode(const std::vector<uint8_t>& nv12, int64_t ts,
                         const std::function<void(const std::vector<uint8_t>&, bool)>& onUnit, std::string* error) {
  std::lock_guard<std::mutex> lock(mutex_);
  if (!session_ || !session_->mft) {
    if (error) *error = "encoder not open";
    return false;
  }
  if (nv12.size() != static_cast<size_t>(width_) * static_cast<size_t>(height_) * 3 / 2) {
    if (error) *error = "unexpected NV12 frame size";
    return false;
  }
  std::string localErr;
  if (encodeWithSessionLocked(*session_, nv12, ts, onUnit, &localErr)) return true;

  // If a hardware MFT fails or stalls mid-stream (e.g. GPU reset or unsupported
  // low-latency mode), transparently fall back to the software MFT and encode
  // this frame as a fresh keyframe.
  if (session_->isHardware) {
    logLine("h264: hardware encoder failed (" + session_->backendName + "): " + localErr +
            "; falling back to software");
    hardwareDisabled_ = true;
    const int activeW = halfSize_ ? evenDown(width_ / 2) : width_;
    const int activeH = halfSize_ ? evenDown(height_ / 2) : height_;
    const int target = capBitrateKbps_ > 0 ? capBitrateKbps_ : defaultBitrateKbps_;
    session_.reset();
    std::string fallbackErr;
    session_ = openSessionLocked(activeW, activeH, fps_, target, false, &fallbackErr);
    if (!session_) {
      if (error) *error = fallbackErr.empty() ? localErr : fallbackErr;
      return false;
    }
    encodedFrames_ = 0;
    keyframeRequested_ = true;
    return encodeWithSessionLocked(*session_, nv12, ts, onUnit, error);
  }
  if (error) *error = localErr;
  return false;
}

// ---------------------------------------------------------------------------
// StreamByteServer
// ---------------------------------------------------------------------------

namespace {
// Non-blocking writes have one record-wide deadline. A stalled local reader
// is disconnected rather than retaining the media mutex and blocking Stop.
bool sendRecord(SOCKET socket, const std::vector<uint8_t>& bytes, int64_t deadline) {
  size_t offset = 0;
  while (offset < bytes.size() && nowMs() < deadline) {
    int sent = send(socket, reinterpret_cast<const char*>(bytes.data() + offset), static_cast<int>(bytes.size() - offset), 0);
    if (sent > 0) { offset += sent; continue; }
    if (sent == 0 || WSAGetLastError() != WSAEWOULDBLOCK) return false;
    fd_set writable; FD_ZERO(&writable); FD_SET(socket, &writable);
    auto remaining = std::max<int64_t>(0, deadline - nowMs());
    timeval timeout{0, static_cast<long>(std::min<int64_t>(remaining, 25) * 1000)};
    if (select(0, nullptr, &writable, nullptr, &timeout) == SOCKET_ERROR) return false;
  }
  return offset == bytes.size();
}

// Sends directly from `data` without copying into `pending` when the socket
// accepts the full record within `waitMs`. Saves only the unsent tail on stall.
bool sendOrQueueRecord(SOCKET socket, const uint8_t* data, size_t size, int64_t waitMs, std::vector<uint8_t>& pending,
                       size_t& offset) {
  size_t sentTotal = 0;
  const int64_t deadline = nowMs() + std::max<int64_t>(0, waitMs);
  for (;;) {
    while (sentTotal < size) {
      const int sent = send(socket, reinterpret_cast<const char*>(data + sentTotal),
                            static_cast<int>(size - sentTotal), 0);
      if (sent > 0) {
        sentTotal += static_cast<size_t>(sent);
        continue;
      }
      if (sent == 0 || WSAGetLastError() != WSAEWOULDBLOCK) return false;
      break;
    }
    if (sentTotal >= size) return true;
    const int64_t remaining = deadline - nowMs();
    if (remaining <= 0) {
      pending.assign(data + sentTotal, data + size);
      offset = 0;
      return true;
    }
    fd_set writable;
    FD_ZERO(&writable);
    FD_SET(socket, &writable);
    timeval timeout{0, static_cast<long>(std::min<int64_t>(remaining, 10) * 1000)};
    if (select(0, nullptr, &writable, nullptr, &timeout) == SOCKET_ERROR) return false;
  }
}

// A reader that has not taken a whole record for this long is gone.
constexpr int64_t kStalledReaderDropMs = 20'000;
// How long one broadcast may wait for a healthy reader's socket.
constexpr int64_t kHealthyWriteWaitMs = 20;

bool ensureWinsock() {
  static std::once_flag once;
  static bool ok = false;
  std::call_once(once, [] {
    WSADATA data;
    ok = WSAStartup(MAKEWORD(2, 2), &data) == 0;
  });
  return ok;
}
}  // namespace

StreamByteServer::~StreamByteServer() { stop(); }

std::vector<uint8_t> StreamByteServer::record(uint8_t type, bool keyframe, const uint8_t* data, size_t size) {
  std::vector<uint8_t> out(kHeaderBytes + size);
  out[0] = static_cast<uint8_t>(kRecordMagic >> 24);
  out[1] = static_cast<uint8_t>(kRecordMagic >> 16);
  out[2] = static_cast<uint8_t>(kRecordMagic >> 8);
  out[3] = static_cast<uint8_t>(kRecordMagic);
  out[4] = type;
  out[5] = keyframe ? 1 : 0;
  out[6] = 0;
  out[7] = 0;
  out[8] = static_cast<uint8_t>(size >> 24);
  out[9] = static_cast<uint8_t>(size >> 16);
  out[10] = static_cast<uint8_t>(size >> 8);
  out[11] = static_cast<uint8_t>(size);
  if (size) std::memcpy(out.data() + kHeaderBytes, data, size);
  return out;
}

int StreamByteServer::start(std::function<void()> onClientAttached) {
  if (!ensureWinsock()) return 0;
  onClientAttached_ = std::move(onClientAttached);
  SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (s == INVALID_SOCKET) return 0;
  sockaddr_in addr = {};
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  addr.sin_port = 0;
  if (bind(s, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0 || listen(s, 8) != 0) {
    closesocket(s);
    return 0;
  }
  int len = sizeof(addr);
  getsockname(s, reinterpret_cast<sockaddr*>(&addr), &len);
  listen_ = static_cast<uintptr_t>(s);
  port_ = ntohs(addr.sin_port);
  running_ = true;
  acceptThread_ = std::thread([this] { acceptLoop(); });
  return port_;
}

void StreamByteServer::acceptLoop() {
  while (running_) {
    SOCKET c = accept(static_cast<SOCKET>(listen_), nullptr, nullptr);
    if (c == INVALID_SOCKET) {
      if (!running_) return;
      Sleep(50);
      continue;
    }
    int one = 1;
    setsockopt(c, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char*>(&one), sizeof(one));
    // Room for several 1440p keyframes, so a healthy reader never sees a partial record.
    int sendBuffer = 8 * 1024 * 1024;
    setsockopt(c, SOL_SOCKET, SO_SNDBUF, reinterpret_cast<const char*>(&sendBuffer), sizeof(sendBuffer));
    u_long nonblocking = 1;
    if (ioctlsocket(c, FIONBIO, &nonblocking) != 0) { closesocket(c); continue; }
    {
      std::lock_guard<std::mutex> lock(mutex_);
      if (!running_ || clients_.size() >= 8 ||
          (!configRecord_.empty() && !sendRecord(c, configRecord_, nowMs() + 100))) {
        closesocket(c); continue;
      }
      // Publish only after the complete config record. All record writers use
      // this same lock, so no frame can precede or interleave with config.
      Client client;
      client.socket = static_cast<uintptr_t>(c);
      client.needKeyframe = true;  // never start a reader on a delta frame
      clients_.push_back(std::move(client));
    }
    if (onClientAttached_) onClientAttached_();
  }
}

void StreamByteServer::stop() {
  if (!running_.exchange(false)) return;
  closesocket(static_cast<SOCKET>(listen_));
  if (acceptThread_.joinable()) acceptThread_.join();
  std::lock_guard<std::mutex> lock(mutex_);
  for (auto& c : clients_) closesocket(static_cast<SOCKET>(c.socket));
  clients_.clear();
}

bool StreamByteServer::flush(Client& client, int64_t waitMs) {
  if (client.pending.empty()) return true;
  const int64_t deadline = nowMs() + std::max<int64_t>(0, waitMs);
  const SOCKET socket = static_cast<SOCKET>(client.socket);
  for (;;) {
    while (client.offset < client.pending.size()) {
      const int sent = send(socket, reinterpret_cast<const char*>(client.pending.data() + client.offset),
                            static_cast<int>(client.pending.size() - client.offset), 0);
      if (sent > 0) { client.offset += static_cast<size_t>(sent); continue; }
      if (sent == 0 || WSAGetLastError() != WSAEWOULDBLOCK) return false;
      break;
    }
    if (client.offset >= client.pending.size()) { client.pending.clear(); client.offset = 0; return true; }
    const int64_t remaining = deadline - nowMs();
    if (remaining <= 0) return true;  // still pending; not an error
    fd_set writable; FD_ZERO(&writable); FD_SET(socket, &writable);
    timeval timeout{0, static_cast<long>(std::min<int64_t>(remaining, 10) * 1000)};
    if (select(0, nullptr, &writable, nullptr, &timeout) == SOCKET_ERROR) return false;
  }
}

void StreamByteServer::setConfig(const std::string& codec) {
  auto rec = record(1, false, reinterpret_cast<const uint8_t*>(codec.data()), codec.size());
  std::lock_guard<std::mutex> lock(mutex_);
  if (rec == configRecord_) return;
  configRecord_ = rec;
  for (auto it = clients_.begin(); it != clients_.end();) {
    bool ok = flush(*it, 0);
    if (ok && it->pending.empty()) {
      ok = sendOrQueueRecord(static_cast<SOCKET>(it->socket), rec.data(), rec.size(), kHealthyWriteWaitMs,
                             it->pending, it->offset);
    } else if (ok) {
      it->needConfig = true;  // sent ahead of its next record
    }
    if (!ok) { closesocket(static_cast<SOCKET>(it->socket)); it = clients_.erase(it); }
    else ++it;
  }
}

void StreamByteServer::broadcast(uint8_t type, bool keyframe, const std::vector<uint8_t>& payload) {
  std::vector<uint8_t> rec;
  bool wantKeyframe = false;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (clients_.empty()) return;
    const int64_t now = nowMs();
    for (auto it = clients_.begin(); it != clients_.end();) {
      Client& client = *it;
      bool ok = flush(client, 0);
      if (ok && !client.pending.empty()) {
        // Still stalled on an earlier record: skip this one for this reader.
        if (!client.stalledSinceMs) client.stalledSinceMs = now;
        if (now - client.stalledSinceMs > kStalledReaderDropMs) {
          logLine("stream: dropping a reader stalled for " + std::to_string(now - client.stalledSinceMs) + "ms");
          ok = false;
        } else if (type == 2) {
          client.needKeyframe = true;
        }
      } else if (ok) {
        if (client.stalledSinceMs) {
          logLine("stream: reader resumed after " + std::to_string(now - client.stalledSinceMs) + "ms");
          client.stalledSinceMs = 0;
        }
        const bool skip = type == 2 && client.needKeyframe && !keyframe;
        if (skip) {
          wantKeyframe = true;
        } else {
          if (rec.empty()) rec = record(type, keyframe, payload.data(), payload.size());
          if (type == 2 && keyframe) client.needKeyframe = false;
          if (client.needConfig && !configRecord_.empty()) {
            client.pending = configRecord_;
            client.pending.insert(client.pending.end(), rec.begin(), rec.end());
            client.needConfig = false;
            client.offset = 0;
            ok = flush(client, kHealthyWriteWaitMs);
          } else {
            ok = sendOrQueueRecord(static_cast<SOCKET>(client.socket), rec.data(), rec.size(), kHealthyWriteWaitMs,
                                   client.pending, client.offset);
          }
          if (ok && !client.pending.empty()) client.stalledSinceMs = now;
        }
      }
      if (!ok) { closesocket(static_cast<SOCKET>(client.socket)); it = clients_.erase(it); }
      else ++it;
    }
  }
  // Outside the lock: asks the encoder for a keyframe for a recovering reader.
  if (wantKeyframe && onClientAttached_) onClientAttached_();
}

size_t StreamByteServer::clientCount() {
  std::lock_guard<std::mutex> lock(mutex_);
  return clients_.size();
}

// ---------------------------------------------------------------------------
// Mp4Recorder
// ---------------------------------------------------------------------------

Mp4Recorder::~Mp4Recorder() {
  std::string ignored;
  finish(&ignored);
}

bool Mp4Recorder::open(const std::wstring& path, int width, int height, int fps, std::string* error) {
  if (!ensureMediaFoundation()) {
    if (error) *error = "Media Foundation did not start";
    return false;
  }
  width_ = evenDown(width);
  height_ = evenDown(height);
  ComPtr<IMFAttributes> attrs;
  MFCreateAttributes(&attrs, 2);
  attrs->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);
  attrs->SetGUID(MF_TRANSCODE_CONTAINERTYPE, MFTranscodeContainerType_MPEG4);
  HRESULT hr = MFCreateSinkWriterFromURL(path.c_str(), nullptr, attrs.Get(), &writer_);
  if (FAILED(hr)) {
    if (error) *error = hrText("could not create the recording file", hr);
    writer_.Reset();
    return false;
  }
  ComPtr<IMFMediaType> out;
  MFCreateMediaType(&out);
  out->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
  out->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
  // About 0.1 bit per pixel per frame: sharp text at a size that stays small.
  UINT32 bitrate = static_cast<UINT32>(std::min<int64_t>(20'000'000, std::max<int64_t>(
                                                                          2'000'000,
                                                                          static_cast<int64_t>(width_) * height_ * fps / 10)));
  out->SetUINT32(MF_MT_AVG_BITRATE, bitrate);
  out->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
  MFSetAttributeSize(out.Get(), MF_MT_FRAME_SIZE, width_, height_);
  MFSetAttributeRatio(out.Get(), MF_MT_FRAME_RATE, fps, 1);
  MFSetAttributeRatio(out.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
  hr = writer_->AddStream(out.Get(), &stream_);
  ComPtr<IMFMediaType> in;
  MFCreateMediaType(&in);
  in->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
  in->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
  in->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
  MFSetAttributeSize(in.Get(), MF_MT_FRAME_SIZE, width_, height_);
  MFSetAttributeRatio(in.Get(), MF_MT_FRAME_RATE, fps, 1);
  MFSetAttributeRatio(in.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
  if (SUCCEEDED(hr)) hr = writer_->SetInputMediaType(stream_, in.Get(), nullptr);
  if (SUCCEEDED(hr)) hr = writer_->BeginWriting();
  if (FAILED(hr)) {
    if (error) *error = hrText("could not start the recording", hr);
    writer_.Reset();
    return false;
  }
  return true;
}

bool Mp4Recorder::write(const std::vector<uint8_t>& nv12, int64_t ts, int64_t duration, std::string* error) {
  if (!writer_) return false;
  ComPtr<IMFMediaBuffer> buffer;
  HRESULT hr = MFCreateMemoryBuffer(static_cast<DWORD>(nv12.size()), &buffer);
  if (FAILED(hr)) {
    if (error) *error = hrText("MFCreateMemoryBuffer", hr);
    return false;
  }
  BYTE* dst = nullptr;
  buffer->Lock(&dst, nullptr, nullptr);
  std::memcpy(dst, nv12.data(), nv12.size());
  buffer->Unlock();
  buffer->SetCurrentLength(static_cast<DWORD>(nv12.size()));
  ComPtr<IMFSample> sample;
  MFCreateSample(&sample);
  sample->AddBuffer(buffer.Get());
  sample->SetSampleTime(ts);
  sample->SetSampleDuration(duration);
  hr = writer_->WriteSample(stream_, sample.Get());
  if (FAILED(hr)) {
    if (error) *error = hrText("WriteSample", hr);
    return false;
  }
  return true;
}

bool Mp4Recorder::finish(std::string* error) {
  if (!writer_) return true;
  HRESULT hr = writer_->Finalize();
  writer_.Reset();
  if (FAILED(hr)) {
    if (error) *error = hrText("could not finish the recording", hr);
    return false;
  }
  return true;
}

}  // namespace ade
