/// Serializes the actions of one viewer. A cancelled call may still finish
/// on the host, but its response cannot affect the next control session.
@MainActor
final class LiveInputQueue<Event> {
  private var events: [Event] = []
  private var draining = false
  private var generation = 0

  func cancelAll() {
    generation += 1
    events.removeAll()
    draining = false
  }

  func enqueue(
    _ event: Event,
    merge: (Event, Event) -> Event?,
    send: @escaping @MainActor (Event) async throws -> Void,
    onFailure: @escaping @MainActor (Error) -> Void
  ) {
    if let last = events.last, let combined = merge(last, event) {
      events[events.count - 1] = combined
    } else {
      events.append(event)
    }
    guard !draining else { return }
    draining = true
    let token = generation
    Task { @MainActor in
      while generation == token, !events.isEmpty {
        let next = events.removeFirst()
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
}
