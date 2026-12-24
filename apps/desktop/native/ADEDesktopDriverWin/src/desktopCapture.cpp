#include "capture.h"

#include <d3d11.h>
#include <dxgi1_2.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <wrl/client.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstring>
#include <cstdio>

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "windowsapp.lib")

namespace ade {
using Microsoft::WRL::ComPtr;

namespace {
constexpr size_t kMaxPartialCopyRects = 32;

// WinRT capture resources can outlive our last interface reference. Close
// explicitly, including on a failed StartCapture or a lost GPU surface.
struct CloseCapture {
  winrt::Windows::Foundation::IClosable resource;
  ~CloseCapture() {
    try { resource.Close(); } catch (const winrt::hresult_error&) {}
  }
};
// One free-threaded Windows Graphics Capture session per live stream or still.
// Cursor composition stays in MonitorVideo so a local phone pointer can
// replace the host cursor without restarting the capture session.
namespace Wgc = winrt::Windows::Graphics::Capture;
struct GraphicsStream {
  Wgc::Direct3D11CaptureFramePool pool{nullptr};
  Wgc::GraphicsCaptureSession session{nullptr};
  Wgc::GraphicsCaptureItem item{nullptr};
  std::shared_ptr<std::atomic<bool>> closed = std::make_shared<std::atomic<bool>>(false);
  int64_t startedAt = 0;
  bool hasImage = false;

  ~GraphicsStream() {
    if (session) { CloseCapture close{session}; }
    if (pool) { CloseCapture close{pool}; }
  }

  void open(ID3D11Device* device, HMONITOR monitor, int width, int height,
            std::shared_ptr<winrt::handle> ready = nullptr) {
    namespace GraphicsDX = winrt::Windows::Graphics::DirectX;
    auto factory = winrt::get_activation_factory<Wgc::GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
    winrt::check_hresult(factory->CreateForMonitor(monitor, winrt::guid_of<Wgc::GraphicsCaptureItem>(),
                                                  winrt::put_abi(item)));
    ComPtr<IDXGIDevice> dxgi;
    winrt::check_hresult(device->QueryInterface(IID_PPV_ARGS(&dxgi)));
    winrt::com_ptr<IInspectable> inspectable;
    winrt::check_hresult(CreateDirect3D11DeviceFromDXGIDevice(dxgi.Get(), inspectable.put()));
    pool = Wgc::Direct3D11CaptureFramePool::CreateFreeThreaded(
        inspectable.as<GraphicsDX::Direct3D11::IDirect3DDevice>(), GraphicsDX::DirectXPixelFormat::B8G8R8A8UIntNormalized,
        ready ? 1 : 2, {width, height});
    session = pool.CreateCaptureSession(item);
    session.IsCursorCaptureEnabled(false);
    if (ready) {
      pool.FrameArrived([ready](auto&&, auto&&) { SetEvent(ready->get()); });
    } else {
      item.Closed([flag = closed](auto&&, auto&&) { flag->store(true); });
    }
    startedAt = nowMs();
    session.StartCapture();
  }
};
}  // namespace

// Duplicate only an exact monitor match. Private child stills and explicitly
// selected physical displays own separate capture instances.
class DesktopCapture {
 public:
  // `dirty`/`dirtyValid`: DXGI's dirty and move-destination rectangles for
  // `next`, against the previous duplicated frame. Invalid on the first frame
  // after (re)initialising and on every fallback.
  bool read(HMONITOR monitor, int width, int height, Frame& next, bool& reused, Json* metrics,
            std::vector<RECT>& dirty, bool& dirtyValid, bool video = false,
            bool canPartialUpdate = false, void (*beforePartial)(void*) = nullptr, void* beforePartialCtx = nullptr);
  void prepare(HMONITOR monitor, bool video);
  bool allowHalfSize = false;
  bool graphicsStreaming() const { return graphics_ && graphics_->hasImage; }
  bool separatePointer() const { return separatePointer_; }
  bool pointerUpdated() const { return pointerUpdated_; }
  bool pointerShapeUpdated() const { return pointerShapeUpdated_; }

