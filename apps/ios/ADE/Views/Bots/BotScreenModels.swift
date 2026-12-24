import Foundation

// What a scout's home answers its page (`BotScreen`): its work, its tools and its chat.

/// One PR of a scout's chat or a chat it started (`chat.listOutputs`, the desktop's `PrSummary`).
struct BotOutputPr: Decodable, Identifiable, Equatable {
  var id: String
  var title: String?
  var githubPrNumber: Int?
  var githubUrl: String?
  var state: String?
  var updatedAt: String?
}

/// One proof item it filed (`chat.listOutputs`, the desktop's `ComputerUseArtifactView`).
struct BotOutputProof: Decodable, Identifiable, Equatable {
  var id: String
  var title: String?
  var kind: String?
  var uri: String?
  var storageKind: String?
  var description: String?
  var createdAt: String?

  var kindWord: String {
    switch kind {
    case "screenshot": return "Screenshot"
    case "video_recording": return "Recording"
    case "browser_trace": return "Browser trace"
    case "browser_verification": return "Browser check"
    case "console_logs": return "Console log"
    default: return "Proof"
    }
  }
  var symbol: String {
    switch kind {
    case "screenshot": return "photo"
    case "video_recording": return "video"
    default: return "doc.text"
    }
  }
  /// A picture the home can send back (`chat.getImageDataUrl`).
  var isPicture: Bool { kind == "screenshot" && storageKind == "file" && (uri?.isEmpty == false) }
}

/// What `chat.listOutputs` answers: the PRs and proof of the scout's chat and the chats it started.
struct BotOutputs: Decodable, Equatable {
  var prs: [BotOutputPr]
  var proof: [BotOutputProof]

  init(prs: [BotOutputPr] = [], proof: [BotOutputProof] = []) {
    self.prs = prs
    self.proof = proof
  }

  private enum CodingKeys: String, CodingKey { case prs, proof }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    prs = (try? container.decodeIfPresent([BotOutputPr].self, forKey: .prs)) ?? []
    proof = (try? container.decodeIfPresent([BotOutputProof].self, forKey: .proof)) ?? []
  }

  /// Open and draft PRs, as the desktop's Activity lists them.
  var openPrs: [BotOutputPr] { prs.filter { $0.state == "open" || $0.state == "draft" } }
}

/// What `bots.call` `computerView` answers. `screen` is its own screen (or a
/// project CTO's lane screen) from homes that know it; `resting` is the
/// answer for a DAEX Cloud home that was not woken to answer.
struct BotComputerSnapshot: Decodable, Equatable {
  var botId: String
  var sessionId: String?
  var laneId: String?
  var toolUse: [SessionToolUse]
  var screen: BotComputerScreen?
  /// Where its browser and screen are, open or not; nil from an older home.
  var owner: BotToolSeat?
  /// The home names its screen (null or not); an older home leaves it out.
  var knowsScreen: Bool
  var resting: Bool

  private enum CodingKeys: String, CodingKey { case botId, sessionId, laneId, toolUse, screen, owner, resting }

  init(botId: String, sessionId: String?, laneId: String?, toolUse: [SessionToolUse], screen: BotComputerScreen? = nil, owner: BotToolSeat? = nil, knowsScreen: Bool = false, resting: Bool = false) {
    self.botId = botId
    self.sessionId = sessionId
    self.laneId = laneId
    self.toolUse = toolUse
    self.screen = screen
    self.owner = owner
    self.knowsScreen = knowsScreen || screen != nil
    self.resting = resting
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    botId = (try? container.decode(String.self, forKey: .botId)) ?? ""
    sessionId = try? container.decodeIfPresent(String.self, forKey: .sessionId)
    laneId = try? container.decodeIfPresent(String.self, forKey: .laneId)
    toolUse = (try? container.decodeIfPresent([SessionToolUse].self, forKey: .toolUse)) ?? []
    knowsScreen = container.contains(.screen)
    screen = try? container.decodeIfPresent(BotComputerScreen.self, forKey: .screen)
    owner = try? container.decodeIfPresent(BotToolSeat.self, forKey: .owner)
    resting = (try? container.decodeIfPresent(Bool.self, forKey: .resting)) ?? false
  }

  /// Its own browser, while it has it open.
  var browserUse: SessionToolUse? {
    toolUse.first { $0.tool == "browser" && nonEmptyTrimmed($0.machineKey) == nil }
  }

  /// The open tools besides its own browser and screen, which have their rows.
  var otherUses: [SessionToolUse] {
    toolUse.filter { !(["browser", "desktop"].contains($0.tool) && nonEmptyTrimmed($0.machineKey) == nil) }
  }

  /// The tools open now, less its own screen when that has a section of its own.
  var listedUses: [SessionToolUse] {
    guard knowsScreen else { return toolUse }
    return toolUse.filter { !($0.tool == "desktop" && nonEmptyTrimmed($0.machineKey) == nil) }
  }
}

/// The chat summary from the home's `ensureSession` answer (a summary, or the
/// session itself), with the fields the chat views need filled in.
func botSessionSummary(from raw: Any, bot: BotSummary) -> AgentChatSessionSummary? {
  guard var object = raw as? [String: Any] else { return nil }
  let sessionId = (object["sessionId"] as? String) ?? (object["id"] as? String)
  guard let sessionId = nonEmptyTrimmed(sessionId) else { return nil }
  object["sessionId"] = sessionId
  if !(object["laneId"] is String) { object["laneId"] = "" }
  if !(object["provider"] is String) { object["provider"] = "claude" }
  if !(object["model"] is String) { object["model"] = bot.brain?.modelId ?? "" }
  if !(object["status"] is String) { object["status"] = "idle" }
  if !(object["startedAt"] is String) { object["startedAt"] = (object["createdAt"] as? String) ?? bot.record.createdAt }
  if !(object["lastActivityAt"] is String) { object["lastActivityAt"] = bot.record.createdAt }
  object["botId"] = bot.id
  guard let data = try? JSONSerialization.data(withJSONObject: object) else { return nil }
  return try? JSONDecoder().decode(AgentChatSessionSummary.self, from: data)
}

/// The chat a scout's account status names, without asking its home: what a
/// resting home shows, and a live one until it answers. A resting cloud scout
/// has no live turn running, even if its last synced status still says working.
func botRegistrySummary(_ bot: BotSummary, sessionId: String, resting: Bool = false) -> AgentChatSessionSummary {
  AgentChatSessionSummary(
    sessionId: sessionId,
    laneId: "",
    provider: chatLaunchInferredProvider(modelId: bot.brain?.modelId),
    model: bot.brain?.modelId ?? "",
    modelId: bot.brain?.modelId,
    title: bot.name,
    goal: nil,
    reasoningEffort: bot.brain?.reasoningEffort,
    botId: bot.id,
    status: !resting && bot.status?.working == true ? "active" : "idle",
    startedAt: bot.record.createdAt,
    lastActivityAt: bot.status?.lastReplyAt ?? bot.record.createdAt
  )
}
