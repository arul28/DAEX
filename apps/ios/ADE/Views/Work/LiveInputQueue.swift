import Foundation

/// Serializes the actions of one viewer, with opt-in bounded pipelining for
/// consecutive pipelineable events (such as plain absolute hover moves).
/// A cancelled call may still finish on the host, but its response cannot
/// affect the next control session.
///
/// Any non-pipelineable event is a strict ordering barrier: by default it waits
/// until all earlier in-flight calls have settled before starting, and nothing
/// queued behind it starts until the barrier completes. On an ordered
/// transport, a caller can opt an event into `followsPipelined` so it may start
/// once prior pipelined calls have been submitted without waiting for their
/// replies, while still acting as a barrier for everything queued behind it.
/// If also pipelineable, it only needs that barrier when the pipeline is full.
/// `discardsTrailingPipelined` drops any redundant pending replaceable
/// pipelined events queued immediately ahead of it.
///
/// The backlog is bounded by count and by age. Input that waited past either
/// limit no longer matches what the person sees, so the whole unsent backlog
/// is dropped at once and `onOverflow` reports how much. Single keys or taps
/// are never picked out of the middle of the sequence; calls already in flight
/// finish, and input after the drop starts a fresh backlog in order.
@MainActor
final class LiveInputQueue<Event> {
  /// Unsent actions past this many are too far behind the finger.
  static var maxBacklog: Int { 48 }
  /// An unsent action older than this is stale.
  static var maxAge: TimeInterval { 3 }

  /// Maximum number of consecutive pipelineable events allowed in flight
  /// concurrently. Defaults to `1` (strictly serial) so callers opt in.
  private let maxPipelinedInFlight: Int

  private struct Entry {
    var event: Event
    var queuedAt: TimeInterval
    var pipelineable: Bool
    var followsPipelined: Bool
    var discardableTrailing: Bool
    var send: @MainActor (Event) async throws -> Void
    var onFailure: @MainActor (Error) -> Void
    var onOverflow: @MainActor (_ dropped: Int) -> Void
  }

  private var events: [Entry] = []
  private var barrierInFlight = false
  private var pumpScheduled = false
  private var generation = 0

  /// Number of sends currently in flight.
  private var inFlightCount = 0

  /// A call is in flight or actions are waiting.
  var isBusy: Bool { inFlightCount > 0 || !events.isEmpty }

  init(maxPipelinedInFlight: Int = 1) {
    self.maxPipelinedInFlight = max(1, maxPipelinedInFlight)
  }

  func cancelAll() {
    generation += 1
    events.removeAll()
    inFlightCount = 0
    barrierInFlight = false
    pumpScheduled = false
  }

  func enqueue(
    _ event: Event,
    replacesPrevious: Bool = false,
    pipelineable: Bool = false,
    followsPipelined: Bool = false,
    discardsTrailingPipelined: Bool = false,
    merge: (Event, Event) -> Event?,
    send: @escaping @MainActor (Event) async throws -> Void,
    onFailure: @escaping @MainActor (Error) -> Void,
    onOverflow: @escaping @MainActor (_ dropped: Int) -> Void
  ) {
    let now = ProcessInfo.processInfo.systemUptime
    if discardsTrailingPipelined {
      while events.last?.discardableTrailing == true {
        events.removeLast()
      }
    }
    if let last = events.last, let combined = merge(last.event, event) {
      // An absolute pointer update replaces its predecessor. Accumulated
      // scroll and text still include their oldest part.
      // Merging never weakens an ordering barrier.
      events[events.count - 1] = Entry(
        event: combined,
        queuedAt: replacesPrevious ? now : last.queuedAt,
        pipelineable: last.pipelineable && pipelineable,
        followsPipelined: last.followsPipelined && followsPipelined,
        discardableTrailing: last.discardableTrailing && pipelineable && replacesPrevious,
        send: send,
        onFailure: onFailure,
        onOverflow: onOverflow
      )
    } else {
      events.append(Entry(
        event: event,
        queuedAt: now,
        pipelineable: pipelineable,
        followsPipelined: followsPipelined,
        discardableTrailing: pipelineable && replacesPrevious,
        send: send,
        onFailure: onFailure,
        onOverflow: onOverflow
      ))
    }
    if events.count > Self.maxBacklog || isStale(now: now) {
      dropBacklog(onOverflow)
      return
    }
    schedulePump()
  }

  private func canStartNext() -> Bool {
    guard let next = events.first else { return false }
    guard !barrierInFlight else { return false }
    if next.followsPipelined && maxPipelinedInFlight > 1 {
      return true
    }
    if next.pipelineable && maxPipelinedInFlight > 1 {
      return inFlightCount < maxPipelinedInFlight
    }
    return inFlightCount == 0
  }

  /// Keeps at most one unstarted launch task pending on `@MainActor` so each
  /// `send` enters its synchronous submission path (socket write) in strict
  /// FIFO order before the next task can run.
  private func schedulePump() {
    guard !pumpScheduled, canStartNext() else { return }
    pumpScheduled = true
    let token = generation
    Task { @MainActor [weak self] in
      await self?.runNext(token: token)
    }
  }

  private func runNext(token: Int) async {
    guard generation == token else { return }
    pumpScheduled = false
    if isStale(now: ProcessInfo.processInfo.systemUptime) {
      dropBacklog(events.first?.onOverflow)
      return
    }
    guard canStartNext() else { return }
    let entry = events.removeFirst()
    // A priority click can follow a full window immediately. In that case
    // keep it as the one outstanding barrier until its reply arrives.
    let isPipelined = entry.pipelineable && maxPipelinedInFlight > 1 && inFlightCount < maxPipelinedInFlight
    inFlightCount += 1
    if !isPipelined {
      barrierInFlight = true
    }
    // If another pipelineable item can follow, schedule its task now. On
    // `@MainActor` it cannot start until `entry.send` suspends (after its
    // synchronous submission on the transport).
    schedulePump()
    do {
      try await entry.send(entry.event)
    } catch {
      guard generation == token else { return }
      entry.onFailure(error)
    }
    // A failure callback may itself cancel the session.
    guard generation == token else { return }
    inFlightCount -= 1
    if !isPipelined { barrierInFlight = false }
    schedulePump()
  }

  private func isStale(now: TimeInterval) -> Bool {
    guard let oldest = events.first else { return false }
    return now - oldest.queuedAt > Self.maxAge
  }

  /// Drops every unsent action. In-flight calls keep their generation, so they
  /// finish and later input still goes out after them, in order.
  private func dropBacklog(_ onOverflow: (@MainActor (Int) -> Void)?) {
    let dropped = events.count
    events.removeAll()
    guard dropped > 0 else { return }
    onOverflow?(dropped)
  }
}