 private:
  bool init(HMONITOR monitor, bool video);
  bool copy(ID3D11Texture2D* texture, int width, int height, Frame& next, bool video = false);
  bool prepareDownscale(int width, int height);
  bool readback(ID3D11Texture2D* texture, UINT level, int width, int height, Frame& next, bool video);
  bool copyPartial(ID3D11Texture2D* texture, int width, int height, const std::vector<RECT>& rects, Frame& next,
                   void (*beforePartial)(void*), void* beforePartialCtx);
  bool graphicsCapture(HMONITOR monitor, int width, int height, Frame& next);
  bool copyGraphicsFrame(const Wgc::Direct3D11CaptureFrame& frame, int width, int height, Frame& next, bool video);
  bool readGraphicsVideo(HMONITOR monitor, int width, int height, Frame& next, bool& reused);
  bool frameMetadata(const DXGI_OUTDUPL_FRAME_INFO& info, std::vector<RECT>& dirty);

  ComPtr<ID3D11Device> device_;
  ComPtr<ID3D11DeviceContext> context_;
  ComPtr<ID3D11Texture2D> staging_;
  ComPtr<ID3D11Texture2D> downscale_;
  ComPtr<ID3D11ShaderResourceView> downscaleView_;
  bool downscaleFailed_ = false;
  ComPtr<IDXGIOutputDuplication> duplication_;
  std::vector<uint8_t> metaBuffer_;
  std::vector<RECT> partialRects_;
  HMONITOR monitor_ = nullptr;
  int stagingWidth_ = 0;
  int stagingHeight_ = 0;
  int64_t retryAt_ = 0;
  bool haveFrame_ = false;
  unsigned coldPolls_ = 0;
  std::unique_ptr<GraphicsStream> graphics_;
  bool separatePointer_ = true;
  bool pointerUpdated_ = false;
  bool pointerShapeUpdated_ = false;
};

StillCapture::StillCapture() = default;
StillCapture::~StillCapture() = default;
void StillCapture::resetDesktop() {
  desktop.reset();
  nextDirtyValid = false;
}

bool DesktopCapture::init(HMONITOR monitor, bool video) {
  monitor_ = monitor;
  // DuplicateOutput requires the device from the adapter owning this exact
  // monitor. The default device can be the integrated GPU on a hybrid PC.
  ComPtr<IDXGIFactory1> factory;
  HRESULT hr = CreateDXGIFactory1(IID_PPV_ARGS(&factory));
  if (FAILED(hr)) return false;
  for (UINT i = 0; ; ++i) {
    ComPtr<IDXGIAdapter1> adapter;
    if (FAILED(factory->EnumAdapters1(i, &adapter))) break;
    for (UINT j = 0; ; ++j) {
      ComPtr<IDXGIOutput> output;
      if (FAILED(adapter->EnumOutputs(j, &output))) break;
      DXGI_OUTPUT_DESC desc{};
      if (FAILED(output->GetDesc(&desc)) || !desc.AttachedToDesktop || desc.Monitor != monitor) continue;
      hr = D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                             nullptr, 0, D3D11_SDK_VERSION, &device_, nullptr, &context_);
      if (FAILED(hr) || desc.Rotation != DXGI_MODE_ROTATION_IDENTITY) {
        if (video) std::fprintf(stderr, "physical.dxgi device=%lx rotation=%d\n", hr, desc.Rotation);
        return false;
      }
      ComPtr<IDXGIOutput1> output1;
      hr = output.As(&output1);
      if (SUCCEEDED(hr)) hr = output1->DuplicateOutput(device_.Get(), &duplication_);
      if (video && FAILED(hr)) std::fprintf(stderr, "physical.dxgi duplicate=%lx\n", hr);
      return SUCCEEDED(hr);
    }
  }
  if (video) std::fprintf(stderr, "physical.dxgi no_matching_output\n");
  // An RDP child may have no DXGI outputs but still support WinRT stills.
  else D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                         nullptr, 0, D3D11_SDK_VERSION, &device_, nullptr, &context_);
  return false;
}

