#include "capture.h"

#include <d3d11.h>
#include <dxgi1_2.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <wrl/client.h>

#include <chrono>
#include <cstring>
#include <cstdio>

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "windowsapp.lib")

namespace ade {
using Microsoft::WRL::ComPtr;

namespace {
// WinRT capture resources can outlive our last interface reference. Close
// explicitly, including on a failed StartCapture or a lost GPU surface.
struct CloseCapture {
  winrt::Windows::Foundation::IClosable resource;
  ~CloseCapture() {
    try { resource.Close(); } catch (const winrt::hresult_error&) {}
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
  bool read(HMONITOR monitor, int width, int height, Frame& next, bool& reused, Json& metrics,
            std::vector<RECT>& dirty, bool& dirtyValid, bool video = false);
  void prepare(HMONITOR monitor, bool video);
  bool separatePointer() const { return separatePointer_; }
  bool pointerUpdated() const { return pointerUpdated_; }

 private:
  bool init(HMONITOR monitor, bool video);
  bool copy(ID3D11Texture2D* texture, int width, int height, Frame& next, bool video = false);
  bool graphicsCapture(HMONITOR monitor, int width, int height, Frame& next);
  bool frameMetadata(const DXGI_OUTDUPL_FRAME_INFO& info, std::vector<RECT>& dirty);

  ComPtr<ID3D11Device> device_;
  ComPtr<ID3D11DeviceContext> context_;
  ComPtr<ID3D11Texture2D> staging_;
  ComPtr<IDXGIOutputDuplication> duplication_;
  HMONITOR monitor_ = nullptr;
  int64_t retryAt_ = 0;
  bool haveFrame_ = false;
  bool separatePointer_ = true;
  bool pointerUpdated_ = false;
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
  if (!staging_) {
    desc.Usage = D3D11_USAGE_STAGING;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    desc.BindFlags = desc.MiscFlags = 0;
    if (FAILED(device_->CreateTexture2D(&desc, nullptr, &staging_))) return false;
  }
  if (next.width != width || next.height != height || next.bgra.size() != static_cast<size_t>(width) * height * 4) {
    next.resize(width, height);
  }
  context_->CopyResource(staging_.Get(), texture);
  D3D11_MAPPED_SUBRESOURCE mapped = {};
  if (FAILED(context_->Map(staging_.Get(), 0, D3D11_MAP_READ, 0, &mapped))) return false;
  for (int row = 0; row < height; ++row) {
    auto* dest = next.bgra.data() + static_cast<size_t>(row) * width * 4;
    std::memcpy(dest, static_cast<const uint8_t*>(mapped.pData) + static_cast<size_t>(row) * mapped.RowPitch, width * 4);
    // NV12 conversion ignores alpha. Keep the opaque guarantee for stills.
    if (!video) {
      for (int x = 3; x < width * 4; x += 4) dest[x] = 255;
    }
  }
  context_->Unmap(staging_.Get(), 0);
  return true;
}

// Use a fresh free-threaded pool on fallback. A queued frame from a
// previous request can predate an intervening action by several seconds.
bool DesktopCapture::graphicsCapture(HMONITOR monitor, int width, int height, Frame& next) {
  namespace GraphicsDX = winrt::Windows::Graphics::DirectX;
  using namespace winrt::Windows::Graphics::Capture;
  try {
    if (!GraphicsCaptureSession::IsSupported()) return false;
    auto factory = winrt::get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
    GraphicsCaptureItem item{nullptr};
    winrt::check_hresult(factory->CreateForMonitor(monitor, winrt::guid_of<GraphicsCaptureItem>(), winrt::put_abi(item)));
    ComPtr<IDXGIDevice> dxgi;
    winrt::check_hresult(device_.As(&dxgi));
    winrt::com_ptr<IInspectable> inspectable;
    winrt::check_hresult(CreateDirect3D11DeviceFromDXGIDevice(dxgi.Get(), inspectable.put()));
    auto pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        inspectable.as<GraphicsDX::Direct3D11::IDirect3DDevice>(), GraphicsDX::DirectXPixelFormat::B8G8R8A8UIntNormalized,
        1, {width, height});
    CloseCapture closePool{pool};
    auto session = pool.CreateCaptureSession(item);
    CloseCapture closeSession{session};
    session.IsCursorCaptureEnabled(false);
    auto ready = std::make_shared<winrt::handle>(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    if (!*ready) return false;
    pool.FrameArrived([ready](auto&&, auto&&) { SetEvent(ready->get()); });
    session.StartCapture();
    if (WaitForSingleObject(ready->get(), 50) != WAIT_OBJECT_0) return false;
    auto frame = pool.TryGetNextFrame();
    if (!frame) return false;
    CloseCapture closeFrame{frame};
    auto size = frame.ContentSize();
    auto access = frame.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
    ComPtr<ID3D11Texture2D> texture;
    return size.Width == width && size.Height == height && SUCCEEDED(access->GetInterface(IID_PPV_ARGS(&texture))) &&
           copy(texture.Get(), width, height, next);
  } catch (const winrt::hresult_error&) {
    return false;
  }
}

// The rectangles DXGI says changed since the previous AcquireNextFrame: every
// dirty rectangle and every move's destination (a move's source is unchanged).
bool DesktopCapture::frameMetadata(const DXGI_OUTDUPL_FRAME_INFO& info, std::vector<RECT>& dirty) {
  dirty.clear();
  if (!info.TotalMetadataBufferSize) return false;
  std::vector<uint8_t> buffer(info.TotalMetadataBufferSize);
  UINT moveBytes = 0, dirtyBytes = 0;
  if (FAILED(duplication_->GetFrameMoveRects(info.TotalMetadataBufferSize,
                                             reinterpret_cast<DXGI_OUTDUPL_MOVE_RECT*>(buffer.data()), &moveBytes))) {
    return false;
  }
  const auto* moves = reinterpret_cast<const DXGI_OUTDUPL_MOVE_RECT*>(buffer.data());
  for (UINT i = 0; i < moveBytes / sizeof(DXGI_OUTDUPL_MOVE_RECT); ++i) dirty.push_back(moves[i].DestinationRect);
  // Dirty rectangles follow the moves in the same buffer, RECT-aligned.
  const UINT offset = (moveBytes + alignof(RECT) - 1) / alignof(RECT) * alignof(RECT);
  if (offset > info.TotalMetadataBufferSize ||
      FAILED(duplication_->GetFrameDirtyRects(info.TotalMetadataBufferSize - offset,
                                              reinterpret_cast<RECT*>(buffer.data() + offset), &dirtyBytes))) {
    dirty.clear();
    return false;
  }
  const auto* rects = reinterpret_cast<const RECT*>(buffer.data() + offset);
  dirty.insert(dirty.end(), rects, rects + dirtyBytes / sizeof(RECT));
  return true;
}

void DesktopCapture::prepare(HMONITOR monitor, bool video) {
  *this = {};
  const auto start = nowMs();
  if (!init(monitor, video)) retryAt_ = nowMs() + 10'000;
  if (video) std::fprintf(stderr, "physical.dxgi initMs=%lld\n", static_cast<long long>(nowMs() - start));
}

bool DesktopCapture::read(HMONITOR monitor, int width, int height, Frame& next, bool& reused, Json& metrics,
                          std::vector<RECT>& dirty, bool& dirtyValid, bool video) {
  dirtyValid = false;
  pointerUpdated_ = false;
  if (monitor != monitor_ || (!duplication_ && nowMs() >= retryAt_)) {
    prepare(monitor, video);
  }
  if (duplication_) {
    DXGI_OUTDUPL_FRAME_INFO info = {};
    ComPtr<IDXGIResource> resource;
    HRESULT hr = duplication_->AcquireNextFrame(haveFrame_ ? 0 : 16, &info, &resource);
    if (hr == DXGI_ERROR_WAIT_TIMEOUT && haveFrame_) {
      reused = true;
      return true;
    }
    // A cold output may need more than a single refresh to deliver its
    // first texture. Use GDI for this tick without losing the duplication.
    if (video && hr == DXGI_ERROR_WAIT_TIMEOUT) return false;
    if (SUCCEEDED(hr)) {
      struct Release {
        IDXGIOutputDuplication* output;
        ~Release() { output->ReleaseFrame(); }
      } release{duplication_.Get()};
      // Mouse state is only valid on pointer updates. An embedded pointer
      // must not be painted a second time on a composited desktop.
      pointerUpdated_ = info.LastMouseUpdateTime.QuadPart != 0;
      if (pointerUpdated_) separatePointer_ = info.PointerPosition.Visible != FALSE;
      // DXGI also wakes for hardware cursor motion alone.
      if (!info.LastPresentTime.QuadPart && (video || haveFrame_)) {
        if (!haveFrame_) return false;
        reused = true;
        return true;
      }
      ComPtr<ID3D11Texture2D> texture;
      if (info.LastPresentTime.QuadPart && SUCCEEDED(resource.As(&texture)) &&
          copy(texture.Get(), width, height, next, video)) {
        // The first frame after (re)initialising has nothing to compare to.
        dirtyValid = !video && haveFrame_ && frameMetadata(info, dirty);
        haveFrame_ = true;
        return true;
      }
    }
    if (video) std::fprintf(stderr, "physical.dxgi acquire=%lx\n", hr);
    duplication_.Reset();
    staging_.Reset();
    haveFrame_ = false;
    retryAt_ = nowMs() + 10'000;
  }
  // Never spin up a fresh WinRT capture session for every video tick.
  if (video) return false;
  metrics["fallbackReason"] = "dxgi_unavailable";
  if (device_ && graphicsCapture(monitor, width, height, next)) {
    metrics["captureBackend"] = "wgc";
    return true;
  }
  // Avoid paying device setup and a cold frame timeout for every RDP
  // request. Try again after the cooldown, including after device loss.
  staging_.Reset();
  context_.Reset();
  device_.Reset();
  metrics["fallbackReason"] = "gpu_unavailable";
  return false;
}

MonitorVideo::MonitorVideo() = default;
MonitorVideo::~MonitorVideo() = default;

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
    if (warmup.wait_for(std::chrono::seconds(0)) != std::future_status::ready) {
      return captureScreenRect(area, frame, cursor, &error) ? &frame : nullptr;
    }
    desktop = warmup.get();
  }
  Json metrics = Json::object();
  std::vector<RECT> dirty;
  bool reused = false, valid = false;
  const bool wasGpu = gpu;
  gpu = desktop->read(monitor, area.right - area.left, area.bottom - area.top,
                      frame, reused, metrics, dirty, valid, true);
  unchanged = wasGpu && gpu && reused && cursor == previousCursor && (!cursor || !desktop->pointerUpdated());
  previousCursor = cursor;
  if (unchanged) return &frame;
  // Restore just the old cursor rectangle on mouse-only updates. A new
  // texture already replaced all pixels, including the previous pointer.
  if (gpu && reused && !underCursor.empty()) blit(underCursor, frame, cursorOrigin.x, cursorOrigin.y);
  underCursor.bgra.clear();
  if (!gpu) return captureScreenRect(area, frame, cursor, &error) ? &frame : nullptr;
  if (cursor && desktop->separatePointer()) drawCursor(area);
  return &frame;
}

bool StillCapture::screen(const RECT& area, bool cursor, bool& reused, Json& metrics, std::string& error) {
  nextDirtyValid = false;
  HMONITOR monitor = MonitorFromRect(&area, MONITOR_DEFAULTTONULL);
  MONITORINFO info = {sizeof(info)};
  if (!cursor && monitor && GetMonitorInfoW(monitor, &info) && EqualRect(&area, &info.rcMonitor)) {
    if (!desktop) desktop = std::make_unique<DesktopCapture>();
    metrics["captureBackend"] = "dxgi";
    if (desktop->read(monitor, area.right - area.left, area.bottom - area.top, next, reused, metrics, nextDirty,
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
