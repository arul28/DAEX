import Foundation

/// How a call reaches the chat's computer. A scout's calls go to its home as
/// `bots.call`; a project chat's go to the machine the chat runs on.
@MainActor
final class VoiceBrainLink {
  struct Unreachable: LocalizedError {
    var message: String
    var errorDescription: String? { message }
  }

  let target: VoiceCallTarget
  let sync: SyncService
  /// Where a project chat's commands go. Read once, when the chat is reached:
  /// the person can close the chat or open another project during the call.
  private var route: SyncService.VoiceChatRoute?
  private var nextScoutRead = Date.distantPast
  private var wake: Result<Void, Error>?

  /// A computer on DAEX Cloud can take many minutes to start. A call that went
  /// live that late would open the microphone on a person who gave up on it.
  private static let wakeLimit: TimeInterval = 3 * 60

  init(target: VoiceCallTarget, sync: SyncService) {
    self.target = target
    self.sync = sync
  }

  /// Waits for the computer, and wakes one on DAEX Cloud. A call from a link or
  /// from Recents can open the app cold, before any connection is up.
  func connect(patience: TimeInterval) async throws {
    var deadline = Date().addingTimeInterval(patience)
    // An awake cloud computer needs a moment to connect. It is not woken again for that.
    let mayWakeAwake = Date().addingTimeInterval(min(patience, 8))
    while true {
      try Task.checkCancellation()
      // The app is asking whether to wake the person's own computer.
      if sync.pendingMachineWake != nil { deadline = Date().addingTimeInterval(patience) }
      switch target {
      case .scout(let botId):
        guard let bot = try await scout(botId) else {
          if Date() >= deadline { throw Unreachable(message: "Couldn't reach your \(Brand.name) account. Check your network and try again.") }
          break
        }
        let home = sync.botHomeView(bot)
        if home.live {
          if nonEmptyTrimmed(bot.status?.sessionId) == nil {
            _ = try await sync.botsCall(bot, method: "ensureSession", timeoutNanoseconds: 20_000_000_000)
          }
          sync.machineFleet?.holdForCall(home.fleetKey)
          return
        }
        switch home.kind {
        case .none: throw Unreachable(message: "Choose a computer for \(bot.name) in its settings, then call again.")
        case .machine:
          if Date() >= deadline { throw Unreachable(message: sync.botOfflineMessage(bot)) }
        case .cloud:
          guard let fleetKey = home.fleetKey else {
            throw Unreachable(message: "Send \(bot.name) a message first. That starts its \(Brand.cloudName) computer, and then you can call.")
          }
          let starting = "\(bot.name)'s \(Brand.cloudName) computer is starting. Try again in a minute."
          // Until the account's computers are read, a wake is refused.
          if let computer = AccountService.shared.machine(forFleetKey: fleetKey), !computer.online || Date() >= mayWakeAwake {
            try await waking { [sync] in
              if await !sync.wakeCloudComputer(fleetKey: fleetKey, reason: .userMessage), !sync.botHomeView(bot).live {
                throw Unreachable(message: sync.cloudWakeFailure(fleetKey: fleetKey) ?? starting)
              }
            }
            continue
          }
          if Date() >= deadline { throw Unreachable(message: starting) }
        }
      case .chat(let sessionId):
        switch sync.voiceChatReach(sessionId: sessionId) {
        case .ready:
          route = sync.voiceChatRoute(sessionId: sessionId)
          sync.machineFleet?.holdForCall(syncFleetParseMarkedProjectId(route?.projectId)?.machineKey)
          return
        case .unsupported:
          throw Unreachable(message: "This chat can't take a call yet. Update \(Brand.name) on its computer.")
        case .resting where AccountService.shared.machinesState == .loaded:
          try await waking { [sync] in try await sync.wakeCloudComputerForChat(sessionId: sessionId) }
        case .resting:
          // Until the account's computers are read, a wake is refused.
          if Date() >= deadline { throw Unreachable(message: "This chat's computer didn't answer. Try again in a minute.") }
        case .offline:
          if Date() >= deadline { throw Unreachable(message: "This chat's computer is offline.") }
        case .unknown:
          if Date() >= deadline { throw Unreachable(message: "This phone couldn't find that chat.") }
        }
      }
      try await Task.sleep(nanoseconds: 400_000_000)
    }
  }

  /// The scout as the account has it. Nil while its list can't be read yet.
  private func scout(_ botId: String) async throws -> BotSummary? {
    let store = BotsStore.shared
    if let bot = store.bot(botId) { return bot }
    switch AccountService.shared.phase {
    case .loading: return nil
    case .signedOut, .unconfigured: throw VoiceAccountClient.Refusal.signedOut
    case .signedIn: break
    }
    guard Date() >= nextScoutRead else { return nil }
    nextScoutRead = Date().addingTimeInterval(2)
    await store.reload()
    if let bot = store.bot(botId) { return bot }
    if store.loaded, store.lastError == nil { throw Unreachable(message: "That \(Brand.botNoun) is no longer in your account.") }
    return nil
  }

  private func waking(_ work: @escaping @MainActor () async throws -> Void) async throws {
    wake = nil
    let task = Task { @MainActor in
      do {
        try await work()
        wake = .success(())
      } catch {
        wake = .failure(error)
      }
    }
    // Ends this phone's wait. The computer goes on starting.
    defer { task.cancel() }
    let limit = Date().addingTimeInterval(Self.wakeLimit)
    while true {
      if let wake { return try wake.get() }
      guard Date() < limit else {
        throw Unreachable(message: "The computer is taking too long to start. Try again in a few minutes.")
      }
      try await Task.sleep(nanoseconds: 300_000_000)
    }
  }

  /// One command, sent once: a repeated tool call could do its work twice.
  @discardableResult
  func call(_ method: String, _ args: [String: Any], timeout: TimeInterval) async throws -> [String: Any] {
    let nanoseconds = UInt64(timeout * 1_000_000_000)
    let raw: Any
    switch target {
    case .scout(let botId):
      guard let bot = BotsStore.shared.bot(botId) else {
        throw Unreachable(message: "That \(Brand.botNoun) is no longer in your account.")
      }
      raw = try await sync.botsCall(
        bot, method: "chat.\(method)", args: args, timeoutNanoseconds: nanoseconds,
        allowWake: false, disconnectOnTimeout: false
      )
    case .chat(let sessionId):
      guard let route else { throw Unreachable(message: "This phone couldn't find that chat.") }
      raw = try await sync.sendCommand(
        action: route.actionPrefix + method,
        args: args.merging(["sessionId": sessionId]) { _, id in id },
        disconnectOnTimeout: false,
        timeoutNanoseconds: nanoseconds,
        targetProjectId: route.projectId,
        targetProjectRootPath: route.rootPath,
        attemptedLiveFailurePolicy: .preserveForManualRetry,
        queueWhenOffline: false
      )
    }
    return raw as? [String: Any] ?? [:]
  }
}