bool DesktopCapture::copy(ID3D11Texture2D* texture, int width, int height, Frame& next, bool video) {
  D3D11_TEXTURE2D_DESC desc;
  texture->GetDesc(&desc);
  if (desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM || desc.Width != static_cast<UINT>(width) ||
      desc.Height != static_cast<UINT>(height)) return false;
  // At exact 2:1, filter before readback for both DXGI and WGC. The smaller
  // staging size excludes native-coordinate dirty copies on subsequent frames.
  // Pointer-only updates still reuse the scaled image.
  if (video && allowHalfSize && !downscaleFailed_) {
    if (prepareDownscale(width, height)) {
      context_->CopySubresourceRegion(downscale_.Get(), 0, 0, 0, 0, texture, 0, nullptr);
      context_->GenerateMips(downscaleView_.Get());
      if (readback(downscale_.Get(), 1, width / 2, height / 2, next, true)) return true;
    }
    downscaleView_.Reset();
    downscale_.Reset();
    downscaleFailed_ = true;
  }
  return readback(texture, 0, width, height, next, video);
}

bool DesktopCapture::prepareDownscale(int width, int height) {
  if (downscaleView_) return true;
  UINT support = 0;
  constexpr auto format = DXGI_FORMAT_B8G8R8A8_UNORM;
  if (FAILED(device_->CheckFormatSupport(format, &support)) || !(support & D3D11_FORMAT_SUPPORT_MIP_AUTOGEN))
    return false;
  D3D11_TEXTURE2D_DESC desc{};
  desc.Width = width;
  desc.Height = height;
  desc.Format = format;
  desc.MipLevels = 2;
  desc.ArraySize = 1;
  desc.SampleDesc.Count = 1;
  desc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
  desc.MiscFlags = D3D11_RESOURCE_MISC_GENERATE_MIPS;
  return SUCCEEDED(device_->CreateTexture2D(&desc, nullptr, &downscale_)) &&
         SUCCEEDED(device_->CreateShaderResourceView(downscale_.Get(), nullptr, &downscaleView_));
}

bool DesktopCapture::readback(ID3D11Texture2D* texture, UINT level, int width, int height, Frame& next, bool video) {
  if (!staging_ || stagingWidth_ != width || stagingHeight_ != height) {
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = width;
    desc.Height = height;
    desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
    staging_.Reset();
    stagingWidth_ = 0;
    stagingHeight_ = 0;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    desc.BindFlags = desc.MiscFlags = 0;
    if (FAILED(device_->CreateTexture2D(&desc, nullptr, &staging_))) return false;
    stagingWidth_ = width;
    stagingHeight_ = height;
  }
  next.ensureSize(width, height);
  context_->CopySubresourceRegion(staging_.Get(), 0, 0, 0, 0, texture, level, nullptr);
  D3D11_MAPPED_SUBRESOURCE mapped = {};
  if (FAILED(context_->Map(staging_.Get(), 0, D3D11_MAP_READ, 0, &mapped))) return false;
  const size_t rowBytes = static_cast<size_t>(width) * 4;
  if (mapped.RowPitch == rowBytes) {
    const size_t totalBytes = rowBytes * static_cast<size_t>(height);
    if (video) {
      std::memcpy(next.bgra.data(), mapped.pData, totalBytes);
    } else {
      copyBgraOpaque(next.bgra.data(), static_cast<const uint8_t*>(mapped.pData), totalBytes);
    }
  } else {
    for (int row = 0; row < height; ++row) {
      auto* dest = next.bgra.data() + static_cast<size_t>(row) * rowBytes;
      const auto* src = static_cast<const uint8_t*>(mapped.pData) + static_cast<size_t>(row) * mapped.RowPitch;
      // NV12 conversion ignores alpha. Keep the opaque guarantee for stills.
      if (video) {
        std::memcpy(dest, src, rowBytes);
      } else {
        copyBgraOpaque(dest, src, rowBytes);
      }
    }
  }
  context_->Unmap(staging_.Get(), 0);
  return true;
}

