import Foundation

// MARK: - A scout's browser and screen

/// Where a scout's tools live, open or not (`computerView` `owner`, desktop
/// `BotComputerSeat`). A home that predates it leaves it out.
struct BotToolSeat: Decodable, Equatable {
  /// What the lane tool commands take as `laneId` for this scout.
  var ownerId: String
  /// `bot`: the scout's own. `lane`: a project scout's project lane's.
  var ownerKind: String
  /// The project on the home that holds a `lane` seat.
  var projectId: String

  var isOwn: Bool { ownerKind == "bot" }
}

/// The lane commands a scout's own tools take from this phone through its
/// home's `bots.toolCall` (desktop `BOT_TOOL_ACTIONS`).
private let botToolCallActions: Set<String> = [
  "macDesktop.getStatus", "macDesktop.start", "macDesktop.stop", "macDesktop.closeWindow",
  "macDesktop.takeControl", "macDesktop.returnControl", "macDesktop.renewLease", "macDesktop.input",
  "workTools.getLaneState", "workTools.noteWatching",
  "workTools.readBrowserTabFrame", "workTools.sendBrowserTabInput", "workTools.closeBrowserTab",
  "workTools.browserStreamTicket", "workTools.browserControlGrant",
  "workTools.listHolds", "workTools.takeOver", "workTools.handBack",
]

/// The take-over commands: they name the chat, and may name no lane.
private let botToolHoldActions: Set<String> = ["workTools.listHolds", "workTools.takeOver", "workTools.handBack"]

/// The `bots.*` command that runs a lane tool command on a scout's own tools,
/// or nil when a scout has no such tool here.
func botToolWireAction(_ action: String) -> String? {
  switch action {
  case "macDesktop.streamSubscribe": return "bots.screenSubscribe"
  case "macDesktop.streamUnsubscribe": return "bots.screenUnsubscribe"
  // A Windows or Linux screen's own stop: the scout's home knows which it has.
  case "macDesktop.stopSeat", "macDesktop.stopPrivate": return "bots.screenStop"
  default: return botToolCallActions.contains(action) ? "bots.toolCall" : nil
  }
}

/// The scout a tagged lane id names (`SyncService.botToolLaneId`), and its
/// home. Nil for a lane.
func botToolTarget(laneId: String) -> (machineKey: String, botId: String)? {
  guard let parsed = workParseRemoteLaneId(laneId), BotRegistry.isBotId(parsed.laneId) else { return nil }
  return (parsed.machineKey, parsed.laneId)
}

/// One command for a scout's tools, as its home takes it.
struct BotToolRoute {
  let action: String
  let args: [String: Any]
  /// The home, marked with its project for a lane's command; nil for the workspace owner's own.
  let targetProjectId: String?
}

/// Each scout's seat, as its home last named it, and the chat it goes with.
@MainActor private var botToolSeats: [String: (seat: BotToolSeat, sessionId: String?)] = [:]

extension SyncService {
  /// Whether this home takes a person's commands for its scouts' tools. An
  /// older home only shows a scout's screen (`supportsBotScreen`).
  func supportsBotTools(machineKey: String) -> Bool {
    machineCommandDescriptor("bots.toolCall", machineKey: machineKey)?.policy.allowsPhone == true
  }

  private func machineCommandDescriptor(_ action: String, machineKey: String) -> SyncRemoteCommandDescriptor? {
    machineKey == workspaceMachineKey
      ? commandDescriptor(for: action)
      : machineFleet?.connection(for: machineKey)?.commandDescriptor(for: action)
  }

  func noteBotToolSeat(_ snapshot: BotComputerSnapshot, botId: String) {
    guard let seat = snapshot.owner else { return }
    botToolSeats[botId] = (seat, nonEmptyTrimmed(snapshot.sessionId))
  }

  /// Project id on a scout's home that owns its chat cards (mirrors desktop `BOTS_SCOPE_PROJECT_ID`).
  static let botsScopeProjectId = "daex-bots-scope"

  /// The project id on the scout's home that owns its chat cards (`botsScopeProjectId`,
  /// or its project's id for a project CTO whose seat is known).
  func botTierRequestScopeProjectId(for botId: String) -> String {
    if let seat = botToolSeats[botId]?.seat, !seat.isOwn, let projectId = nonEmptyTrimmed(seat.projectId) {
      return projectId
    }
    return Self.botsScopeProjectId
  }

