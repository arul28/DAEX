import Foundation

/// At most one roster-driven Hub rebuild per `interval`: a request with none
/// in the window runs at once, later ones coalesce into a single trailing
/// rebuild at the window's end. A reference, so stamping it never re-renders
/// the Hub.
@MainActor
final class HubRosterRebuildThrottle {
  static let interval: TimeInterval = 0.25

  private var window = HubRebuildWindow(interval: HubRosterRebuildThrottle.interval)
  private var trailing: Task<Void, Never>?

  func request(_ rebuild: @escaping @MainActor () -> Void) {
    switch window.request(now: ProcessInfo.processInfo.systemUptime) {
    case .runNow:
      rebuild()
    case .runAfter(let delay):
      trailing = Task { @MainActor [weak self] in
        try? await Task.sleep(for: .seconds(delay))
        guard !Task.isCancelled, self?.trailing != nil else { return }
        self?.trailing = nil
        rebuild()
      }
    case .coalesced:
      break
    }
  }

  /// Drops a pending trailing rebuild: the Hub left the screen, and its
  /// tasks rebuild again when it returns.
  func cancel() {
    trailing?.cancel()
    trailing = nil
    window.dropTrailing()
  }

  /// A rebuild ran (throttled or not): it starts the window and replaces any
  /// trailing one.
  func didRebuild() {
    trailing?.cancel()
    trailing = nil
    window.ran(now: ProcessInfo.processInfo.systemUptime)
  }
}

/// The decision half of `HubRosterRebuildThrottle`, on plain times.
struct HubRebuildWindow {
  enum Action: Equatable {
    case runNow
    case runAfter(TimeInterval)
    /// A trailing rebuild is already due and covers this request.
    case coalesced
  }

  let interval: TimeInterval
  private(set) var lastRunAt: TimeInterval?
  private(set) var trailingDue = false

  init(interval: TimeInterval) {
    self.interval = interval
  }

  mutating func request(now: TimeInterval) -> Action {
    if trailingDue { return .coalesced }
    guard let lastRunAt, now - lastRunAt < interval else { return .runNow }
    trailingDue = true
    return .runAfter(interval - (now - lastRunAt))
  }

  mutating func dropTrailing() {
    trailingDue = false
  }

  mutating func ran(now: TimeInterval) {
    lastRunAt = now
    trailingDue = false
  }
}