bool DesktopCapture::copyPartial(ID3D11Texture2D* texture, int width, int height, const std::vector<RECT>& rects,
                                 Frame& next, void (*beforePartial)(void*), void* beforePartialCtx) {
  if (!staging_ || stagingWidth_ != width || stagingHeight_ != height || rects.empty()) return false;
  if (next.width != width || next.height != height ||
      next.bgra.size() != static_cast<size_t>(width) * static_cast<size_t>(height) * 4) {
    return false;
  }
  D3D11_TEXTURE2D_DESC desc;
  texture->GetDesc(&desc);
  if (desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM || desc.Width != static_cast<UINT>(width) ||
      desc.Height != static_cast<UINT>(height)) {
    return false;
  }
  for (const RECT& r : rects) {
    D3D11_BOX box{};
    box.left = static_cast<UINT>(r.left);
    box.top = static_cast<UINT>(r.top);
    box.front = 0;
    box.right = static_cast<UINT>(r.right);
    box.bottom = static_cast<UINT>(r.bottom);
    box.back = 1;
    context_->CopySubresourceRegion(staging_.Get(), 0, box.left, box.top, 0, texture, 0, &box);
  }
  D3D11_MAPPED_SUBRESOURCE mapped = {};
  if (FAILED(context_->Map(staging_.Get(), 0, D3D11_MAP_READ, 0, &mapped))) return false;
  if (beforePartial) beforePartial(beforePartialCtx);
  const size_t dstStride = static_cast<size_t>(width) * 4;
  for (const RECT& r : rects) {
    const size_t xOffset = static_cast<size_t>(r.left) * 4;
    const size_t copyBytes = static_cast<size_t>(r.right - r.left) * 4;
    for (LONG row = r.top; row < r.bottom; ++row) {
      std::memcpy(next.bgra.data() + static_cast<size_t>(row) * dstStride + xOffset,
                  static_cast<const uint8_t*>(mapped.pData) + static_cast<size_t>(row) * mapped.RowPitch + xOffset,
                  copyBytes);
    }
  }
  context_->Unmap(staging_.Get(), 0);
  return true;
}

// Use a fresh free-threaded pool on fallback. A queued frame from a
// previous request can predate an intervening action by several seconds.
bool DesktopCapture::graphicsCapture(HMONITOR monitor, int width, int height, Frame& next) {
  try {
    if (!Wgc::GraphicsCaptureSession::IsSupported()) return false;
    auto ready = std::make_shared<winrt::handle>(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    if (!*ready) return false;
    GraphicsStream stream;
    stream.open(device_.Get(), monitor, width, height, ready);
    if (WaitForSingleObject(ready->get(), 50) != WAIT_OBJECT_0) return false;
    auto frame = stream.pool.TryGetNextFrame();
    return frame && copyGraphicsFrame(frame, width, height, next, false);
  } catch (const winrt::hresult_error&) {
    return false;
  }
}

bool DesktopCapture::copyGraphicsFrame(const Wgc::Direct3D11CaptureFrame& frame, int width, int height,
                                       Frame& next, bool video) {
  CloseCapture closeFrame{frame};
  const auto size = frame.ContentSize();
  if (size.Width != width || size.Height != height) return false;
  auto access = frame.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
  ComPtr<ID3D11Texture2D> texture;
  winrt::check_hresult(access->GetInterface(IID_PPV_ARGS(&texture)));
  return copy(texture.Get(), width, height, next, video);
}

// A DXGI output can open without ever delivering a first presentation.
// Switch to a persistent frame pool rather than reading the entire display
// through BitBlt every tick. Never queue old pictures behind the encoder.
bool DesktopCapture::readGraphicsVideo(HMONITOR monitor, int width, int height, Frame& next, bool& reused) {
  try {
    if (!graphics_) {
      if (nowMs() < retryAt_) return false;
      retryAt_ = nowMs() + 10000;
      if (!Wgc::GraphicsCaptureSession::IsSupported()) return false;
      if (!device_) {
        winrt::check_hresult(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &device_, nullptr, &context_));
      }
      auto stream = std::make_unique<GraphicsStream>();
      stream->open(device_.Get(), monitor, width, height);
      graphics_ = std::move(stream);
      separatePointer_ = true;
    }
    if (!graphics_->closed->load()) {
      auto frame = graphics_->pool.TryGetNextFrame();
      if (!frame) {
        if (graphics_->hasImage) {
          reused = true;
          pointerUpdated_ = true;
          return true;
        }
        // GDI can still provide a first picture during pool startup.
        if (nowMs() - graphics_->startedAt < 500) return false;
      } else {
        // At most two buffers. Don't drain indefinitely on a 240 Hz monitor.
        if (auto newer = graphics_->pool.TryGetNextFrame()) {
          frame.Close();
          frame = std::move(newer);
        }
        if (copyGraphicsFrame(frame, width, height, next, true)) {
          graphics_->hasImage = true;
          return true;
        }
      }
    }
    std::fprintf(stderr, "physical.wgc unavailable or size changed\n");
  } catch (const winrt::hresult_error& e) {
    std::fprintf(stderr, "physical.wgc error=%lx\n", static_cast<unsigned long>(e.code().value));
  }
  graphics_.reset();
  retryAt_ = nowMs() + 10000;
  return false;
}

