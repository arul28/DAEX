import SwiftUI

/// One live subscription: the session, registered for records and end notices.
///
/// Both the tools card and the full-screen viewer mount this way. The
/// id includes a mount nonce so late teardown cannot unsubscribe a new viewer,
/// even when a card is dismissed and immediately reopened.
@MainActor
func mountMacDesktopLiveSession(
  laneId: String,
  subscriptionId: String,
  hostName: String,
  using syncService: SyncService
) -> MacDesktopLiveSession {
  let session = MacDesktopLiveSession(
    laneId: laneId,
    subscriptionId: workLiveStreamSubscriptionId(deviceId: UUID().uuidString, kind: "desktop", laneId: subscriptionId),
    viewerLabel: MacDesktopLiveSession.defaultViewerLabel(),
    hostName: hostName
  )
  syncService.registerMacDesktopStream(
    laneId: laneId,
    subscriptionId: session.subscriptionId,
    onRecord: { [weak session] record in await session?.consume(record) },
    onEnded: { [weak session] ended in session?.noteEnded(ended) }
  )
  return session
}

/// A scout's own screen, through its home's socket (`bots.screen*`).
@MainActor
func mountBotScreenLiveSession(
  screen: MacDesktopLiveSession.BotScreen,
  ownerId: String,
  subscriptionId: String,
  hostName: String,
  using syncService: SyncService
) -> MacDesktopLiveSession {
  let session = MacDesktopLiveSession(
    laneId: ownerId,
    subscriptionId: workLiveStreamSubscriptionId(deviceId: UUID().uuidString, kind: "desktop", laneId: subscriptionId),
    viewerLabel: MacDesktopLiveSession.defaultViewerLabel(),
    hostName: hostName,
    botScreen: screen
  )
  syncService.registerMacDesktopStream(
    machineKey: screen.machineKey,
    subscriptionId: session.subscriptionId,
    onRecord: { [weak session] record in await session?.consume(record) },
    onEnded: { [weak session] ended in session?.noteEnded(ended) }
  )
  return session
}

/// Starts this lane's display. Both Start buttons report the system error string.
@MainActor
func macDesktopStartDisplay(
  using syncService: SyncService,
  laneId: String,
  hostIsWindows: Bool = false,
  starting: Binding<Bool>,
  errorText: Binding<String?>,
  refresh: @escaping @MainActor () async -> Void
) {
  guard !starting.wrappedValue else { return }
  starting.wrappedValue = true
  errorText.wrappedValue = nil
  Task { @MainActor in
    do {
      try await syncService.macDesktopStart(laneId: laneId, hostIsWindows: hostIsWindows)
      await refresh()
    } catch {
      errorText.wrappedValue = macDesktopVisibleMessage(for: error, hostIsWindows: hostIsWindows)
    }
    starting.wrappedValue = false
  }
}
