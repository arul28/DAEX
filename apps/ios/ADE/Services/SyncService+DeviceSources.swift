import Foundation
import OSLog
import SwiftUI

private let deviceSourceLog = Logger(subsystem: "com.ade.ios", category: "device-sources")

// MARK: - Device kinds & choices (mirrors shared/types/deviceSources.ts)

/// A device tool whose backing machine a chat can choose (`ade devices use`).
enum WorkDeviceKind: String, CaseIterable, Hashable, Identifiable {
  case ios
  case android
  case screen
  case app

  var id: String { rawValue }

  /// Plain-English noun matching Desktop's `DEVICE_KINDS[kind].noun`.
  var noun: String {
    switch self {
    case .ios: return "Apple simulator"
    case .android: return "Android emulator"
    case .screen: return "screen"
    case .app: return "App Control app"
    }
  }

  /// Matching `workTools.takeOver` / `workTools.handBack` hold kind, or nil when
  /// the tool has no brain-enforced hold.
  var holdKind: String? {
    switch self {
    case .ios: return "ios"
    case .android: return "android"
    case .screen: return "screen"
    case .app: return nil
    }
  }

  /// Only iOS has a DAEX Cloud iPhone (`deviceKindRunsOnCloud`).
  var runsOnCloud: Bool { self == .ios }

  /// Whether a machine with `platform` can run this device kind.
  func runsOnPlatform(_ platform: String?) -> Bool {
    guard self == .ios else { return true }
    guard let raw = platform?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
          !raw.isEmpty else { return true }
    return raw == "darwin" || raw == "macos" || raw == "mac"
  }
}

/// Persisted source choice returned by `chat.getDeviceSources` / `chat.setDeviceSource`.
enum WorkDeviceSourceChoice: Equatable, Hashable, Decodable {
  case machine(machineKey: String, machineName: String, chosenAt: String?)
  case cloud(chosenAt: String?)

  private enum CodingKeys: String, CodingKey {
    case kind, machineKey, machineName, chosenAt
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let kind = try c.decode(String.self, forKey: .kind)
    let chosenAt = try? c.decodeIfPresent(String.self, forKey: .chosenAt)
    if kind == "cloud" {
      self = .cloud(chosenAt: chosenAt)
      return
    }
    let key = (try? c.decode(String.self, forKey: .machineKey))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let name = (try? c.decode(String.self, forKey: .machineName))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? key
    guard kind == "machine", !key.isEmpty else {
      throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "Invalid device source choice")
    }
    self = .machine(machineKey: key, machineName: name.isEmpty ? key : name, chosenAt: chosenAt)
  }

  var machineKey: String {
    switch self {
    case .cloud: return WorkToolMachineOption.cloudIphoneKey
    case .machine(let key, _, _): return key
    }
  }

  var isCloud: Bool {
    if case .cloud = self { return true }
    return false
  }
}

/// Wire argument for `chat.setDeviceSource`.
enum WorkDeviceSourceTarget: Equatable {
  case here
  case machine(machineKey: String, machineName: String)
  case cloud

  var wireValue: [String: Any] {
    switch self {
    case .here:
      return ["kind": "here"]
    case .cloud:
      return ["kind": "cloud"]
    case .machine(let key, let name):
      return ["kind": "machine", "machineKey": key, "machineName": name]
    }
  }
}

/// One selectable computer (or DAEX Cloud iPhone) in the device source switcher.
struct WorkToolMachineOption: Identifiable, Equatable, Hashable {
  static let cloudIphoneKey = "cloud"

  let key: String
  let name: String
  /// Normalized platform (`darwin`, `win32`, `linux`, or nil).
  let platform: String?
  let online: Bool
  /// True for the computer running this chat.
  let isChat: Bool
  /// True for the synthetic `ios@cloud` DAEX Cloud iPhone entry.
  let isCloudIphone: Bool
  /// True when this computer is a DAEX Cloud machine.
  let adeCloud: Bool
  /// Optional namespaced lane id for reaching this machine's work copy directly.
  let remoteLaneId: String?

  var id: String { key }

  var symbolName: String {
    if isCloudIphone { return "iphone.gen3" }
    switch platform?.lowercased() {
    case "darwin", "macos": return "laptopcomputer"
    case "win32", "windows": return "square.grid.2x2.fill"
    default: return "desktopcomputer"
    }
  }

