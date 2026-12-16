import Foundation

/// Serializes the actions of one viewer. A cancelled call may still finish
/// on the host, but its response cannot affect the next control session.
///
/// The backlog is bounded by count and by age. Input that waited past either
/// limit no longer matches what the person sees, so the whole unsent backlog
/// is dropped at once and `onOverflow` reports how much. Single keys or taps
/// are never picked out of the middle of the sequence; the call already in
/// flight finishes, and input after the drop starts a fresh backlog in order.
@MainActor
final class LiveInputQueue<Event> {
  /// Unsent actions past this many are too far behind the finger.
  static var maxBacklog: Int { 48 }
  /// An unsent action older than this is stale.
  static var maxAge: TimeInterval { 3 }

  private var events: [(event: Event, queuedAt: TimeInterval)] = []
  private var draining = false
  private var generation = 0

  /// A call is in flight or actions are waiting.
  var isBusy: Bool { draining || !events.isEmpty }

  func cancelAll() {
    generation += 1
    events.removeAll()
    draining = false
  }

  func enqueue(
    _ event: Event,
    replacesPrevious: Bool = false,
    merge: (Event, Event) -> Event?,
    send: @escaping @MainActor (Event) async throws -> Void,
    onFailure: @escaping @MainActor (Error) -> Void,
    onOverflow: @escaping @MainActor (_ dropped: Int) -> Void
  ) {
    let now = ProcessInfo.processInfo.systemUptime
    if let last = events.last, let combined = merge(last.event, event) {
      // An absolute pointer update replaces its predecessor. Accumulated
      // scroll and text still include their oldest part.
      events[events.count - 1] = (combined, replacesPrevious ? now : last.queuedAt)
    } else {
      events.append((event, now))
    }
    if events.count > Self.maxBacklog || isStale(now: now) {
      dropBacklog(onOverflow)
      return
    }
    guard !draining else { return }
    draining = true
    let token = generation
    Task { @MainActor in
      while generation == token, !events.isEmpty {
        if isStale(now: ProcessInfo.processInfo.systemUptime) {
          dropBacklog(onOverflow)
          break
        }
        let next = events.removeFirst().event
        do {
          try await send(next)
        } catch {
          guard generation == token else { return }
          onFailure(error)
        }
      }
      if generation == token { draining = false }
    }
  }

  private func isStale(now: TimeInterval) -> Bool {
    guard let oldest = events.first else { return false }
    return now - oldest.queuedAt > Self.maxAge
  }

  /// Drops every unsent action. The drain keeps its generation, so the call
  /// in flight finishes and later input still goes out after it, in order.
  private func dropBacklog(_ onOverflow: @MainActor (Int) -> Void) {
    let dropped = events.count
    events.removeAll()
    guard dropped > 0 else { return }
    onOverflow(dropped)
  }
}
