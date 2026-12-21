#include "video.h"

#include <winsock2.h>
#include <ws2tcpip.h>

#include <codecapi.h>
#if defined(_M_X64) && !defined(_M_ARM64EC)
#include <emmintrin.h>
#endif
#include <mferror.h>
#include <strmif.h>
#include <wmcodecdsp.h>

#include <algorithm>
#include <cstdio>
#include <cstring>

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
// - Up to 2.0 s of negative debt holds full single-frame overshoot costs even
//   at the 100 kbps floor while bounding pause length after forced keyframes.
constexpr double kPacingMaxBurstSeconds = 0.25;
constexpr double kPacingMaxDebtSeconds = 2.0;

std::string hrText(const char* what, HRESULT hr) {
  char buf[64];
  std::snprintf(buf, sizeof(buf), " (hr=0x%08lx)", static_cast<unsigned long>(hr));
  return std::string(what) + buf;
}

bool hasNalType(const std::vector<uint8_t>& data, uint8_t type) {
  for (size_t i = 0; i + 3 < data.size(); ++i) {
    if (data[i] == 0 && data[i + 1] == 0) {
      size_t start = 0;
      if (data[i + 2] == 1) start = i + 3;
      else if (data[i + 2] == 0 && i + 4 < data.size() && data[i + 3] == 1) start = i + 4;
      if (start && start < data.size() && (data[start] & 0x1F) == type) return true;
    }
  }
  return false;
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
  nv12.resize(static_cast<size_t>(w) * h * 3 / 2);
  uint8_t* yPlane = nv12.data();
  uint8_t* uvPlane = nv12.data() + static_cast<size_t>(w) * h;
  const uint8_t* src = frame.bgra.data();
  const size_t stride = static_cast<size_t>(frame.width) * 4;
#if defined(_M_X64) && !defined(_M_ARM64EC)
  // Two rows per pass: share each BGRA load between luma and the 2x2
  // chroma box filter. Widen first so rounding matches the scalar path.
  if (w % 4 == 0) {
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
      const auto* row = src + y * stride;
      auto* luma = yPlane + static_cast<size_t>(y) * w;
      auto* chroma = uvPlane + static_cast<size_t>(y / 2) * w;
      for (int x = 0; x < w; x += 4) {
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
    }
    return;
  }
#endif
  for (int y = 0; y < h; ++y) {
    const uint8_t* row = src + y * stride;
    uint8_t* out = yPlane + static_cast<size_t>(y) * w;
    for (int x = 0; x < w; ++x) {
      const int b = row[x * 4], g = row[x * 4 + 1], r = row[x * 4 + 2];
      out[x] = static_cast<uint8_t>(((66 * r + 129 * g + 25 * b + 128) >> 8) + 16);
    }
  }
  for (int y = 0; y < h; y += 2) {
    const uint8_t* row0 = src + y * stride;
    const uint8_t* row1 = row0 + stride;
    uint8_t* out = uvPlane + static_cast<size_t>(y / 2) * w;
    for (int x = 0; x < w; x += 2) {
      int b = 0, g = 0, r = 0;
      for (int dy = 0; dy < 2; ++dy) {
        const uint8_t* p = (dy ? row1 : row0) + x * 4;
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

std::string avcCodecString(const std::vector<uint8_t>& data) {
  for (size_t i = 0; i + 3 < data.size(); ++i) {
    if (data[i] != 0 || data[i + 1] != 0) continue;
    size_t start = 0;
    if (data[i + 2] == 1) start = i + 3;
    else if (data[i + 2] == 0 && i + 4 < data.size() && data[i + 3] == 1) start = i + 4;
    if (!start || start + 3 >= data.size()) continue;
    if ((data[start] & 0x1F) != 7) continue;
    char buf[32];
    std::snprintf(buf, sizeof(buf), "avc1.%02x%02x%02x", data[start + 1], data[start + 2], data[start + 3]);
    return buf;
  }
  return "";
}

// ---------------------------------------------------------------------------
// H264Encoder
// ---------------------------------------------------------------------------

H264Encoder::~H264Encoder() { close(); }

void H264Encoder::close() {
  std::lock_guard<std::mutex> lock(mutex_);
  if (mft_) {
    mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
    mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
    mft_.Reset();
  }
  sequenceHeader_.clear();
  encodedFrames_ = 0;
  halfSize_ = false;
  defaultBitrateKbps_ = 0;
  capBitrateKbps_ = 0;
  pacingTokensBits_ = 0.0;
  pacingLastTs100ns_ = -1;
  keyframeRequested_ = false;
}

bool H264Encoder::open(int width, int height, int fps, int bitrateKbps, std::string* error) {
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
  pacingTokensBits_ = 0.0;
  pacingLastTs100ns_ = -1;
  HRESULT hr = CoCreateInstance(CLSID_CMSH264EncoderMFT, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&mft_));
  if (FAILED(hr)) {
    if (error) *error = hrText("the H.264 encoder is not available", hr);
    return false;
  }
  ComPtr<ICodecAPI> codec;
  if (SUCCEEDED(mft_.As(&codec))) {
    VARIANT v;
    VariantInit(&v);
    v.vt = VT_BOOL;
    v.boolVal = VARIANT_TRUE;
    codec->SetValue(&CODECAPI_AVLowLatencyMode, &v);
    v.vt = VT_UI4;
    v.ulVal = eAVEncCommonRateControlMode_CBR;
    codec->SetValue(&CODECAPI_AVEncCommonRateControlMode, &v);
    v.ulVal = static_cast<ULONG>(fps_);  // one keyframe a second
    codec->SetValue(&CODECAPI_AVEncMPVGOPSize, &v);
    v.ulVal = static_cast<ULONG>(defaultBitrateKbps_) * 1000;
    codec->SetValue(&CODECAPI_AVEncCommonMeanBitRate, &v);
  }
  ComPtr<IMFMediaType> out;
  MFCreateMediaType(&out);
  out->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
  out->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
  out->SetUINT32(MF_MT_AVG_BITRATE, static_cast<UINT32>(defaultBitrateKbps_) * 1000);
  MFSetAttributeSize(out.Get(), MF_MT_FRAME_SIZE, width_, height_);
  MFSetAttributeRatio(out.Get(), MF_MT_FRAME_RATE, fps_, 1);
  MFSetAttributeRatio(out.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
  out->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
  out->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High);
  hr = mft_->SetOutputType(0, out.Get(), 0);
  if (FAILED(hr)) {
    if (error) *error = hrText("the encoder refused the output type", hr);
    mft_.Reset();
    return false;
  }
  ComPtr<IMFMediaType> in;
  MFCreateMediaType(&in);
  in->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
  in->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
  MFSetAttributeSize(in.Get(), MF_MT_FRAME_SIZE, width_, height_);
  MFSetAttributeRatio(in.Get(), MF_MT_FRAME_RATE, fps_, 1);
  MFSetAttributeRatio(in.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
  in->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
  hr = mft_->SetInputType(0, in.Get(), 0);
  if (FAILED(hr)) {
    if (error) *error = hrText("the encoder refused the input type", hr);
    mft_.Reset();
    return false;
  }
  ComPtr<IMFMediaType> current;
  if (SUCCEEDED(mft_->GetOutputCurrentType(0, &current))) {
    UINT32 size = 0;
    if (SUCCEEDED(current->GetBlobSize(MF_MT_MPEG_SEQUENCE_HEADER, &size)) && size > 0) {
      sequenceHeader_.resize(size);
      current->GetBlob(MF_MT_MPEG_SEQUENCE_HEADER, sequenceHeader_.data(), size, nullptr);
    }
  }
  mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
  mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
  keyframeRequested_ = true;
  return true;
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
  pacingTokensBits_ = std::min(maxBurstBits, pacingTokensBits_ + rateBps * dtSec);
  pacingLastTs100ns_ = timestamp100ns;
}

void H264Encoder::accountEmittedBytesLocked(int64_t timestamp100ns, size_t bytes) {
  if (capBitrateKbps_ <= 0 || bytes == 0) return;
  advancePacingLocked(timestamp100ns);
  const double rateBps = static_cast<double>(capBitrateKbps_) * 1000.0;
  const double maxDebtBits = rateBps * kPacingMaxDebtSeconds;
  pacingTokensBits_ = std::max(-maxDebtBits, pacingTokensBits_ - static_cast<double>(bytes) * 8.0);
}

bool H264Encoder::shouldEncodeFrame(int64_t timestamp100ns, bool forceKeyframe) {
  std::lock_guard<std::mutex> lock(mutex_);
  if (!mft_ || capBitrateKbps_ <= 0) return true;
  advancePacingLocked(timestamp100ns);
  if (forceKeyframe || keyframeRequested_) return true;
  return pacingTokensBits_ >= 0.0;
}

void H264Encoder::forceKeyframe() {
  std::lock_guard<std::mutex> lock(mutex_);
  keyframeRequested_ = true;
}

bool H264Encoder::setBitrateKbps(int bitrateKbps) {
  std::lock_guard<std::mutex> lock(mutex_);
  if (!mft_) return false;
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
    H264Encoder next;
    if (!next.open(half ? width_ / 2 : width_, half ? height_ / 2 : height_, fps_, target, nullptr)) {
      return false;
    }
    mft_.Swap(next.mft_);
    sequenceHeader_.swap(next.sequenceHeader_);
    halfSize_ = half;
    encodedFrames_ = 0;
    keyframeRequested_ = true;
  } else {
    ComPtr<ICodecAPI> codec;
    if (FAILED(mft_.As(&codec)) || !codec) return false;
    VARIANT v;
    VariantInit(&v);
    v.vt = VT_UI4;
    v.ulVal = static_cast<ULONG>(target) * 1000;
    if (FAILED(codec->SetValue(&CODECAPI_AVEncCommonMeanBitRate, &v))) return false;
  }
  capBitrateKbps_ = newCap;
  pacingTokensBits_ = 0.0;
  pacingLastTs100ns_ = -1;
  return true;
}

int H264Encoder::capBitrateKbps() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return capBitrateKbps_;
}

// Box filter each NV12 plane. UV pairs are one chroma sample. Round the
// output down to even dimensions, leaving at most two source pixels unused.
static void halfNv12(const BYTE* src, BYTE* dst, int width, int height) {
  const int w = evenDown(width / 2);
  const int h = evenDown(height / 2);
  for (int step : {1, 2}) {
    for (int y = 0; y < h / step; ++y) {
      const BYTE* a = src + y * 2 * width;
      const BYTE* b = a + width;
      for (int x = 0; x < w; x += step) {
        for (int c = 0; c < step; ++c) {
          const int i = x * 2 + c;
          *dst++ = static_cast<BYTE>((a[i] + a[i + step] + b[i] + b[i + step] + 2) / 4);
        }
      }
    }
    if (step == 1) src += width * height;
  }
}

bool H264Encoder::encode(const std::vector<uint8_t>& nv12, int64_t ts,
                         const std::function<void(const std::vector<uint8_t>&, bool)>& onUnit, std::string* error) {
  std::lock_guard<std::mutex> lock(mutex_);
  if (!mft_) {
    if (error) *error = "encoder not open";
    return false;
  }
  if (keyframeRequested_) {
    ComPtr<ICodecAPI> codec;
    if (SUCCEEDED(mft_.As(&codec))) {
      VARIANT v;
      VariantInit(&v);
      v.vt = VT_UI4;
      v.ulVal = 1;
      codec->SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &v);
    }
    keyframeRequested_ = false;
  }
  ComPtr<IMFMediaBuffer> buffer;
  if (nv12.size() != static_cast<size_t>(width_) * height_ * 3 / 2) {
    if (error) *error = "unexpected NV12 frame size";
    return false;
  }
  const DWORD length = static_cast<DWORD>(halfSize_
      ? evenDown(width_ / 2) * evenDown(height_ / 2) * 3 / 2 : nv12.size());
  HRESULT hr = MFCreateMemoryBuffer(length, &buffer);
  if (FAILED(hr)) {
    if (error) *error = hrText("MFCreateMemoryBuffer", hr);
    return false;
  }
  BYTE* dst = nullptr;
  buffer->Lock(&dst, nullptr, nullptr);
  if (halfSize_) halfNv12(nv12.data(), dst, width_, height_);
  else std::memcpy(dst, nv12.data(), length);
  buffer->Unlock();
  buffer->SetCurrentLength(length);
  ComPtr<IMFSample> sample;
  MFCreateSample(&sample);
  sample->AddBuffer(buffer.Get());
  // The raw stream has no presentation timestamps. Keep the encoder's
  // frame budget steady after skipped captures, independent of wall time.
  sample->SetSampleTime(encodedFrames_++ * 10'000'000LL / fps_);
  sample->SetSampleDuration(10'000'000LL / fps_);
  hr = mft_->ProcessInput(0, sample.Get(), 0);
  if (hr == MF_E_NOTACCEPTING) {
    if (!drain(ts, onUnit, error)) return false;
    hr = mft_->ProcessInput(0, sample.Get(), 0);
  }
  if (FAILED(hr)) {
    if (error) *error = hrText("ProcessInput", hr);
    return false;
  }
  return drain(ts, onUnit, error);
}

bool H264Encoder::drain(int64_t ts, const std::function<void(const std::vector<uint8_t>&, bool)>& onUnit,
                        std::string* error) {
  for (;;) {
    MFT_OUTPUT_STREAM_INFO info = {};
    mft_->GetOutputStreamInfo(0, &info);
    ComPtr<IMFSample> sample;
    ComPtr<IMFMediaBuffer> buffer;
    MFCreateSample(&sample);
    MFCreateMemoryBuffer(std::max<DWORD>(info.cbSize, 1024 * 1024), &buffer);
    sample->AddBuffer(buffer.Get());
    MFT_OUTPUT_DATA_BUFFER out = {};
    out.pSample = sample.Get();
    DWORD status = 0;
    HRESULT hr = mft_->ProcessOutput(0, 1, &out, &status);
    if (out.pEvents) out.pEvents->Release();
    if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) return true;
    if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
      ComPtr<IMFMediaType> type;
      if (SUCCEEDED(mft_->GetOutputAvailableType(0, 0, &type))) mft_->SetOutputType(0, type.Get(), 0);
      continue;
    }
    if (FAILED(hr)) {
      if (error) *error = hrText("ProcessOutput", hr);
      return false;
    }
    ComPtr<IMFMediaBuffer> contiguous;
    sample->ConvertToContiguousBuffer(&contiguous);
    BYTE* data = nullptr;
    DWORD length = 0;
    contiguous->Lock(&data, nullptr, &length);
    std::vector<uint8_t> unit(data, data + length);
    contiguous->Unlock();
    UINT32 clean = 0;
    sample->GetUINT32(MFSampleExtension_CleanPoint, &clean);
    bool keyframe = clean != 0 || hasNalType(unit, 5);
    if (keyframe && !hasNalType(unit, 7) && !sequenceHeader_.empty()) {
      unit.insert(unit.begin(), sequenceHeader_.begin(), sequenceHeader_.end());
    }
    if (!unit.empty()) {
      accountEmittedBytesLocked(ts, unit.size());
      onUnit(unit, keyframe);
    }
  }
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
      it->pending = rec; it->offset = 0;
      ok = flush(*it, kHealthyWriteWaitMs);
    } else if (ok) {
      it->needConfig = true;  // sent ahead of its next record
    }
    if (!ok) { closesocket(static_cast<SOCKET>(it->socket)); it = clients_.erase(it); }
    else ++it;
  }
}

void StreamByteServer::broadcast(uint8_t type, bool keyframe, const std::vector<uint8_t>& payload) {
  auto rec = record(type, keyframe, payload.data(), payload.size());
  bool wantKeyframe = false;
  {
    std::lock_guard<std::mutex> lock(mutex_);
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
          if (type == 2 && keyframe) client.needKeyframe = false;
          if (client.needConfig && !configRecord_.empty()) {
            client.pending = configRecord_;
            client.pending.insert(client.pending.end(), rec.begin(), rec.end());
            client.needConfig = false;
          } else {
            client.pending = rec;
          }
          client.offset = 0;
          ok = flush(client, kHealthyWriteWaitMs);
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
