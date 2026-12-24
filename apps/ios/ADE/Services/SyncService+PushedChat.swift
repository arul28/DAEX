import UIKit

/// A notification about a chat arrives before anyone taps it, and gives the app
/// some seconds in the background. The chat's newest messages are read then, so
/// a tap opens it as it is, also when this phone never opened it before.
extension SyncService {
  private static var chatsBeingRead: Set<String> = []

  func readPushedChat(sessionId: String, accountMachineKey: String?) async {
    guard !autoReconnectPausedByUser, !ClientUpdateGateStore.shared.isPhoneBlocked,
          Self.chatsBeingRead.insert(sessionId).inserted
    else { return }
    defer { Self.chatsBeingRead.remove(sessionId) }
    let owner = navigationMachineKey(rawMachineKey: accountMachineKey, sessionId: sessionId)
    // A read never wakes a computer.
    if let owner, isCloudMachineResting(accountMachineKey: owner) { return }
    let isAway = UIApplication.shared.applicationState == .background
    let saved: Bool
    if owner == nil || accountMachineIsFocused(owner) {
      saved = await readFocusedPushedChat(sessionId: sessionId, isAway: isAway)
    } else {
      saved = await readFleetPushedChat(sessionId: sessionId, owner: owner, isAway: isAway)
    }
    CrashReporting.breadcrumb("push", message: "pushed chat read", data: [
      "saved": saved ? "yes" : "no", "away": isAway ? "yes" : "no",
    ])
  }

  private func readFocusedPushedChat(sessionId: String, isAway: Bool) async -> Bool {
    if isAway { noteStartedAway() }
    defer {
      // The app leaves the screen again, as when a person leaves it: its next
      // return finds out whether the link still lives.
      if isAway, UIApplication.shared.applicationState == .background { handleBackgroundTransition() }
    }
    if isAway || connectionState != .connected {
      await reconnectIfPossible(replaceSuspendedSession: isAway && connectionState == .connected)
      // Only a dial that something else started is still under way here.
      await waitForPush(upTo: .seconds(10)) { self.connectionState != .connecting }
    }
    guard connectionState == .connected, !chatSubscriptionIsLive(sessionId: sessionId) else { return false }
    let request = WorkSessionNavigationRequest(sessionId: sessionId, origin: .external)
    await findUnlistedChat(for: request)
    // Where the chat is, as the page that opens it says it.
    let project = rosterNavigationTarget(for: request)?.project
    let holdsScope = chatDestinationIsVisible(sessionId: sessionId)
    if !holdsScope, let project {
      setCrossProjectChatScope(sessionId: sessionId, projectId: project.id, projectRootPath: project.rootPath)
    }
    defer {
      if !chatDestinationIsVisible(sessionId: sessionId) { clearCrossProjectChatScope(sessionId: sessionId) }
    }
    guard let key = chatThreadKey(for: sessionId) else { return false }
    let count = await savedCopyIsRead(key)
    subscribeToChatEventsNow(
      sessionId: sessionId,
      requestSnapshot: chatThreadRegistry.resumePoint(for: key) == nil
    )
    let saved = await chatThreadRegistry.saveAnswer(for: key, after: count, within: .seconds(10))
    if !chatDestinationIsVisible(sessionId: sessionId) { try? await unsubscribeFromChatEvents(sessionId: sessionId) }
    return saved
  }

  /// A chat of another computer, through its own light link.
  private func readFleetPushedChat(sessionId: String, owner: String?, isAway: Bool) async -> Bool {
    if machineFleet == nil, let fleet = MachineFleet.current {
      fleet.attach(self)
      fleet.reconcile()
    }
    guard let fleetKey = AccountService.shared.fleetKey(forAccountMachineKey: owner),
          let connection = machineFleet?.connection(for: fleetKey), !connection.isChatSubscribed(sessionId)
    else { return false }
    connection.readsPushedChat = isAway
    if isAway { connection.start() }
    defer {
      connection.readsPushedChat = false
      if isAway, UIApplication.shared.applicationState == .background {
        connection.stopForBackground()
      } else if isAway {
        // The person is back: the link stays only if the app keeps it now.
        machineFleet?.reconcile()
      }
    }
    await waitForPush(upTo: .seconds(10)) { connection.isLive }
    guard connection.isLive else { return false }
    let request = WorkSessionNavigationRequest(sessionId: sessionId, accountMachineKey: owner, origin: .external)
    if fleetChatTarget(for: request) == nil { await connection.findUnlistedChat(sessionId) }
    // The fleet lists what its connection found a moment later.
    await waitForPush(upTo: .seconds(5)) { self.fleetChatTarget(for: request) != nil }
    guard let target = fleetChatTarget(for: request) else { return false }
    let key = ChatThreadKey(
      machineKey: fleetKey, sessionId: sessionId,
      scope: .crossProject(projectId: target.project.projectId, rootPath: target.project.rootPath ?? "")
    )
    let count = await savedCopyIsRead(key)
    _ = connection.subscribeChat(
      sessionId: sessionId,
      projectId: target.project.projectId,
      rootPath: target.project.rootPath ?? "",
      requestSnapshot: chatThreadRegistry.resumePoint(for: key) == nil
    )
    let saved = await chatThreadRegistry.saveAnswer(for: key, after: count, within: .seconds(10))
    if !chatDestinationIsVisible(sessionId: sessionId) { connection.unsubscribeChat(sessionId: sessionId) }
    return saved
  }

  /// The chat's saved copy is in memory, so the computer is asked only for what
  /// came after it. Returns the answers it has had until now.
  private func savedCopyIsRead(_ key: ChatThreadKey) async -> Int {
    let model = chatThreadRegistry.model(for: key)
    await model.engine.loadCache()
    await waitForPush(upTo: .milliseconds(300)) { self.chatThreadRegistry.resumePoint(for: key) != nil }
    return chatThreadRegistry.snapshotCount(for: key)
  }

  private func waitForPush(upTo limit: Duration, until isMet: () -> Bool) async {
    let clock = ContinuousClock()
    let end = clock.now + limit
    while !isMet(), clock.now < end, !Task.isCancelled {
      try? await Task.sleep(for: .milliseconds(100))
    }
  }
}
