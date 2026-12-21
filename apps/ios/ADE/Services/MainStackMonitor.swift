import Darwin
import Foundation

/// How much of the main thread's stack this run has used.
///
/// iOS gives the main thread 1008 KB and ends the app when it is passed. A
/// large SwiftUI view gets closer with every modifier it gains, and nothing
/// shows it before a phone crashes: the simulator's main thread has 8 MB
/// (Sentry ADE-IOS-3W, a chat that needed 1042 KB). So
/// `scripts/ci/ios-main-stack.sh` fails a build whose screens come close, and
/// a phone that comes close says so while it still works.
enum MainStackMonitor {
  /// About 80% of a phone's main-thread stack.
  static let nearLimitBytes = 800 * 1024

  private struct MainStackNearLimitError: Error {}

  @MainActor private static var didReport = false

  /// Looks once the screen that just appeared has been laid out. Cheap enough
  /// for every screen change: one call that reads 63 page flags.
  static func checkSoon() {
    DispatchQueue.main.async {
      MainActor.assumeIsolated { reportIfNearLimit() }
    }
  }

  /// One report per launch. The event's `screen` tag names the screen.
  @MainActor
  private static func reportIfNearLimit() {
    guard !didReport, let peak = peakBytes(), peak > nearLimitBytes else { return }
    didReport = true
    CrashReporting.capture(MainStackNearLimitError(), context: [
      "area": "main_stack",
      "peak_kb": String(peak / 1024),
    ])
  }

  /// The deepest the main thread's stack has been, in whole pages. The stack
  /// grows down, and a page gets memory only once it is touched, so the lowest
  /// page that has some marks the peak. Nil when every page has memory: then
  /// the flags say nothing.
  @MainActor
  static func peakBytes() -> Int? {
    let thread = pthread_self()
    let size = pthread_get_stacksize_np(thread)
    let page = Int(getpagesize())
    let bottom = pthread_get_stackaddr_np(thread) - size
    var pages = [CChar](repeating: 0, count: size / page)
    guard mincore(bottom, size, &pages) == 0,
          let lowest = pages.firstIndex(where: { Int32($0) & (MINCORE_INCORE | MINCORE_PAGED_OUT) != 0 }),
          lowest > 0 else { return nil }
    return size - lowest * page
  }

  #if DEBUG
  /// For `scripts/ci/ios-main-stack.sh`, which opens fixture screens with
  /// `-adeReportStack` and reads the last line.
  static func printPeakIfAsked() {
    guard ProcessInfo.processInfo.arguments.contains("-adeReportStack") else { return }
    Task { @MainActor in
      while true {
        print("ADE_MAIN_STACK_KB=\((peakBytes() ?? 0) / 1024)")
        fflush(stdout)
        try? await Task.sleep(for: .seconds(1))
      }
    }
  }
  #endif
}
