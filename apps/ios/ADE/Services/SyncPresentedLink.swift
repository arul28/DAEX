import Foundation

/// The computer's link as the screens present it, apart from the socket.
///
/// iOS closes the app's sockets in the background, so a return to the app
/// always dials again, usually for well under a second. Drawn from
/// `connectionState`, every return turned the whole app offline and back:
/// headers, buttons, composers and lists changed twice for nothing.
enum SyncPresentedLink: Equatable {
  /// Connected.
  case live
  /// Was live when the app left the screen, and is dialing again: on a return
  /// to the app, or on its next launch. Draws as `live`; a tapped command
  /// waits for the dial (or fails with it).
  case resuming
  /// Really not connected: never was, gave up, was refused, or has no network.
  case offline

  var showsLive: Bool { self != .offline }
}

/// Requests asked for while a link is `.resuming`. Each waits for the dial that
/// is running and is sent once, after it ended, in the order they were asked.
@MainActor
final class SyncResumingWaiters {
  private var waiters: [(id: UUID, continuation: CheckedContinuation<Void, Never>)] = []

  /// Returns when the link leaves `.resuming`, or when the asking task ends.
  func wait() async {
    let id = UUID()
    await withTaskCancellationHandler {
      await withCheckedContinuation { continuation in
        if Task.isCancelled {
          continuation.resume()
        } else {
          waiters.append((id, continuation))
        }
      }
    } onCancel: {
      Task { @MainActor in self.release(id) }
    }
  }

  func releaseAll() {
    let ended = waiters
    waiters = []
    for waiter in ended { waiter.continuation.resume() }
  }

  private func release(_ id: UUID) {
    guard let index = waiters.firstIndex(where: { $0.id == id }) else { return }
    waiters.remove(at: index).continuation.resume()
  }
}

extension SyncService {
  /// Whether something tapped may be sent to the focused computer: its link is
  /// up, or is being dialed again after a return to the app, and then the
  /// request waits for that dial (`waitForResumingLink`). A gate in front of a
  /// tap asks this. `canSendLiveRequests()` is the socket this instant, false
  /// during that dial: it is for work that starts by itself and runs again on
  /// connect.
  func canAskForLiveRequests() -> Bool { presentedLink.showsLive }

  /// Whose rows the open project's screens show: the key for `ScreenMemory`
  /// and `AppRestorationStore`. Nil with no project open.
  var openProjectScope: String? {
    if let activeProjectId { return Self.projectScope(activeProjectId, on: openProjectComputer) }
    if let activeAccountProjectId { return "account-project:\(activeAccountProjectId)" }
    return activeRestingCloudProjectSummary?.id
  }

  /// The scope of a computer's project. No computer for a host that never named
  /// itself.
  static func projectScope(_ projectId: String, on computer: String?) -> String {
    computer.map { "project:\($0)|\(projectId)" } ?? "project:\(projectId)"
  }

  /// `openProjectScope`, or one shared scope while none is open.
  var screenScope: String { openProjectScope ?? "no-project" }
}
