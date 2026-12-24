#pragma once

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <thread>

namespace ade {

// System playback only. Never opens an input device. Owned by one physical
// display session, independent of its video encoder and frame pacing.
class PhysicalAudio {
 public:
  using Deliver = std::function<void(const uint8_t*, size_t)>;
  ~PhysicalAudio() { stop(); }
  static bool available();
  bool start(Deliver deliver);
  void stop();
  bool running() const { return running_.load(); }

 private:
  std::thread worker_;
  std::atomic<bool> running_{false};
};

}  // namespace ade