// The rectangles DXGI says changed since the previous AcquireNextFrame: every
// dirty rectangle and every move's destination (a move's source is unchanged).
bool DesktopCapture::frameMetadata(const DXGI_OUTDUPL_FRAME_INFO& info, std::vector<RECT>& dirty) {
  dirty.clear();
  if (!info.TotalMetadataBufferSize) return false;
  if (metaBuffer_.size() < info.TotalMetadataBufferSize) {
    metaBuffer_.resize(info.TotalMetadataBufferSize);
  }
  UINT moveBytes = 0, dirtyBytes = 0;
  if (FAILED(duplication_->GetFrameMoveRects(info.TotalMetadataBufferSize,
                                             reinterpret_cast<DXGI_OUTDUPL_MOVE_RECT*>(metaBuffer_.data()),
                                             &moveBytes))) {
    return false;
  }
  const auto* moves = reinterpret_cast<const DXGI_OUTDUPL_MOVE_RECT*>(metaBuffer_.data());
  for (UINT i = 0; i < moveBytes / sizeof(DXGI_OUTDUPL_MOVE_RECT); ++i) dirty.push_back(moves[i].DestinationRect);
  // Dirty rectangles follow the moves in the same buffer, RECT-aligned.
  const UINT offset = (moveBytes + alignof(RECT) - 1) / alignof(RECT) * alignof(RECT);
  if (offset > info.TotalMetadataBufferSize ||
      FAILED(duplication_->GetFrameDirtyRects(info.TotalMetadataBufferSize - offset,
                                              reinterpret_cast<RECT*>(metaBuffer_.data() + offset), &dirtyBytes))) {
    dirty.clear();
    return false;
  }
  const auto* rects = reinterpret_cast<const RECT*>(metaBuffer_.data() + offset);
  dirty.insert(dirty.end(), rects, rects + dirtyBytes / sizeof(RECT));
  return true;
}

void DesktopCapture::prepare(HMONITOR monitor, bool video) {
  const bool half = allowHalfSize;
  *this = {};
  allowHalfSize = half;
  const auto start = nowMs();
  if (!init(monitor, video) && !video) retryAt_ = nowMs() + 10'000;
  if (video) std::fprintf(stderr, "physical.dxgi initMs=%lld\n", static_cast<long long>(nowMs() - start));
}

