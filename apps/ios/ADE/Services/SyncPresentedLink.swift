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
  /// Was live and is dialing again: on a return to the app, on its next
  /// launch, or for a short while after the link dropped (`SyncLinkHold`).
  /// Draws as `live`; a tapped command waits for the dial (or fails with it).
  case resuming
  /// Really not connected: never was, gave up, was refused, or has no network.
  case offline

  var showsLive: Bool { self != .offline }
}

/// A link that drops with the app open is mostly back within seconds, so the
/// screens keep the computer as it was for this long. The same numbers as the
/// desktop's `RECONNECT_HOLD_MS`, `CLOUD_RECONNECT_HOLD_MS` and
/// `RECONNECT_CALL_WAIT_MS`.
enum SyncLinkHold {
  static func duration(isCloud: Bool) -> TimeInterval { isCloud ? 6 : 20 }
  /// How long something tapped meanwhile waits before it fails.
  static let requestWait: TimeInterval = 8

  /// A computer that said it goes to sleep is not back in seconds.
  static func applies(after goingAway: SyncHostLiveGoingAway?) -> Bool {
    goingAway?.reason != .sleep && goingAway?.reason != .cloudRest
  }
}

/// Requests asked for while a link is `.resuming`. Each waits for the dial that
/// is running and is sent once, after it ended, in the order they were asked.
@MainActor
final class SyncResumingWaiters {
  private var waiters: [(id: UUID, continuation: CheckedContinuation<Void, Never>)] = []

  /// Returns when the link leaves `.resuming`, after `limit`, or when the
  /// asking task ends.
  func wait(atMost limit: TimeInterval? = nil) async {
    let id = UUID()
    let timeout = limit.map { limit in
      Task { @MainActor in
        try? await Task.sleep(for: .seconds(limit))
        if !Task.isCancelled { self.release(id) }
      }
    }
    defer { timeout?.cancel() }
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

  /// The open project at one moment, for work that must not run in another.
  struct OpenProject {
    fileprivate let scope: String
    fileprivate let id: String?
    fileprivate let rootPath: String?
    fileprivate let computer: String?
    fileprivate let origin: String?
  }

  var openProject: OpenProject {
    OpenProject(scope: screenScope, id: activeProjectId, rootPath: activeProjectRootPath, computer: openProjectComputer,
      origin: cloudProjectOrigin)
  }

  /// Also when it only got its computer's own id since.
  func isStillOpen(_ project: OpenProject) -> Bool {
    project.scope == screenScope || syncProjectChangeKeepsOpenPanes(
      previousId: project.id,
      nextId: activeProjectId,
      previousRoot: project.rootPath,
      nextRoot: activeProjectRootPath,
      previousHost: project.computer,
      nextHost: openProjectComputer
    )
  }

  /// `isStillOpen`, or the same project of the account while another computer
  /// answers for it, or none. A Linear or Jira connection is the same there
  /// only when the account keeps it (`shared`, `connectionIsShared`): one that
  /// a computer keeps for itself is another one on the next computer.
  func isSameProject(_ project: OpenProject, shared: Bool) -> Bool {
    isStillOpen(project) || (shared && project.origin != nil && project.origin == cloudProjectOrigin)
  }
}
