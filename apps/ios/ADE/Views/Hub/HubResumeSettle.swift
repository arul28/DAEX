import Foundation

/// Keeps the Hub as it was left while its computers come back.
///
/// iOS closes the app's connections in the background, so after a return (and
/// at a launch) each computer connects again on its own, within a few
/// seconds. Until it does, its folders read as offline, and each one that
/// answers re-sorts the chats. The Hub's cards wait as one value until every
/// computer it listed has answered or failed, then change once, in place.
///
/// The end is each computer's own answer (`HubCardsModel` says which ones have
/// one), and at the latest the time the lists keep an absent computer's rows
/// (`HubCardsModel.limitSettle`). A chat that newly needs the person (an approval, a
/// question, a failed turn) is never held: it shows at once, with everything
/// else that changed.
struct HubResumeSettle: Equatable {
  /// The computers that have not answered yet, by the phone's key for each.
  private(set) var waitingFor: Set<String> = []

  var isHolding: Bool { !waitingFor.isEmpty }

  mutating func begin(waitingFor computers: Set<String>) {
    waitingFor = computers
  }

  /// Drops every computer that answered or failed. It is not waited for again.
  mutating func settle(where hasAnswered: (String) -> Bool) {
    waitingFor = waitingFor.filter { !hasAnswered($0) }
  }

  mutating func end() {
    waitingFor = []
  }

  /// Whether new cards should wait instead of replacing `shown`. Never when
  /// nothing is on screen yet (nothing can jump), or when `next` has a chat
  /// needing the person that `shown` does not.
  func holds(shown: [HubProjectPresentation], next: [HubProjectPresentation]) -> Bool {
    guard isHolding, !shown.isEmpty else { return false }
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
