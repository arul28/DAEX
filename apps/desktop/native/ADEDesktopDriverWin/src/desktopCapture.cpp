#include "capture.h"

#include <d3d11.h>
#include <dxgi1_2.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <wrl/client.h>

#include <cstring>

#pragma comment(lib, "d3d11.lib")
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

// The private child owns a single output. Never crop a real monitor for a
// shared seat, or return one output as though it were the virtual desktop.
class DesktopCapture {
 public:
  // `dirty`/`dirtyValid`: DXGI's dirty and move-destination rectangles for
  // `next`, against the previous duplicated frame. Invalid on the first frame
  // after (re)initialising and on every fallback.
  bool read(HMONITOR monitor, int width, int height, Frame& next, bool& reused, Json& metrics,
            std::vector<RECT>& dirty, bool& dirtyValid);

 private:
  bool init(HMONITOR monitor);
  bool copy(ID3D11Texture2D* texture, int width, int height, Frame& next);
  bool graphicsCapture(HMONITOR monitor, int width, int height, Frame& next);
  bool frameMetadata(const DXGI_OUTDUPL_FRAME_INFO& info, std::vector<RECT>& dirty);

  ComPtr<ID3D11Device> device_;
  ComPtr<ID3D11DeviceContext> context_;
  ComPtr<ID3D11Texture2D> staging_;
  ComPtr<IDXGIOutputDuplication> duplication_;
  HMONITOR monitor_ = nullptr;
  int64_t retryAt_ = 0;
  bool haveFrame_ = false;
};

StillCapture::StillCapture() = default;
StillCapture::~StillCapture() = default;
void StillCapture::resetDesktop() {
  desktop.reset();
  nextDirtyValid = false;
}

bool DesktopCapture::init(HMONITOR monitor) {
  monitor_ = monitor;
  if (FAILED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                               nullptr, 0, D3D11_SDK_VERSION, &device_, nullptr, &context_))) return false;
  ComPtr<IDXGIDevice> dxgi;
  ComPtr<IDXGIAdapter> adapter;
  ComPtr<IDXGIOutput> output;
  ComPtr<IDXGIOutput1> output1;
  DXGI_OUTPUT_DESC desc = {};
  return SUCCEEDED(device_.As(&dxgi)) && SUCCEEDED(dxgi->GetAdapter(&adapter)) &&
         SUCCEEDED(adapter->EnumOutputs(0, &output)) && SUCCEEDED(output->GetDesc(&desc)) &&
         desc.Monitor == monitor && desc.Rotation == DXGI_MODE_ROTATION_IDENTITY &&
         SUCCEEDED(output.As(&output1)) && SUCCEEDED(output1->DuplicateOutput(device_.Get(), &duplication_));
}

bool DesktopCapture::copy(ID3D11Texture2D* texture, int width, int height, Frame& next) {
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
  next.resize(width, height);
  context_->CopyResource(staging_.Get(), texture);
  D3D11_MAPPED_SUBRESOURCE mapped = {};
  if (FAILED(context_->Map(staging_.Get(), 0, D3D11_MAP_READ, 0, &mapped))) return false;
  for (int row = 0; row < height; ++row) {
    auto* dest = next.bgra.data() + static_cast<size_t>(row) * width * 4;
    std::memcpy(dest, static_cast<const uint8_t*>(mapped.pData) + static_cast<size_t>(row) * mapped.RowPitch, width * 4);
    for (int x = 3; x < width * 4; x += 4) dest[x] = 255;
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

bool DesktopCapture::read(HMONITOR monitor, int width, int height, Frame& next, bool& reused, Json& metrics,
                          std::vector<RECT>& dirty, bool& dirtyValid) {
  dirtyValid = false;
  if (monitor != monitor_ || (!duplication_ && nowMs() >= retryAt_)) {
    *this = {};
    if (!init(monitor)) retryAt_ = nowMs() + 10'000;
  }
  if (duplication_) {
    DXGI_OUTDUPL_FRAME_INFO info = {};
    ComPtr<IDXGIResource> resource;
    HRESULT hr = duplication_->AcquireNextFrame(haveFrame_ ? 0 : 16, &info, &resource);
    if (hr == DXGI_ERROR_WAIT_TIMEOUT && haveFrame_) {
      reused = true;
      return true;
    }
    if (SUCCEEDED(hr)) {
      struct Release {
        IDXGIOutputDuplication* output;
        ~Release() { output->ReleaseFrame(); }
      } release{duplication_.Get()};
      // DXGI also wakes for hardware cursor motion alone.
      if (!info.LastPresentTime.QuadPart && haveFrame_) {
        reused = true;
        return true;
      }
      ComPtr<ID3D11Texture2D> texture;
      if (info.LastPresentTime.QuadPart && SUCCEEDED(resource.As(&texture)) &&
          copy(texture.Get(), width, height, next)) {
        // The first frame after (re)initialising has nothing to compare to.
        dirtyValid = haveFrame_ && frameMetadata(info, dirty);
        haveFrame_ = true;
        return true;
      }
    }
    duplication_.Reset();
    staging_.Reset();
    haveFrame_ = false;
    retryAt_ = nowMs() + 10'000;
  }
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
