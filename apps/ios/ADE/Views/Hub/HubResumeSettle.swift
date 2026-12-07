import Foundation

/// The short wait after the app comes back while several computers reconnect.
///
/// Each computer comes back on its own within a few seconds, and each one's
/// roster re-sorts the chat rows by latest activity, so rows moved under the
/// person's finger once per computer. While the window is open a rebuild's
/// rows wait, and the window's end publishes them as one update. A chat that
/// newly needs the person (an approval, a question, a failed turn) is never
/// held: it publishes at once, with everything else that changed.
struct HubResumeSettle: Equatable {
  /// About how long two or three computers take to reconnect.
  static let window: TimeInterval = 2.5

  private(set) var deadline: Date?

  /// One computer reconnects once, so there is nothing to batch.
  static func applies(computerCount: Int) -> Bool {
    computerCount >= 2
  }

  mutating func begin(now: Date = Date()) {
    deadline = now.addingTimeInterval(Self.window)
  }

  mutating func end() {
    deadline = nil
  }

  /// Whether a rebuild's rows should wait instead of replacing `shown`. Never
  /// when nothing is on screen yet (nothing can jump), after the window, or
  /// when `next` has a chat needing the person that `shown` does not.
  func holds(shown: [HubProjectPresentation], next: [HubProjectPresentation], now: Date = Date()) -> Bool {
    guard let deadline, now < deadline, !shown.isEmpty else { return false }
    return hubNeedsYouChatIds(next).isSubset(of: hubNeedsYouChatIds(shown))
  }
}

/// Every chat in these cards, child rows included, that needs the person.
func hubNeedsYouChatIds(_ presentations: [HubProjectPresentation]) -> Set<String> {
  var ids = Set<String>()
  func collect(_ rows: [HubChatRowPresentation]) {
    for row in rows {
      if row.boardState.column == .needsYou { ids.insert(row.chat.id) }
      collect(row.childRows)
    }
  }
  for presentation in presentations {
    for lane in presentation.lanes { collect(lane.rows) }
  }
  return ids
}