  static func cloudIphone() -> WorkToolMachineOption {
    WorkToolMachineOption(
      key: cloudIphoneKey,
      name: "\(Brand.cloudName) iPhone",
      platform: "darwin",
      online: true,
      isChat: false,
      isCloudIphone: true,
      adeCloud: true,
      remoteLaneId: nil
    )
  }

  /// Plain-English message sent to an active agent when the user picks another
  /// machine while the agent is driving the device (mirrors Desktop `onAskMachine`).
  func askAgentSentence(for kind: WorkDeviceKind) -> String {
    "Please switch the \(kind.noun) to \(name)."
  }
}

/// Decoded `chat.getDeviceSources` / `chat.setDeviceSource` payload.
struct WorkChatDeviceSourcesResult: Decodable {
  let sessionId: String?
  let sources: [WorkDeviceKind: WorkDeviceSourceChoice]

  private enum CodingKeys: String, CodingKey { case sessionId, sources }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    sessionId = try? c.decodeIfPresent(String.self, forKey: .sessionId)
    var decoded: [WorkDeviceKind: WorkDeviceSourceChoice] = [:]
    if let raw = try? c.decodeIfPresent([String: WorkDeviceSourceChoice].self, forKey: .sources) {
      for (key, value) in raw {
        if let kind = WorkDeviceKind(rawValue: key) {
          if value.isCloud && !kind.runsOnCloud { continue }
          decoded[kind] = value
        }
      }
    }
    sources = decoded
  }
}

// MARK: - Tool holds (full record from workTools.listHolds)

struct WorkToolHoldRecord: Decodable, Equatable, Identifiable {
  let holdId: String
  let chatSessionId: String?
  let laneId: String?
  let kind: String
  let origin: String
  let phase: String
  let reason: String?
  let startedAt: String?
  let takenAt: String?

  var id: String { holdId }
  var isHeld: Bool { phase == "held" }
  var isWaiting: Bool { phase == "waiting" }

  private enum CodingKeys: String, CodingKey {
    case holdId, chatSessionId, laneId, kind, origin, phase, reason, startedAt, takenAt
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    holdId = (try? c.decode(String.self, forKey: .holdId)) ?? ""
    chatSessionId = try? c.decodeIfPresent(String.self, forKey: .chatSessionId)
    laneId = try? c.decodeIfPresent(String.self, forKey: .laneId)
    kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
    origin = (try? c.decode(String.self, forKey: .origin)) ?? "person"
    phase = (try? c.decode(String.self, forKey: .phase)) ?? "held"
    reason = (try? c.decodeIfPresent(String.self, forKey: .reason)).flatMap(nonEmptyTrimmed)
    startedAt = try? c.decodeIfPresent(String.self, forKey: .startedAt)
    takenAt = try? c.decodeIfPresent(String.self, forKey: .takenAt)
  }
}

private struct WorkToolHoldFullList: Decodable {
  let holds: [WorkToolHoldRecord]
  let checkedAt: String?
}

// MARK: - SyncService RPCs

@MainActor
extension SyncService {
  /// True when the chat's brain advertises `chat.getDeviceSources` and `chat.setDeviceSource`.
  func supportsChatDeviceSources(sessionId: String) -> Bool {
    supportsChatRemoteAction("chat.getDeviceSources", sessionId: sessionId)
      && supportsChatRemoteAction("chat.setDeviceSource", sessionId: sessionId)
  }

  /// True when the chat's brain advertises `workTools.takeOver` and `workTools.handBack`.
  func supportsWorkToolHolds(sessionId: String) -> Bool {
    supportsChatRemoteAction("workTools.takeOver", sessionId: sessionId)
      && supportsChatRemoteAction("workTools.handBack", sessionId: sessionId)
  }

  func fetchChatDeviceSources(sessionId: String) async throws -> [WorkDeviceKind: WorkDeviceSourceChoice] {
    let scope = chatCommandScope(for: sessionId)
    let result = try await sendDecodableCommand(
      action: "chat.getDeviceSources",
      args: ["sessionId": sessionId],
      disconnectOnTimeout: false,
      timeoutNanoseconds: 12 * 1_000_000_000,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.rootPath,
      queueWhenOffline: false,
      as: WorkChatDeviceSourcesResult.self
    )
    return result.sources
  }