  /// The id the lane tool views and commands take for this scout's tools: its
  /// seat, tagged with its home like a lane of another machine. Nil while the
  /// home is not live, or predates `bots.toolCall`.
  func botToolLaneId(_ bot: BotSummary, seat: BotToolSeat) -> String? {
    guard let machineKey = botScreenMachineKey(bot), supportsBotTools(machineKey: machineKey) else { return nil }
    let laneId = workRemoteLaneId(machineKey: machineKey, laneId: seat.ownerId)
    if !seat.isOwn {
      // The scout's project on its home need not be the one this phone has open.
      SyncRemoteWorkCopyProjects.shared.note(laneId: laneId, project: .init(projectId: seat.projectId, rootPath: nil))
    }
    return laneId
  }

  /// The scout a chat session belongs to, whether its chat or only its
  /// Computer screen was opened.
  func scoutId(forToolSession sessionId: String?) -> String? {
    guard let sessionId = nonEmptyTrimmed(sessionId) else { return nil }
    return botChatId(for: sessionId) ?? botToolSeats.first { $0.value.sessionId == sessionId }?.key
  }

  /// The scout of a take-over command and its live home, when that home takes
  /// tool commands. An older one keeps the chat's own route.
  private func botToolHome(sessionId: String?) -> (bot: BotSummary, machineKey: String)? {
    guard let botId = scoutId(forToolSession: sessionId), let bot = BotsStore.shared.bot(botId),
      let machineKey = botScreenMachineKey(bot), supportsBotTools(machineKey: machineKey) else { return nil }
    return (bot, machineKey)
  }

  /// Whether a scout's chat takes this take-over command, or nil when it is
  /// not a scout's (or its home is older).
  func supportsBotToolHold(_ action: String, sessionId: String) -> Bool? {
    guard botToolHoldActions.contains(action), let home = botToolHome(sessionId: sessionId) else { return nil }
    guard let seat = botToolSeats[home.bot.id]?.seat, !seat.isOwn else { return true }
    return machineCommandDescriptor(action, machineKey: home.machineKey)?.policy.allowsPhone == true
  }

  /// A lane tool command as the `bots.*` command of a scout's own tools. The
  /// home finds the scout's screen, tabs and chat by `botId`.
  private func ownBotToolRoute(action: String, args: [String: Any], botId: String, machineKey: String) throws -> BotToolRoute {
    guard let wire = botToolWireAction(action) else {
      throw BotRegistryRefusal(message: "A \(Brand.botNoun)'s tools don't do that from the phone.")
    }
    var args = args
    if wire == "bots.toolCall" {
      // `getStatus` may name no screen: say this scout's.
      args["laneId"] = botId
      args = ["botId": botId, "action": action, "args": args]
    } else {
      args.removeValue(forKey: "laneId")
      args["botId"] = botId
    }
    return BotToolRoute(
      action: wire,
      args: args,
      targetProjectId: machineKey == workspaceMachineKey ? nil : syncFleetMarkedProjectId(machineKey: machineKey, projectId: "")
    )
  }

  /// Where a lane tool command goes when it is about a scout's tools: its
  /// home, as a `bots.*` command for the scout's own, or in the home's project
  /// for a project scout's lane. Nil for every other command.
  func botToolRoute(action: String, args: [String: Any], targetProjectId: String?) async throws -> BotToolRoute? {
    if let laneId = args["laneId"] as? String, let target = botToolTarget(laneId: laneId) {
      return try ownBotToolRoute(action: action, args: args, botId: target.botId, machineKey: target.machineKey)
    }
    // The scope of a scout's chat names its home and no project (`setBotChatScope`):
    // that is no target of its own, or the home would look for a project's chat.
    let sessionId = args["chatSessionId"] as? String
    let isChatScope = targetProjectId == sessionId.flatMap { chatCommandScope(for: $0).projectId }
    guard targetProjectId == nil || isChatScope, botToolHoldActions.contains(action),
      (args["laneId"] as? String).map(isWorkRemoteLaneId) != true,
      let home = botToolHome(sessionId: sessionId) else { return nil }
    if botToolSeats[home.bot.id] == nil {
      // Its chat was opened and its Computer screen was not: ask where its tools are.
      noteBotToolSeat(try await botsCall(home.bot, method: "computerView", as: BotComputerSnapshot.self), botId: home.bot.id)
    }
    if let seat = botToolSeats[home.bot.id]?.seat, !seat.isOwn {
      return BotToolRoute(
        action: action,
        args: args,
        targetProjectId: syncFleetMarkedProjectId(machineKey: home.machineKey, projectId: seat.projectId)
      )
    }
    return try ownBotToolRoute(action: action, args: args, botId: home.bot.id, machineKey: home.machineKey)
  }
}