bool DesktopCapture::read(HMONITOR monitor, int width, int height, Frame& next, bool& reused, Json* metrics,
                          std::vector<RECT>& dirty, bool& dirtyValid, bool video, bool canPartialUpdate,
                          void (*beforePartial)(void*), void* beforePartialCtx) {
  dirtyValid = false;
  pointerUpdated_ = false;
  pointerShapeUpdated_ = false;
  if (monitor != monitor_ || (!duplication_ && !graphics_ && nowMs() >= retryAt_)) {
    prepare(monitor, video);
  }
  if (duplication_) {
    DXGI_OUTDUPL_FRAME_INFO info = {};
    ComPtr<IDXGIResource> resource;
    const UINT timeoutMs = (haveFrame_ || (video && coldPolls_)) ? 0u : 16u;
    HRESULT hr = duplication_->AcquireNextFrame(timeoutMs, &info, &resource);
    if (hr == DXGI_ERROR_WAIT_TIMEOUT && haveFrame_) {
      reused = true;
      return true;
    }
    const bool pointerOnly = SUCCEEDED(hr) && !info.LastPresentTime.QuadPart;
    if (video && !haveFrame_ && (hr == DXGI_ERROR_WAIT_TIMEOUT || pointerOnly)) {
      if (pointerOnly) duplication_->ReleaseFrame();
      if (++coldPolls_ < 3) return false;
      std::fprintf(stderr, "physical.dxgi no_initial_image polls=%u pointerOnly=%d\n", coldPolls_, int(pointerOnly));
    } else if (SUCCEEDED(hr)) {
      struct Release {
        IDXGIOutputDuplication* output;
        ~Release() { output->ReleaseFrame(); }
      } release{duplication_.Get()};
      // Mouse state is only valid on pointer updates. An embedded pointer
      // must not be painted a second time on a composited desktop.
      pointerUpdated_ = info.LastMouseUpdateTime.QuadPart != 0;
      pointerShapeUpdated_ = info.PointerShapeBufferSize > 0;
      if (pointerUpdated_) separatePointer_ = info.PointerPosition.Visible != FALSE;
      // DXGI also wakes for hardware cursor motion alone.
      if (pointerOnly && haveFrame_) {
        reused = true;
        return true;
      }
      ComPtr<ID3D11Texture2D> texture;
      if (info.LastPresentTime.QuadPart && SUCCEEDED(resource.As(&texture))) {
        bool copied = false;
        // For live video, when the caller retains the previous frame buffer,
        // copy only DXGI's dirty/move regions whenever they cover <= 50% of the display.
        if (video && canPartialUpdate && haveFrame_ && staging_ && stagingWidth_ == width && stagingHeight_ == height &&
            next.width == width && next.height == height &&
            next.bgra.size() == static_cast<size_t>(width) * static_cast<size_t>(height) * 4 &&
            frameMetadata(info, dirty) && !dirty.empty()) {
          partialRects_.clear();
          int64_t totalPixels = 0;
          RECT bounds{static_cast<LONG>(width), static_cast<LONG>(height), 0, 0};
          for (const RECT& raw : dirty) {
            const LONG l = std::max<LONG>(0, raw.left);
            const LONG t = std::max<LONG>(0, raw.top);
            const LONG r = std::min<LONG>(static_cast<LONG>(width), raw.right);
            const LONG b = std::min<LONG>(static_cast<LONG>(height), raw.bottom);
            if (l >= r || t >= b) continue;
            partialRects_.push_back(RECT{l, t, r, b});
            totalPixels += static_cast<int64_t>(r - l) * static_cast<int64_t>(b - t);
            bounds.left = std::min(bounds.left, l);
            bounds.top = std::min(bounds.top, t);
            bounds.right = std::max(bounds.right, r);
            bounds.bottom = std::max(bounds.bottom, b);
          }
          const int64_t fullPixels = static_cast<int64_t>(width) * static_cast<int64_t>(height);
          const bool useBoxes = !partialRects_.empty() && partialRects_.size() <= kMaxPartialCopyRects &&
                                totalPixels <= fullPixels / 2;
          if (useBoxes) {
            copied = copyPartial(texture.Get(), width, height, partialRects_, next, beforePartial, beforePartialCtx);
          } else if (partialRects_.size() > kMaxPartialCopyRects && bounds.left < bounds.right &&
                     bounds.top < bounds.bottom) {
            const int64_t unionPixels =
                static_cast<int64_t>(bounds.right - bounds.left) * static_cast<int64_t>(bounds.bottom - bounds.top);
            if (unionPixels <= fullPixels / 2) {
              partialRects_.assign(1, bounds);
              copied = copyPartial(texture.Get(), width, height, partialRects_, next, beforePartial, beforePartialCtx);
            }
          }
        }
        if (!copied) {
          copied = copy(texture.Get(), width, height, next, video);
        }
        if (copied) {
          // The first frame after (re)initialising has nothing to compare to.
          dirtyValid = !video && haveFrame_ && frameMetadata(info, dirty);
          haveFrame_ = true;
          return true;
        }
      }
    }
    if (video && coldPolls_ < 3) std::fprintf(stderr, "physical.dxgi acquire=%lx\n", static_cast<unsigned long>(hr));
    duplication_.Reset();
    staging_.Reset();
    stagingWidth_ = 0;
    stagingHeight_ = 0;
    haveFrame_ = false;
    coldPolls_ = 0;
    retryAt_ = video ? 0 : nowMs() + 10'000;
  }
  if (video) return readGraphicsVideo(monitor, width, height, next, reused);
  if (metrics) (*metrics)["fallbackReason"] = "dxgi_unavailable";
  if (device_ && graphicsCapture(monitor, width, height, next)) {
    if (metrics) (*metrics)["captureBackend"] = "wgc";
    return true;
  }
  // Avoid paying device setup and a cold frame timeout for every RDP
  // request. Try again after the cooldown, including after device loss.
  staging_.Reset();
  stagingWidth_ = 0;
  stagingHeight_ = 0;
  context_.Reset();
  device_.Reset();
  if (metrics) (*metrics)["fallbackReason"] = "gpu_unavailable";
  return false;
}