  func setChatDeviceSource(
    sessionId: String,
    kind: WorkDeviceKind,
    source: WorkDeviceSourceTarget
  ) async throws -> [WorkDeviceKind: WorkDeviceSourceChoice] {
    let scope = chatCommandScope(for: sessionId)
    let result = try await sendDecodableCommand(
      action: "chat.setDeviceSource",
      args: [
        "sessionId": sessionId,
        "kind": kind.rawValue,
        "source": source.wireValue,
      ],
      disconnectOnTimeout: false,
      timeoutNanoseconds: 15 * 1_000_000_000,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.rootPath,
      queueWhenOffline: false,
      as: WorkChatDeviceSourcesResult.self
    )
    return result.sources
  }

  /// Full list of open tool holds for this chat (and its lane).
  /// Returns `nil` on a transient RPC failure so callers preserve any active
  /// hold UI instead of dropping a Take over / Return to agent bar on timeout.
  func fetchChatToolHolds(chatSessionId: String, laneId: String?) async -> [WorkToolHoldRecord]? {
    guard supportsChatRemoteAction("workTools.listHolds", sessionId: chatSessionId) else { return [] }
    let scope = chatCommandScope(for: chatSessionId)
    var args: [String: Any] = ["chatSessionId": chatSessionId]
    if let laneId = nonEmptyTrimmed(laneId) { args["laneId"] = laneId }
    do {
      let list = try await sendDecodableCommand(
        action: "workTools.listHolds",
        args: args,
        disconnectOnTimeout: false,
        timeoutNanoseconds: 10 * 1_000_000_000,
        targetProjectId: scope.projectId,
        targetProjectRootPath: scope.rootPath,
        queueWhenOffline: false,
        as: WorkToolHoldFullList.self
      )
      return list.holds.filter { !$0.holdId.isEmpty && !$0.kind.isEmpty }
    } catch {
      deviceSourceLog.warning("tool_hold full list failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
      return nil
    }
  }

  /// Builds the ordered list of selectable machines for `kind` in `sessionId`,
  /// matching Desktop's `machinesForKind`: chat's own machine first, then online
  /// account machines sorted by name, then DAEX Cloud iPhone last (when enabled
  /// and the chat is not already running on a DAEX Cloud Mac).
  func workToolMachineOptions(
    for kind: WorkDeviceKind,
    sessionId: String,
    laneId: String,
    remoteDevices: [WorkRemoteWorkDevice] = [],
    chosen: WorkDeviceSourceChoice? = nil
  ) -> [WorkToolMachineOption] {
    let chatMachineKeyRaw = remoteChatMachineKey(sessionId: sessionId) ?? focusedMachineKey
    let chatMachineNameStr = chatMachineName(sessionId: sessionId) ?? laneMachineName(laneId: laneId)
    let directoryMachines = AccountService.shared.machines
    let cloudInstances = cloudServerInstances

    let remoteLaneByMachineKey: [String: String] = {
      var map: [String: String] = [:]
      for device in remoteDevices {
        if let namespaced = registerRemoteWorkCopyLane(device) {
          map[device.machineKey.lowercased()] = namespaced
        }
      }
      return map
    }()

    func isCloudMac(_ machine: AccountMachine?) -> Bool {
      guard let machine else { return false }
      let lowerKey = machine.machineKey.lowercased()
      if let inst = cloudInstances.first(where: { $0.machineKey?.lowercased() == lowerKey }) {
        return inst.isMac
      }
      return false
    }

    var options: [WorkToolMachineOption] = []
    var seenKeys: Set<String> = []

    let chatAccountMachine = directoryMachines.first { machine in
      if let chatMachineKeyRaw {
        if machine.machineKey.lowercased() == chatMachineKeyRaw.lowercased() { return true }
        if let deviceId = machine.deviceId, HiddenMachineStore.fleetKey(deviceId: deviceId) == chatMachineKeyRaw { return true }
      }
      return false
    }

    let chatIsCloudMac = isCloudMac(chatAccountMachine)
    let chatKey = chatAccountMachine?.machineKey ?? chatMachineKeyRaw ?? "here"
    let chatPlatform = chatAccountMachine?.platform
    let chatOnline = chatHostIsReachable(sessionId: sessionId) || connectionState == .connected

    if kind.runsOnPlatform(chatPlatform) {
      let chatOption = WorkToolMachineOption(
        key: chatKey,
        name: chatAccountMachine?.customName ?? chatAccountMachine?.name ?? chatMachineNameStr,
        platform: chatPlatform,
        online: chatOnline,
        isChat: true,
        isCloudIphone: false,
        adeCloud: chatIsCloudMac || isCloudLane(laneId),
        remoteLaneId: nil
      )
      options.append(chatOption)
      seenKeys.insert(chatKey.lowercased())
    }

    for machine in directoryMachines {
      let lowerKey = machine.machineKey.lowercased()
      guard !seenKeys.contains(lowerKey) else { continue }
      let isChosen = chosen?.machineKey.lowercased() == lowerKey
      guard kind.runsOnPlatform(machine.platform), machine.online || isChosen else { continue }
      let displayName = nonEmptyTrimmed(machine.customName) ?? nonEmptyTrimmed(machine.name) ?? machine.machineKey
      let adeCloud = cloudInstances.contains { $0.machineKey?.lowercased() == lowerKey }
      let option = WorkToolMachineOption(
        key: machine.machineKey,
        name: displayName,
        platform: machine.platform,
        online: machine.online,
        isChat: false,
        isCloudIphone: false,
        adeCloud: adeCloud,
        remoteLaneId: remoteLaneByMachineKey[lowerKey]
      )
      options.append(option)
      seenKeys.insert(lowerKey)
    }

    // If a chosen remote machine isn't in the directory yet, still list it so the bar names it.
    if case .machine(let chosenKey, let chosenName, _)? = chosen, !seenKeys.contains(chosenKey.lowercased()) {
      options.append(WorkToolMachineOption(
        key: chosenKey,
        name: chosenName,
        platform: nil,
        online: false,
        isChat: false,
        isCloudIphone: false,
        adeCloud: false,
        remoteLaneId: remoteLaneByMachineKey[chosenKey.lowercased()]
      ))
      seenKeys.insert(chosenKey.lowercased())
    }

    // DAEX Cloud iPhone: offered on iOS when the account has it enabled (and chat is not on a Cloud Mac).
    let cloudPhoneLive = CloudIphoneLiveStore.shared.badge != nil
    let cloudPhoneAvailable = kind.runsOnCloud
      && !chatIsCloudMac
      && (AccountCloudStore.shared.account?.phoneOn == true || chosen?.isCloud == true || cloudPhoneLive)
      && (supportsCloudIphone(sessionId: sessionId) || cloudPhoneLive)
    if cloudPhoneAvailable {
      options.append(.cloudIphone())
    }

    return options.sorted { lhs, rhs in
      func rank(_ opt: WorkToolMachineOption) -> Int {
        if opt.isChat { return 0 }
        if opt.isCloudIphone { return 3 }
        return 1
      }
      let lr = rank(lhs)
      let rr = rank(rhs)
      if lr != rr { return lr < rr }
      let cmp = lhs.name.localizedCaseInsensitiveCompare(rhs.name)
      if cmp != .orderedSame { return cmp == .orderedAscending }
      return lhs.key < rhs.key
    }
  }
}

// MARK: - Reactive Stores (no background timers; loaded on demand)

/// Per-chat device source choices (`chat.getDeviceSources` / `chat.setDeviceSource`),
/// mirroring Desktop's `chatDeviceSources.ts`. Optimistic writes with rollback.
@MainActor
final class WorkChatDeviceSourcesStore: ObservableObject {
  static let shared = WorkChatDeviceSourcesStore()

