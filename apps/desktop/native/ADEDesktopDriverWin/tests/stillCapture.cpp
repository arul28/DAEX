// From a clean scratch directory under ADEDesktopDriverWin in an x64 MSVC prompt:
// cl /std:c++20 /EHsc /DUNICODE /D_UNICODE ..\tests\stillCapture.cpp ..\src\tileGrid.cpp ..\src\capture.cpp ..\src\desktopCapture.cpp ..\src\common.cpp ..\src\json.cpp /link user32.lib gdi32.lib ole32.lib shell32.lib windowscodecs.lib uuid.lib
// Run stillCapture.exe. No desktop, window or input access is required.
#include "../src/capture.h"

#include <objbase.h>
#include <algorithm>
#undef NDEBUG
#include <cassert>
#include <filesystem>
#include <fstream>
#include <iterator>

using namespace ade;

static std::string bytes(const std::filesystem::path& path) {
  std::ifstream stream(path, std::ios::binary);
  assert(stream);
  return {std::istreambuf_iterator<char>(stream), {}};
}

int main() {
  HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  assert(SUCCEEDED(hr));
  {
    StillCapture ring;
    std::string error;
    Json first, same, changed, switched, retry;
    const auto dir = std::filesystem::path(L"capture-test-" + std::to_wstring(GetCurrentProcessId()));
    bool created = std::filesystem::create_directory(dir);
    assert(created);
    const auto a = dir / "a.png", b = dir / "b.png";
    ring.next.resize(65, 33);
    std::fill(ring.next.bgra.begin(), ring.next.bgra.end(), 255);
    assert(ring.save(nullptr, false, a, first, error));
    const auto original = bytes(a);
    assert(first["frameChanged"].asBool() && original.size() > 8);
    ring.next = ring.latest;
    assert(ring.save(nullptr, false, b, same, error));
    assert(same["unchanged"].asBool() && same["frameHash"].str() == first["frameHash"].str());
    assert(bytes(b) == original);

    // One pixel outside the recording idle sampler must invalidate the PNG.
    ring.next.bgra[4] = 0;
    assert(ring.save(nullptr, false, a, changed, error));
    assert(changed["frameChanged"].asBool() && changed["frameHash"].str() != first["frameHash"].str());
    assert(bytes(a) != original && bytes(b) == original);

    ring.next = ring.latest;
    assert(ring.save(HWND_MESSAGE, false, b, switched, error));
    assert(switched["frameChanged"].asBool() && bytes(a) == bytes(b));
    ring.next.bgra[4] = 255;
    assert(!ring.save(HWND_MESSAGE, false, dir, retry, error));
    ring.next = ring.latest;
    assert(ring.save(HWND_MESSAGE, false, b, retry, error));
    assert(bytes(b) == original && bytes(a) != original);
    std::filesystem::remove(a);
    std::filesystem::remove(b);
    std::filesystem::remove(dir);
  }
  CoUninitialize();
}