MonitorVideo::MonitorVideo() = default;
MonitorVideo::~MonitorVideo() = default;

const char* MonitorVideo::backendName() const {
  if (!gpu) return "gdi";
  return desktop->graphicsStreaming() ? "wgc" : "dxgi";
}

const Frame* MonitorVideo::read(HMONITOR monitor, const RECT& area, bool cursor, std::string& error) {
  MONITORINFO info = {sizeof(info)};
  if (!monitor || !GetMonitorInfoW(monitor, &info) || !EqualRect(&area, &info.rcMonitor)) {
    error = "Selected monitor changed";
    return nullptr;
  }
  // Driver initialization can take a second. Keep the same monitor live via
  // GDI until DXGI is ready. The task owns its device, never borrows the
  // session or reads frames, and is joined by the future on early stop.
  if (!desktop && !warmup.valid()) {
    try {
      warmup = std::async(std::launch::async, [monitor] {
        auto capture = std::make_unique<DesktopCapture>();
        capture->prepare(monitor, true);
        return capture;
      });
    } catch (const std::system_error&) {
      desktop = std::make_unique<DesktopCapture>();  // Read will initialize synchronously.
    }
  }
  if (warmup.valid()) {
    if (warmup.wait_for(std::chrono::milliseconds(frame.empty() ? 16 : 0)) != std::future_status::ready) {
      gpu = false;
      unchanged = false;
      previousCursor = cursor;
      previousSeparatePointer = false;
      underCursor.bgra.clear();
      lastCursorInside = false;
      return captureGdi(area, cursor, error) ? &frame : nullptr;
    }
    desktop = warmup.get();
  }
  bool reused = false, valid = false;
  const bool wasGpu = gpu;
  auto restoreCursorBeforePartial = [](void* ctx) {
    static_cast<MonitorVideo*>(ctx)->restoreUnderCursor();
  };
  desktop->allowHalfSize = allowHalfSize;
  gpu = desktop->read(monitor, area.right - area.left, area.bottom - area.top, frame, reused, nullptr, dirtyScratch,
                      valid, true, wasGpu, restoreCursorBeforePartial, this);
  const bool shapeChanged = gpu && desktop->pointerShapeUpdated();
  const bool separate = gpu && desktop->separatePointer();
  const bool cursorChanged =
      cursor != previousCursor ||
      (cursor && separate != previousSeparatePointer) ||
      (cursor && separate && desktop->pointerUpdated() && !cursorUnchangedFor(area, shapeChanged));
  unchanged = wasGpu && gpu && reused && !cursorChanged;
  previousCursor = cursor;
  previousSeparatePointer = separate;
  if (unchanged) return &frame;
  // Restore just the old cursor rectangle on mouse-only updates. A new full
  // texture already replaced all pixels, and partial updates restored it first.
  if (gpu && reused) restoreUnderCursor();
  else {
    underCursor.bgra.clear();
    lastCursorInside = false;
  }
  if (!gpu) return captureGdi(area, cursor, error) ? &frame : nullptr;
  if (cursor && separate) drawCursor(area, shapeChanged);
  return &frame;
}

bool StillCapture::screen(const RECT& area, bool cursor, bool& reused, Json& metrics, std::string& error) {
  nextDirtyValid = false;
  HMONITOR monitor = MonitorFromRect(&area, MONITOR_DEFAULTTONULL);
  MONITORINFO info = {sizeof(info)};
  if (!cursor && monitor && GetMonitorInfoW(monitor, &info) && EqualRect(&area, &info.rcMonitor)) {
    if (!desktop) desktop = std::make_unique<DesktopCapture>();
    metrics["captureBackend"] = "dxgi";
    if (desktop->read(monitor, area.right - area.left, area.bottom - area.top, next, reused, &metrics, nextDirty,
                      nextDirtyValid)) {
      return true;
    }
  } else {
    desktop.reset();
    metrics["fallbackReason"] = cursor ? "cursor" : "geometry";
  }
  metrics["captureBackend"] = "gdi";
  return captureScreenRect(area, next, cursor, &error);
}

}  // namespace ade