  struct SessionState: Equatable {
    var sources: [WorkDeviceKind: WorkDeviceSourceChoice] = [:]
    var loaded = false
    var unsupported = false
    var pendingKeyByKind: [WorkDeviceKind: String] = [:]
    /// Device kinds where the user explicitly chose the local chat machine in
    /// this viewing session (wire contract sends `"here"` which deletes the
    /// persisted override; this prevents automatic remote-stream routing from
    /// immediately snapping back to a remote host).
    var explicitLocalKinds: Set<WorkDeviceKind> = []
  }

  @Published private(set) var states: [String: SessionState] = [:]
  /// Per-(session, kind) sequence counter so overlapping writes for different
  /// device tools (e.g. iOS + Android) never clobber each other or strand a spinner.
  private var writeSeqByTool: [String: Int] = [:]
  /// Per-session mutation generation so a slow `refresh` started before a
  /// `setSource` never overwrites the newer confirmed pick.
  private var mutationGenBySession: [String: Int] = [:]
  /// Account-scope generation bumped on sign-out/switch so in-flight responses
  /// from a previous account are dropped.
  private var accountGen: Int = 0

  func clearAll() {
    accountGen &+= 1
    writeSeqByTool.removeAll()
    mutationGenBySession.removeAll()
    if !states.isEmpty { states.removeAll() }
  }

  func state(for sessionId: String) -> SessionState {
    states[sessionId] ?? SessionState()
  }

