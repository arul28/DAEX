#include "physicalAudio.h"
#include "common.h"

#include <audioclient.h>
#include <mmdeviceapi.h>
#include <wrl/client.h>

#include <algorithm>
#include <array>
#include <cstring>
#include <future>
#include <string>

namespace ade {
namespace {
using Microsoft::WRL::ComPtr;

ComPtr<IMMDevice> defaultSpeaker() {
  ComPtr<IMMDeviceEnumerator> devices;
  ComPtr<IMMDevice> speaker;
  if (SUCCEEDED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&devices)))) {
    devices->GetDefaultAudioEndpoint(eRender, eMultimedia, &speaker);
  }
  return speaker;
}

std::wstring endpointId(const ComPtr<IMMDevice>& speaker) {
  LPWSTR value = nullptr;
  if (!speaker || FAILED(speaker->GetId(&value))) return {};
  const std::wstring id(value);
  CoTaskMemFree(value);
  return id;
}

class RenderLoopback {
 public:
  bool open() {
    const auto speaker = defaultSpeaker();
    endpoint_ = endpointId(speaker);
    if (!speaker || FAILED(speaker->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, &client_))) return false;
    // Ask the shared audio engine to convert to DAEX's mono 24 kHz PCM16
    // format. No system volume, mute, or endpoint settings are changed.
    WAVEFORMATEX pcm{WAVE_FORMAT_PCM, 1, 24000, 48000, 2, 16, 0};
    const DWORD flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
                        AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
    return SUCCEEDED(client_->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 600000, 0, &pcm, nullptr)) &&
           SUCCEEDED(client_->GetService(IID_PPV_ARGS(&reader_))) && SUCCEEDED(client_->Start());
  }

  void pump(const std::atomic<bool>& running, const PhysicalAudio::Deliver& deliver) {
    // Bound each record to 20 ms. Drain the shared buffer before waiting
    // again. Release WASAPI's memory before invoking the transport.
    std::array<int16_t, 480> chunk{};
    size_t used = 0;
    ULONGLONG checkAt = GetTickCount64() + 1000;
    while (running) {
      // An old endpoint can stay open and silent after a speaker switch.
      // Exit so the session's normal recovery opens the new default.
      if (!endpoint_.empty() && GetTickCount64() >= checkAt) {
        if (endpointId(defaultSpeaker()) != endpoint_) break;
        checkAt = GetTickCount64() + 1000;
      }
      BYTE* data = nullptr;
      UINT32 frames = 0;
      DWORD flags = 0;
      HRESULT result = reader_->GetBuffer(&data, &frames, &flags, nullptr, nullptr);
      if (result == AUDCLNT_S_BUFFER_EMPTY) {
        Sleep(5);
        continue;
      }
      if (FAILED(result)) break;
      if (flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY) used = 0;
      const bool silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0;
      std::array<int16_t, 2400> samples{};
      const auto count = std::min<size_t>(frames, samples.size());
      if (!silent && data) memcpy(samples.data(), data + 2 * (frames - count), 2 * count);
      if (FAILED(reader_->ReleaseBuffer(frames))) break;
      for (size_t i = 0; i < count && running; ++i) {
        chunk[used++] = samples[i];
        if (used == chunk.size()) {
          deliver(reinterpret_cast<const uint8_t*>(chunk.data()), sizeof(chunk));
          used = 0;
        }
      }
    }
    client_->Stop();
  }

 private:
  std::wstring endpoint_;
  ComPtr<IAudioClient> client_;
  ComPtr<IAudioCaptureClient> reader_;
};
}  // namespace

bool PhysicalAudio::available() { return defaultSpeaker() != nullptr; }

bool PhysicalAudio::start(Deliver deliver) {
  if (running_) return true;
  stop();
  std::promise<bool> ready;
  auto result = ready.get_future();
  worker_ = std::thread([this, callback = std::move(deliver), init = std::move(ready)]() mutable {
    if (FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) {
      init.set_value(false);
      return;
    }
    {
      RenderLoopback output;
      running_ = output.open();
      init.set_value(running_.load());
      if (running_) output.pump(running_, callback);
      running_ = false;
    }
    CoUninitialize();
  });
  return result.get();
}

void PhysicalAudio::stop() {
  running_ = false;
  if (worker_.joinable()) worker_.join();
}

}  // namespace ade