  func choice(for kind: WorkDeviceKind, sessionId: String) -> WorkDeviceSourceChoice? {
    states[sessionId]?.sources[kind]
  }

  func isExplicitLocal(for kind: WorkDeviceKind, sessionId: String) -> Bool {
    states[sessionId]?.explicitLocalKinds.contains(kind) == true
  }

  /// Always refreshes when controls open so external changes (by the agent or
  /// Desktop) and post-reconnect capability updates are reflected.
  func loadIfNeeded(sessionId: String, using sync: SyncService) async {
    guard !sessionId.isEmpty else { return }
    await refresh(sessionId: sessionId, using: sync)
  }

  func refresh(sessionId: String, using sync: SyncService) async {
    guard !sessionId.isEmpty else { return }
    let startAccountGen = accountGen
    let startMutationGen = mutationGenBySession[sessionId] ?? 0
    guard sync.supportsChatDeviceSources(sessionId: sessionId) else {
      var next = states[sessionId] ?? SessionState()
      next.unsupported = true
      next.loaded = true
      states[sessionId] = next
      return
    }
    do {
      let fetched = try await sync.fetchChatDeviceSources(sessionId: sessionId)
      guard accountGen == startAccountGen,
            (mutationGenBySession[sessionId] ?? 0) == startMutationGen else { return }
      var next = states[sessionId] ?? SessionState()
      next.sources = fetched
      next.unsupported = false
      next.loaded = true
      states[sessionId] = next
    } catch {
      deviceSourceLog.warning("getDeviceSources failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
    }
  }

  /// Writes the chat's device source choice. On older brains without
  /// `chat.setDeviceSource`, keeps a view-only local selection so the UI still flips cleanly.
  /// Returns `ok: false` (with `error: nil`) if superseded by a newer pick for the same tool
  /// or by an account sign-out so callers never flip LiveStage to a stale pick.
  @discardableResult
  func setSource(
    sessionId: String,
    kind: WorkDeviceKind,
    option: WorkToolMachineOption,
    using sync: SyncService
  ) async -> (ok: Bool, error: String?) {
    guard !sessionId.isEmpty else { return (false, nil) }
    let startAccountGen = accountGen
    var current = states[sessionId] ?? SessionState()
    let previousKindChoice = current.sources[kind]
    let wasExplicitLocal = current.explicitLocalKinds.contains(kind)

    // Apply optimistic selection for this tool immediately.
    var optimistic = current.sources
    var explicitLocal = current.explicitLocalKinds
    let nowIso = ISO8601DateFormatter().string(from: Date())
    if option.isCloudIphone {
      optimistic[kind] = .cloud(chosenAt: nowIso)
      explicitLocal.remove(kind)
    } else if option.isChat {
      optimistic.removeValue(forKey: kind)
      explicitLocal.insert(kind)
    } else {
      optimistic[kind] = .machine(machineKey: option.key, machineName: option.name, chosenAt: nowIso)
      explicitLocal.remove(kind)
    }

    mutationGenBySession[sessionId] = (mutationGenBySession[sessionId] ?? 0) &+ 1

    // View-only fallback for older brains that cannot persist `chat.setDeviceSource`.
    guard sync.supportsChatDeviceSources(sessionId: sessionId) else {
      current.sources = optimistic
      current.explicitLocalKinds = explicitLocal
      current.unsupported = true
      current.loaded = true
      states[sessionId] = current
      return (true, nil)
    }

    let toolKey = "\(sessionId)|\(kind.rawValue)"
    let seq = (writeSeqByTool[toolKey] ?? 0) &+ 1
    writeSeqByTool[toolKey] = seq
    current.sources = optimistic
    current.explicitLocalKinds = explicitLocal
    current.pendingKeyByKind[kind] = option.key
    states[sessionId] = current

    let target: WorkDeviceSourceTarget
    if option.isCloudIphone {
      target = .cloud
    } else if option.isChat {
      target = .here
    } else {
      target = .machine(machineKey: option.key, machineName: option.name)
    }

    do {
      let confirmed = try await sync.setChatDeviceSource(sessionId: sessionId, kind: kind, source: target)
      guard accountGen == startAccountGen else { return (false, nil) }
      guard writeSeqByTool[toolKey] == seq else {
        // Superseded by a newer pick for this same tool: never report ok: true
        // (would flip LiveStage to the older machine!).
        return (false, nil)
      }
      var settled = states[sessionId] ?? SessionState()
      // Merge only this tool's confirmed choice (plus any non-pending siblings) so
      // an in-flight write on another tool isn't overwritten.
      if let confirmedKind = confirmed[kind] {
        settled.sources[kind] = confirmedKind
      } else {
        settled.sources.removeValue(forKey: kind)
      }
      for (otherKind, otherChoice) in confirmed where otherKind != kind && settled.pendingKeyByKind[otherKind] == nil {
        settled.sources[otherKind] = otherChoice
      }
      settled.loaded = true
      settled.unsupported = false
      settled.pendingKeyByKind.removeValue(forKey: kind)
      states[sessionId] = settled
      return (true, nil)
    } catch {
      guard accountGen == startAccountGen else { return (false, nil) }
      guard writeSeqByTool[toolKey] == seq else { return (false, nil) }
      var rolledBack = states[sessionId] ?? SessionState()
      if let previousKindChoice {
        rolledBack.sources[kind] = previousKindChoice
      } else {
        rolledBack.sources.removeValue(forKey: kind)
      }
      if wasExplicitLocal {
        rolledBack.explicitLocalKinds.insert(kind)
      } else {
        rolledBack.explicitLocalKinds.remove(kind)
      }
      rolledBack.pendingKeyByKind.removeValue(forKey: kind)
      states[sessionId] = rolledBack
      let msg = SyncUserFacingError.message(for: error)
      deviceSourceLog.warning("setDeviceSource failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
      return (false, msg)
    }
  }
}

/// Active tool holds for the currently viewed chat (`workTools.listHolds`,
/// `workTools.takeOver`, `workTools.handBack`), shared by `WorkDeviceSourceBar`
/// and `LiveStage` overlays.
@MainActor
final class WorkChatToolHoldsStore: ObservableObject {
  static let shared = WorkChatToolHoldsStore()

  @Published private(set) var holdsBySession: [String: [WorkToolHoldRecord]] = [:]
  @Published private(set) var busyKeys: Set<String> = []
  @Published var lastError: String?
  private var accountGen: Int = 0

  func clearAll() {
    accountGen &+= 1
    if !holdsBySession.isEmpty { holdsBySession.removeAll() }
    if !busyKeys.isEmpty { busyKeys.removeAll() }
    lastError = nil
  }

  func hold(sessionId: String, kind: String) -> WorkToolHoldRecord? {
    holdsBySession[sessionId]?.first { $0.kind == kind && ($0.isHeld || $0.isWaiting) }
  }

  func isBusy(sessionId: String, kind: String) -> Bool {
    busyKeys.contains("\(sessionId)|\(kind)")
  }

  func refresh(sessionId: String, laneId: String?, using sync: SyncService) async {
    guard !sessionId.isEmpty else { return }
    let startAccountGen = accountGen
    guard let fetched = await sync.fetchChatToolHolds(chatSessionId: sessionId, laneId: laneId) else {
      // Transient fetch failure: preserve existing active holds instead of hiding takeover UI.
      return
    }
    guard accountGen == startAccountGen else { return }
    if holdsBySession[sessionId] != fetched {
      holdsBySession[sessionId] = fetched
    }
  }

  func takeOver(sessionId: String, kind: String, laneId: String?, using sync: SyncService) async -> Bool {
    let key = "\(sessionId)|\(kind)"
    guard !busyKeys.contains(key) else { return false }
    busyKeys.insert(key)
    lastError = nil
    defer { busyKeys.remove(key) }
    do {
      try await sync.takeOverChatTool(chatSessionId: sessionId, kind: kind, laneId: laneId)
      ADEHaptics.success()
      await refresh(sessionId: sessionId, laneId: laneId, using: sync)
      return true
    } catch {
      lastError = SyncUserFacingError.message(for: error)
      ADEHaptics.error()
      return false
    }
  }

  func handBack(sessionId: String, kind: String, laneId: String?, note: String? = nil, using sync: SyncService) async -> Bool {
    let key = "\(sessionId)|\(kind)"
    guard !busyKeys.contains(key) else { return false }
    busyKeys.insert(key)
    lastError = nil
    defer { busyKeys.remove(key) }
    do {
      try await sync.handBackChatTool(chatSessionId: sessionId, kind: kind, note: nonEmptyTrimmed(note))
      ADEHaptics.success()
      await refresh(sessionId: sessionId, laneId: laneId, using: sync)
      return true
    } catch {
      lastError = SyncUserFacingError.message(for: error)
      ADEHaptics.error()
      return false
    }
  }
}
