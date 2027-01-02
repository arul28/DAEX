import Combine
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import AVKit

enum WorkSessionNavigationChrome {
  case pushedDetail
  case embedded
  /// A chat shown in a wide display's detail column: the same glass header as a
  /// pushed chat, but Back clears the column's selection and the root tab bar
  /// stays visible.
  case column
}

extension WorkSessionNavigationChrome: Equatable {}

/// True for archived legacy Cursor chats (`provider == "cursor"` or `toolType == "cursor"`).
/// These chats are strictly read-only: no live sends or in-place mutations, only
/// reading history and continuing in Grok Build via `chat.handoff`.
func workIsRetiredCursorChat(provider: String?, toolType: String?) -> Bool {
  provider?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "cursor"
    || toolType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "cursor"
}

/// Resolves the Grok Build target model when continuing an archived Cursor chat,
/// matching desktop (`AgentChatPane.tsx`): prefer the default Grok Build model
/// when available on that computer, otherwise the first available `xai/` model.
func workRetiredCursorGrokTargetModelId(from availableModelIds: [String]) -> String? {
  let defaultGrok = workDefaultCatalogModelId(provider: "grok")
  if let defaultGrok, availableModelIds.contains(where: { workModelIdsEquivalent($0, defaultGrok) }) {
    return defaultGrok
  }
  return availableModelIds.first(where: { $0.hasPrefix("xai/") })
}

/// Distinguishes a successfully loaded catalog with no Grok Build models
/// (`.connectRequired`) from a failed or unavailable catalog read
/// (`.catalogUnavailable`) so archived Cursor continuation never misreports
/// a transient read error as a missing Grok Build login.
enum WorkRetiredCursorGrokTargetResolution: Equatable {
  case target(String)
  case connectRequired
  case catalogUnavailable

  static func resolve(_ result: Result<[String]?, Error>) -> Self {
    switch result {
    case .failure:
      return .catalogUnavailable
    case .success(let availableModelIds):
      guard let availableModelIds else { return .catalogUnavailable }
      if let target = workRetiredCursorGrokTargetModelId(from: availableModelIds) {
        return .target(target)
      }
      return .connectRequired
    }
  }
}

func workChatCanSendMessages(
  isLive: Bool,
  hostReachable: Bool,
  chatSendQueueable: Bool
) -> Bool {
  isLive && (hostReachable || chatSendQueueable)
}

func workChatSendWillQueueMessage(
  isLive: Bool,
  hostReachable: Bool,
  chatSendQueueable: Bool
) -> Bool {
  isLive && !hostReachable && chatSendQueueable
}

/// Recovery is the host's capability and nothing else's: a recovery card
/// carries its own source session id, so no view-level state may hide an
/// action the paired host supports.
func workChatCodexRecoveryAvailable(hostSupportsRecovery: Bool) -> Bool {
  hostSupportsRecovery
}

func workChatShouldSteerActiveTurn(
  session: TerminalSessionSummary?,
  summary: AgentChatSessionSummary?
) -> Bool {
  normalizedWorkChatSessionStatus(session: session, summary: summary) == "active"
}

func workChatIsManualCompactCommand(_ text: String) -> Bool {
  let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
  let lowered = trimmed.lowercased()
  if lowered == "/compact" { return true }
  guard lowered.hasPrefix("/compact") else { return false }
  let rest = trimmed.dropFirst("/compact".count)
  return rest.first?.isWhitespace == true
}

func workChatBlocksManualCompactSend(
  text: String,
  shouldSteer: Bool,
  turnHintActive: Bool
) -> Bool {
  workChatIsManualCompactCommand(text) && (shouldSteer || turnHintActive)
}

/// Which atomic dispatch modes an already-staged message can be promoted into
/// on this session. Read off `WorkActiveSendCapability` — the hand mirror of
/// the desktop's `ACTIVE_TURN_DISPATCH_MODES` — rather than restated here, so
/// the staged strip and the composer's split send button can never disagree.
func workChatManualSteerDispatchModes(
  session: TerminalSessionSummary?,
  summary: AgentChatSessionSummary?,
  hostSupportsOpenCodeSteer: Bool,
  hostHasProviderProfiles: Bool = false
) -> [WorkActiveSendMode] {
  let provider = summary?.provider ?? workChatProviderFamilyFromToolType(session?.toolType)
  guard let provider else { return [] }
  return WorkActiveSendCapability.forSession(
    provider: provider,
    runsInCloud: false,
    hostSupportsOpenCodeSteer: hostSupportsOpenCodeSteer,
    hostHasProviderProfiles: hostHasProviderProfiles
  ).atomicDispatchModes
}

/// iOS half of desktop `queuedSteersCanReorder`: ADE holds the staged queue
/// (and can reorder it) for every provider except Codex, OpenCode and Muse,
/// which keep their own.
func workChatQueuedSteersCanReorder(
  session: TerminalSessionSummary?,
  summary: AgentChatSessionSummary?
) -> Bool {
  guard let provider = summary?.provider ?? workChatProviderFamilyFromToolType(session?.toolType) else {
    return false
  }
  return provider != "codex" && provider != "opencode" && provider != "muse"
}


/// The `dispatchMode` that rides `chat.steer` itself, so a busy host dispatches
/// the message in the same round-trip instead of staging it and waiting for a
/// second `chat.dispatchSteer` call. This is the desktop contract, and the
/// strings are the desktop's exactly — the host rejects anything else.
///
/// Nil means "stage it", which covers the queue mode, a provider with no
/// mid-turn channel, and a host too old to promote at all. Resolving it once,
/// up front, is what keeps the "turn was already active" resend from quietly
/// downgrading a Send-now tap into a staged message.
func workChatAtomicSteerDispatchMode(
  deliveryMode: WorkActiveSendMode,
  dispatchModes: [WorkActiveSendMode]
) -> String? {
  guard deliveryMode != .queue, dispatchModes.contains(deliveryMode) else { return nil }
  return deliveryMode.rawValue
}

func latestActiveTurnId(from transcript: [WorkChatEnvelope]) -> String? {
  for envelope in sortedWorkChatEnvelopes(transcript).reversed() {
    switch envelope.event {
    case .assistantText(_, let turnId, _),
         .activity(_, _, let turnId),
         .userMessage(_, _, let turnId, _, _, _):
      if let turnId, !turnId.isEmpty { return turnId }
    case .status(_, _, let turnId):
      if let turnId, !turnId.isEmpty { return turnId }
    default:
      continue
    }
  }
  return nil
}

func transcriptContainsResolvedSteer(_ transcript: [WorkChatEnvelope], steer: WorkPendingSteerModel) -> Bool {
  let steerId = steer.id
  let normalizedSteerText = normalizedQueuedSteerText(steer.text)
  for envelope in sortedWorkChatEnvelopes(transcript).reversed() {
    switch envelope.event {
    case .userMessage(_, _, _, let candidate, let deliveryState, _):
      guard candidate == steerId else { continue }
      return deliveryState != "queued"
    case .systemNotice(_, let message, _, _, let candidate):
      guard candidate == steerId else { continue }
      return workSystemNoticeResolvesQueuedSteer(message)
    default:
      continue
    }
  }
  guard !normalizedSteerText.isEmpty else { return false }
  for envelope in sortedWorkChatEnvelopes(transcript).reversed() {
    guard case .userMessage(let text, _, _, let candidate, let deliveryState, _) = envelope.event,
          normalizedQueuedSteerText(text) == normalizedSteerText
    else { continue }
    return candidate != steerId || deliveryState != "queued"
  }
  return false
}

func workChatTranscriptPreferenceStatus(
  sessionStatus: String,
  liveTurnActiveHint: Bool?
) -> String {
  if liveTurnActiveHint == false && sessionStatus == "active" {
    return "idle"
  }
  return sessionStatus
}

func workChatErrorIndicatesActiveTurn(_ error: Error) -> Bool {
  let message = (error as NSError).localizedDescription.lowercased()
  return message.contains("turn already active")
    || message.contains("turn is already active")
    || message.contains("already active")
}

/// True when the host refused the requested `dispatchMode` outright.
///
/// A paired host older than this client advertises `chat.dispatchSteer` but
/// can still reject `"inline"`, because the accepted modes come from its
/// own copy of `ACTIVE_TURN_DISPATCH_MODES`. The capability gate cannot see
/// that — it only knows whether the ACTION exists — so the send throws before
/// anything is queued and the two-step fallback, which only runs on a queued
/// reply, never gets a chance. Retrying once without the mode stages the
/// message instead of losing it.
func workChatErrorIndicatesUnsupportedDispatchMode(_ error: Error) -> Bool {
  let message = (error as NSError).localizedDescription.lowercased()
  return message.contains("active-turn dispatch mode")
}

/// True when a rejected `dispatchMode` should be retried as a staged send.
///
/// The CTO surface does not offer queue, so omitting the mode would auto-route
/// to interrupt — a cancel the user did not pick. Fail that send instead.
func workChatShouldStageAfterUnsupportedDispatchMode(liveRedirectOnly: Bool) -> Bool {
  !liveRedirectOnly
}

/// Whether a mounted chat destination owns a lane pull request at all.
///
/// The CTO chat (and any other caller passing `showsLaneActions: false`) reuses
/// this destination with a *synthetic* lane id, so resolving that lane would
/// hand back the project's primary-lane PR and render it as this chat's badge.
/// `showsLaneActions` turns off every lane-owned surface (PR items and issue
/// attach); the lookup and the composer badge read this policy instead.
struct WorkChatLanePrPolicy {
  var showsLaneActions: Bool

  /// Gate for every lane→PR lookup. False means no network or IPC work runs and
  /// the badge state stays empty.
  var resolvesLanePr: Bool { showsLaneActions }

  /// Gate for the PR badge handed to `WorkChatSessionView` above the composer.
  var rendersPrBadge: Bool { resolvesLanePr }
}

/// Non-volatile roster metadata slice for one open chat destination.
/// Deliberately excludes streaming `preview` and `lastActivityAt` ticks because
/// the open chat renders live transcript updates directly from `ChatThreadModel`.
struct WorkDestinationRemoteRosterMeta: Equatable {
  var title: String?
  var status: RemoteRosterChatStatus
  var provider: String?
  var model: String?
  var toolType: String?
  var identityKey: String?
  var sideChatSessionId: String?
  var sideChatTurnsBehind: Int?
  var sideChatAnswering: Bool?
  var spawnKind: AgentChatSpawnKind?
  var orchestrationParentSessionId: String?
  var savedSettings: [String: RemoteJSONValue]?

  init(_ chat: RemoteRosterChat) {
    self.title = chat.title
    self.status = chat.status
    self.provider = chat.provider
    self.model = chat.model
    self.toolType = chat.toolType
    self.identityKey = chat.identityKey
    self.sideChatSessionId = chat.sideChatSessionId
    self.sideChatTurnsBehind = chat.sideChatTurnsBehind
    self.sideChatAnswering = chat.sideChatAnswering
    self.spawnKind = chat.spawnKind
    self.orchestrationParentSessionId = chat.orchestrationParentSessionId
    self.savedSettings = chat.savedSettings
  }
}

/// Narrow, `Equatable` projection of `SyncService` state scoped strictly to one
/// open chat destination (`sessionId` / `laneId`).
///
/// `WorkSessionDestinationView` observes `SyncMenuSafePublisher.shared`, builds
/// this lightweight snapshot, and passes it into `WorkSessionDestinationContent`
/// gated by `SteadyView`. Background publishes from other machines, other
/// projects, or other streaming chats leave every field equal and stop before
/// `WorkSessionDestinationContent.body` or `WorkChatSessionView.body` runs.
struct WorkSessionDestinationSyncInputs: Equatable {
  var workspaceMachineKey: String?
  var isActiveProjectForContext: Bool
  var routedRemoteMachineKey: String?
  var remoteChatMachineKey: String?
  var isRemoteMachineChat: Bool
  var isOtherCheckoutChatOfOpenProject: Bool
  var chatMachineName: String?
  var threadKey: ChatThreadKey?
  var proofOwnerKey: WorkChatProofOwnerKey? = nil
  var botChatActive: Bool

  /// The sockets, for the reads and polls that need one now.
  var connectionIsConnected: Bool
  var connectionGeneration: UInt64 = 0
  var hostReachable: Bool
  /// The same link as the screen draws it (`SyncPresentedLink`), so a return
  /// to the app changes nothing on it.
  var showsHostLive: Bool
  var showsHostUnreachable: Bool
  var hostIsConnecting: Bool
  var transportHealth: SyncTransportHealth
  var shouldSuppressDomainHydrationNotices: Bool
  var remoteChatConnectionId: ObjectIdentifier?
  var remoteLinkRevision: UInt64 = 0
  var proofPeerLinks: Set<String> = []
  var hostDisplayName: String?
  /// Explicit target project on the workspace owner for `chat.modelCatalog`
  /// when this chat belongs to another project/checkout or an account project
  /// is currently workspace (`ADE-IOS-45`). Captured here so `SteadyView`
  /// invalidates whenever the open project or account-project scope changes.
  var modelPickerCatalogProject: SyncCatalogProject? = nil
  /// True for an open-checkout bot/scout chat while an account project tab is
  /// active so `SteadyView` invalidates whenever `isAccountProjectScope` flips.
  var modelPickerUsesPersonalScope: Bool = false

  var isCloudFleetKey: Bool
  var cloudAccountMachineKey: String?
  var chatSendsThroughCloudAccount: Bool
  var savedCloudCopyAccountKey: String?
  var cloudServerLastReadFailed: Bool
  var cloudServerInstance: CloudServerInstance?
  var cloudReplacementInstance: CloudServerInstance?
  /// The live borrowed computers, and the chats read for one that no list has:
  /// an open delete question (this chat's or its side chat's) names what goes.
  var borrowedInstances: [CloudServerInstance] = []
  var unlistedBorrowers: [String: UnlistedBorrower] = [:]
  var cloudWakeFailure: String?
  var cloudMachineIsWaking: Bool
  /// When the text came that wakes this scout's computer now.
  var scoutTextedAt: Date?
  var cloudFleetMachineIsLive: Bool
  var cloudMovedMachineKey: String?
  var cloudDeletedMachineKey: String?

  var cachedChatSummary: AgentChatSessionSummary?
  var remoteRosterMeta: WorkDestinationRemoteRosterMeta?
  var drawingLeadAvatar = false
  var reportingParentTitle: String?
  var threadComments: [ChatThreadComment]
  var threadCommentSaveStates: [String: ThreadCommentSaveState] = [:]
  var sideChatSessionId: String?
  var sideChatAnswering: Bool
  var sideChatTurnsBehind: Int
  var supportsSideChat: Bool

  var prsProjectionRevision: Int
  var prsRemoteRevision: Int
  /// What the account's overview lists as this lane's pull requests while its
  /// DAEX Cloud computer has no live link; 0 for every other chat.
  var cloudLanePrsRevision: Int
  var laneShareState: LaneShareHeaderState?
  var laneShareMenuTarget: LaneShareTarget?

  var composer: WorkComposerSyncInputs
  var account: WorkDestinationAccountInputs

  var capabilitiesMask: UInt64

  var supportsProofList: Bool { (capabilitiesMask & (1 << 44)) != 0 }

  @MainActor
  static func capture(
    syncService: SyncService,
    sessionId: String,
    initialSession: TerminalSessionSummary?,
    initialChatSummary: AgentChatSessionSummary?,
    lanes: [LaneSummary],
    chatContext: WorkChatCrossProjectContext?,
    personalChat: Bool,
    personalChatMachineKey: String?,
    showsLaneActions: Bool,
    sideChatParentSessionId: String?,
    observedLaneId: String
  ) -> WorkSessionDestinationSyncInputs {
    let trimmedSessionId = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    let workspaceMachineKey = syncService.workspaceMachineKey
    let isActiveProjectForContext = chatContext.map {
      syncService.isActiveProject(id: $0.projectId, rootPath: $0.projectRootPath)
    } ?? false
    let routedRemoteMachineKey = syncService.routedRemoteMachineChat(trimmedSessionId)?.machineKey
    let remoteChatMachineKey = syncService.remoteChatMachineKey(sessionId: sessionId)
    let contextMachineKey = personalChat ? personalChatMachineKey : chatContext?.machineKey
    let isRemoteMachineChat = contextMachineKey.map { $0 != workspaceMachineKey } ?? false
    let isCrossProject = isRemoteMachineChat || hubChatIsForeignProject(
      context: chatContext,
      ownerIsActive: isActiveProjectForContext
    )
    let isRemoteOnlyChat = isCrossProject || personalChat
    let isOtherCheckoutChatOfOpenProject: Bool = {
      guard isCrossProject, let context = chatContext, let machineKey = context.machineKey ?? workspaceMachineKey else { return false }
      return syncService.isCheckoutOfActiveProject(
        machineKey: machineKey,
        projectId: context.projectId,
        rootPath: context.projectRootPath
      )
    }()
    let threadKey = syncService.chatThreadKey(for: sessionId)
    let savedCloudCopyAccountKey = threadKey.flatMap { syncService.savedCloudChatAccountKey(forThreadKey: $0) }
    let showsHostLive = syncService.chatHostShowsLive(sessionId: sessionId)
    let sessionCloudMachineKey: String? = personalChat
      ? (personalChatMachineKey ?? remoteChatMachineKey)
      : (chatContext?.machineKey ?? remoteChatMachineKey ?? workspaceMachineKey)
    let isCloudFleetKey = sessionCloudMachineKey.map { syncService.isCloudFleetKey($0) } ?? false
    let isProjectCloudFleetKey = !personalChat && isCloudFleetKey
    let remoteConnection = syncService.remoteChatConnection(for: sessionId)
    let cachedSummary = syncService.chatSummaryCache[sessionId]
    let needsRemoteRosterLookup = isCrossProject
      || routedRemoteMachineKey != nil
      || isProjectCloudFleetKey
      || (cachedSummary == nil && initialChatSummary == nil)
    let remoteRosterChat = needsRemoteRosterLookup
      ? syncService.remoteMachineRosterChat(sessionId: sessionId)
      : nil
    let remoteRosterMeta = remoteRosterChat.map(WorkDestinationRemoteRosterMeta.init)
    let effectiveSummary = cachedSummary ?? initialChatSummary
    let reportingParentTitle: String? = workParentChatRowId(
      effectiveSummary?.orchestrationParentSessionId ?? remoteRosterMeta?.orchestrationParentSessionId
    ).flatMap { parentId in
      syncService.chatSummaryCache[parentId]?.title
        ?? syncService.remoteMachineRosterChat(sessionId: parentId)?.title
    }
    let supportsComments = syncService.supportsThreadComments(sessionId: sessionId)
    let threadComments = supportsComments ? syncService.threadComments(sessionId: sessionId) : []
    let isSideChatSurface = sideChatParentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
    let sideChatSessionId: String? = (!isSideChatSurface && !personalChat)
      ? syncService.sideChatSessionId(forMainSession: sessionId, summary: effectiveSummary)
      : nil
    let sideChatStatus = (!isSideChatSurface && !personalChat)
      ? syncService.sideChatStatus(forMainSession: sessionId, summary: effectiveSummary, session: initialSession)
      : (answering: false, turnsBehind: 0)
    let supportsSideChat = !isSideChatSurface && !personalChat
      && syncService.supportsSideChat(mainSessionId: sessionId)

    let rawLaneId = observedLaneId.isEmpty ? (initialSession?.laneId ?? "") : observedLaneId
    let trimmedLaneId = rawLaneId.trimmingCharacters(in: .whitespacesAndNewlines)
    let shareLaneId: String? = {
      guard !personalChat, showsLaneActions, !trimmedLaneId.isEmpty else { return nil }
      if isRemoteOnlyChat && !isOtherCheckoutChatOfOpenProject { return nil }
      let remoteKey = workChatLaneMachineKey(
        registered: remoteChatMachineKey,
        context: chatContext,
        isRemoteMachineChat: isRemoteMachineChat,
        isOtherCheckout: isOtherCheckoutChatOfOpenProject,
        workspaceMachineKey: workspaceMachineKey
      )
      if let remoteKey {
        if let tagged = workParseRemoteLaneId(trimmedLaneId) {
          return tagged.machineKey == remoteKey ? syncService.laneId(trimmedLaneId, ofChat: sessionId) : nil
        }
        return syncService.laneId(workRemoteLaneId(machineKey: remoteKey, laneId: trimmedLaneId), ofChat: sessionId)
      }
      return trimmedLaneId
    }()
    let laneShareState: LaneShareHeaderState?
    let laneShareMenuTarget: LaneShareTarget?
    if let shareLaneId {
      let lane = syncService.laneShareChatLane(laneId: shareLaneId, laneName: initialSession?.laneName ?? "", in: lanes)
      laneShareState = syncService.laneShareHeaderState(for: lane)
      laneShareMenuTarget = syncService.laneShareMenuTarget(for: lane)
    } else {
      laneShareState = nil
      laneShareMenuTarget = nil
    }

    var caps: UInt64 = 0
    if personalChat {
      if syncService.supportsRemoteAction("personalChats.send") { caps |= 1 << 0 }
      if syncService.isRemoteActionQueueable("personalChats.send") { caps |= 1 << 1 }
      if syncService.supportsViewerRemoteAction("personalChats.saveTempAttachment") { caps |= 1 << 24 }
      if syncService.canInvokeChatRemoteAction("chat.modelCatalog", sessionId: sessionId) { caps |= 1 << 26 }
      if syncService.canInvokeChatRemoteAction("chat.updateSession", sessionId: sessionId) { caps |= 1 << 27 }
    } else {
      if syncService.supportsChatRemoteAction("chat.send", sessionId: sessionId) { caps |= 1 << 2 }
      if syncService.isChatRemoteActionQueueable("chat.send", sessionId: sessionId) { caps |= 1 << 3 }
      if syncService.supportsViewerRemoteAction("chat.saveTempAttachment") { caps |= 1 << 25 }
    }
    if syncService.supportsChatRemoteAction("chat.dispatchSteer", sessionId: sessionId) { caps |= 1 << 4 }
    if syncService.supportsOpenCodeInboxSteer { caps |= 1 << 5 }
    if syncService.supportsChatRemoteAction("chat.setGoal", sessionId: sessionId) { caps |= 1 << 6 }
    if syncService.supportsChatRemoteAction("chat.setCodexGoal", sessionId: sessionId) { caps |= 1 << 7 }
    if syncService.supportsChatRemoteAction("chat.setCodexGoalStatus", sessionId: sessionId) { caps |= 1 << 8 }
    if syncService.supportsChatRemoteAction("chat.clearCodexGoal", sessionId: sessionId) { caps |= 1 << 9 }
    if syncService.supportsChatRemoteAction("chat.editGoal", sessionId: sessionId) { caps |= 1 << 10 }
    if syncService.supportsChatRemoteAction("chat.pauseGoal", sessionId: sessionId)
      && syncService.supportsChatRemoteAction("chat.resumeGoal", sessionId: sessionId) {
      caps |= 1 << 11
    }
    if syncService.supportsChatRemoteAction("chat.clearGoal", sessionId: sessionId) { caps |= 1 << 12 }
    if syncService.supportsChatRemoteAction("chat.moveSteer", sessionId: sessionId) { caps |= 1 << 13 }
    // Only these ask it before they offer older messages.
    if isCrossProject, syncService.supportsSubscribedChatHistory(sessionId: sessionId) { caps |= 1 << 14 }
    if syncService.supportsChatRemoteAction("chat.recoverTurn", sessionId: sessionId)
      || syncService.supportsChatRemoteAction("chat.recoverCodexTurn", sessionId: sessionId) {
      caps |= 1 << 15
    }
    if syncService.supportsChatRemoteAction("chat.resolveUnprocessedMessage", sessionId: sessionId) { caps |= 1 << 16 }
    if syncService.supportsChatRemoteAction("chat.interruptWithQueueMode", sessionId: sessionId) { caps |= 1 << 17 }
    if syncService.supportsChatRemoteAction("chat.resumeUsageLimitNow", sessionId: sessionId) { caps |= 1 << 18 }
    if syncService.supportsChatRemoteAction("chat.continueUsageLimitOnAlternate", sessionId: sessionId) { caps |= 1 << 19 }
    if syncService.supportsSpawnKindUpdate { caps |= 1 << 20 }
    if supportsComments { caps |= 1 << 21 }
    if syncService.supportsCreatingThreadComments(sessionId: sessionId) { caps |= 1 << 22 }
    if syncService.supportsChatRemoteAction("chat.restoreCancelledQueue", sessionId: sessionId) { caps |= 1 << 23 }
    if showsLaneActions && !personalChat && !isCrossProject && !isRemoteMachineChat && !isSideChatSurface {
      if syncService.canInvokeChatRemoteAction("lanes.attachLinearIssueToSession", sessionId: sessionId) { caps |= 1 << 28 }
      if syncService.canInvokeChatRemoteAction("lanes.attachGitHubIssueToSession", sessionId: sessionId) { caps |= 1 << 29 }
      if syncService.supportsGitHubIssuesPane { caps |= 1 << 30 }
    }
    if syncService.supportsChatRemoteAction("chat.restartSession", sessionId: sessionId) { caps |= 1 << 31 }
    if !personalChat && syncService.supportsChatRemoteAction("cloudPhone.status", sessionId: sessionId) { caps |= 1 << 32 }
    if syncService.canInvokeChatRemoteAction("chat.cancelScheduledWork", sessionId: sessionId) { caps |= 1 << 33 }
    if syncService.canInvokeChatRemoteAction("chat.setScheduledWorkPaused", sessionId: sessionId) { caps |= 1 << 34 }
    if syncService.canInvokeChatRemoteAction("chat.backgroundCommand", sessionId: sessionId) { caps |= 1 << 35 }
    if syncService.canInvokeChatRemoteAction("chat.stopTask", sessionId: sessionId) { caps |= 1 << 36 }
    if syncService.crossMachineHandoffActionAvailable("chat.cancelCrossMachineHandoff", sessionId: sessionId) { caps |= 1 << 37 }
    if syncService.crossMachineHandoffActionAvailable("chat.acknowledgeCrossMachineHandoff", sessionId: sessionId) { caps |= 1 << 38 }
    if syncService.crossMachineHandoffActionAvailable("chat.resolveCrossMachineBatchMoveApproval", sessionId: sessionId) { caps |= 1 << 39 }
    if syncService.supportsChatRemoteAction("chat.reactToMessage", sessionId: sessionId) { caps |= 1 << 40 }
    if !trimmedLaneId.isEmpty && syncService.supportsAppControlStream(laneId: trimmedLaneId) { caps |= 1 << 41 }
    if !trimmedLaneId.isEmpty && syncService.supportsMacDesktopStream(laneId: trimmedLaneId) { caps |= 1 << 42 }
    if syncService.supportsPrChatWatch { caps |= 1 << 43 }
    if !personalChat && syncService.supportsChatProofList(sessionId: sessionId) { caps |= 1 << 44 }

    let isWorkspaceModelPickerHost = savedCloudCopyAccountKey == nil
      && !isRemoteMachineChat
      && remoteConnection == nil
      && !syncService.isRemoteMachineChat(sessionId: sessionId)
    let modelPickerCatalogProject = workModelPickerCatalogProject(
      isPersonalChat: personalChat,
      isWorkspaceOwner: isWorkspaceModelPickerHost,
      workspaceMachineKey: workspaceMachineKey,
      chatContext: chatContext,
      commandScope: syncService.chatCommandScope(for: sessionId),
      isAccountProjectScope: syncService.isAccountProjectScope,
      isActiveProject: { syncService.isActiveProject(id: $0, rootPath: $1) }
    )

    let botChatActive = syncService.botChatId(for: sessionId) != nil
    let proofOwnerKey = personalChat ? nil : syncService.chatProofRoute(for: sessionId)?.ownerKey
    return WorkSessionDestinationSyncInputs(
      workspaceMachineKey: workspaceMachineKey,
      isActiveProjectForContext: isActiveProjectForContext,
      routedRemoteMachineKey: routedRemoteMachineKey,
      remoteChatMachineKey: remoteChatMachineKey,
      isRemoteMachineChat: isRemoteMachineChat,
      isOtherCheckoutChatOfOpenProject: isOtherCheckoutChatOfOpenProject,
      chatMachineName: syncService.chatMachineName(sessionId: sessionId),
      threadKey: threadKey,
      proofOwnerKey: proofOwnerKey,
      botChatActive: botChatActive,
      connectionIsConnected: syncService.connectionState == .connected,
      connectionGeneration: syncService.connectionGeneration,
      hostReachable: syncService.chatHostHasLink(sessionId: sessionId),
      showsHostLive: showsHostLive,
      showsHostUnreachable: isRemoteMachineChat
        ? !showsHostLive
        : !showsHostLive && syncService.connectionState.isHostUnreachable,
      hostIsConnecting: isRemoteMachineChat
        ? remoteConnection?.phase == .connecting
        : syncService.connectionState == .connecting,
      transportHealth: showsHostLive ? .connected : syncService.connectionHealth.transport,
      shouldSuppressDomainHydrationNotices: syncService.shouldSuppressDomainHydrationNotices,
      remoteChatConnectionId: remoteConnection.map(ObjectIdentifier.init),
      remoteLinkRevision: remoteConnection?.linkRevision ?? 0,
      proofPeerLinks: personalChat ? [] : syncService.proofPeerLinks,
      hostDisplayName: remoteConnection?.hostName ?? syncService.hostName,
      modelPickerCatalogProject: modelPickerCatalogProject,
      modelPickerUsesPersonalScope: botChatActive && syncService.isAccountProjectScope,
      isCloudFleetKey: isCloudFleetKey,
      cloudAccountMachineKey: isCloudFleetKey
        ? sessionCloudMachineKey.flatMap { syncService.cloudAccountMachineKey(fleetKey: $0) }
        : nil,
      chatSendsThroughCloudAccount: !personalChat && syncService.chatSendsThroughCloudAccount(sessionId: sessionId),
      savedCloudCopyAccountKey: savedCloudCopyAccountKey,
      cloudServerLastReadFailed: isCloudFleetKey && syncService.cloudServerLastReadFailed,
      cloudServerInstance: isCloudFleetKey ? syncService.cloudServerInstance(fleetKey: sessionCloudMachineKey) : nil,
      cloudReplacementInstance: isProjectCloudFleetKey ? syncService.cloudLaneReplacementInstance(fleetKey: sessionCloudMachineKey) : nil,
      borrowedInstances: syncService.liveBorrowedInstances,
      unlistedBorrowers: syncService.unlistedBorrowers,
      cloudWakeFailure: isProjectCloudFleetKey ? syncService.cloudWakeFailure(fleetKey: sessionCloudMachineKey) : nil,
      cloudMachineIsWaking: isProjectCloudFleetKey && (sessionCloudMachineKey.map { syncService.wakingCloudMachineKeys.contains($0) } ?? false),
      scoutTextedAt: syncService.scoutTextWake.flatMap { $0.botId == syncService.botChatId(for: sessionId) ? $0.since : nil },
      cloudFleetMachineIsLive: isProjectCloudFleetKey && (sessionCloudMachineKey.map { syncService.machineFleet?.isLive($0) == true } ?? false),
      cloudMovedMachineKey: syncService.cloudMovedChatContext(sessionId: sessionId, from: chatContext)?.machineKey,
      cloudDeletedMachineKey: syncService.cloudDeletedChatContext(
        sessionId: sessionId,
        fleetKey: sessionCloudMachineKey,
        from: chatContext
      )?.machineKey,
      cachedChatSummary: cachedSummary,
      remoteRosterMeta: remoteRosterMeta,
      drawingLeadAvatar: !syncService.pendingLeadGenerations.isEmpty
        && syncService.pendingLeadGenerations[syncService.leadOwner(of: trimmedSessionId).generationKey(trimmedSessionId)] != nil,
      reportingParentTitle: reportingParentTitle,
      threadComments: threadComments,
      threadCommentSaveStates: supportsComments ? syncService.threadCommentSaveStates(sessionId: sessionId) : [:],
      sideChatSessionId: sideChatSessionId,
      sideChatAnswering: sideChatStatus.answering,
      sideChatTurnsBehind: sideChatStatus.turnsBehind,
      supportsSideChat: supportsSideChat,
      prsProjectionRevision: (showsLaneActions && !personalChat) ? syncService.prsProjectionRevision : 0,
      prsRemoteRevision: (showsLaneActions && !personalChat) ? syncService.prsRemoteRevision : 0,
      cloudLanePrsRevision: (showsLaneActions && !personalChat)
        ? savedCloudCopyAccountKey.map { WorkSavedLanePrs.read(accountKey: $0, laneId: trimmedLaneId, sessionId: sessionId).hashValue } ?? 0
        : 0,
      laneShareState: laneShareState,
      laneShareMenuTarget: laneShareMenuTarget,
      composer: WorkComposerSyncInputs.capture(syncService: syncService, sessionId: sessionId),
      account: WorkDestinationAccountInputs.capture(
        syncService: syncService,
        sessionId: sessionId,
        fleetKey: sessionCloudMachineKey,
        personalChat: personalChat
      ),
      capabilitiesMask: caps
    )
  }
}

/// What one chat draws from the account and from the mute list. The two stores
/// publish for every chat and every account read: observed inside the chat, each
/// of those ran the whole screen again.
struct WorkDestinationAccountInputs: Equatable {
  var isMuted: Bool
  var freeModels: CloudFreeModelsState?
  var adsMayShow: Bool
  var phoneOn: Bool
  var livePhoneId: String?
  var heldMessages: [CloudChatQueuedMessage]
  var laneState: CloudLaneState?
  var sendBlockedReason: String?
  /// The providers whose subscription runs in Cloud Chat (`CloudPlan.isOn`).
  var cloudPlans: [CloudPlanProvider]

  @MainActor
  static func capture(
    syncService: SyncService,
    sessionId: String,
    fleetKey: String?,
    personalChat: Bool
  ) -> WorkDestinationAccountInputs {
    let store = AccountCloudStore.shared
    let queueKey = fleetKey
      .flatMap { syncService.isCloudFleetKey($0) ? syncService.cloudAccountMachineKey(fleetKey: $0) : nil }
    return WorkDestinationAccountInputs(
      isMuted: PushNotificationService.shared.isSessionMuted(sessionId),
      freeModels: store.account?.freeModels,
      adsMayShow: cloudChatAdsMayShow(),
      phoneOn: store.account?.phoneOn == true,
      livePhoneId: store.account?.pricing?.phone?.phoneId,
      heldMessages: queueKey.map { store.threadMessages(machineKey: $0, chatId: sessionId) } ?? [],
      laneState: cloudLaneState(fleetKey: fleetKey, sync: syncService, store: store),
      sendBlockedReason: personalChat
        ? nil
        : cloudSendBlockedReason(fleetKey: fleetKey, sync: syncService, store: store),
      cloudPlans: fleetKey == nil ? [] : CloudPlanProvider.allCases.filter { CloudPlan.isOn($0.rawValue) }
    )
  }
}

extension SyncService {
  /// The chat's machine answers now: for the reads and polls that start by
  /// themselves and run again on connect.
  func chatHostHasLink(sessionId: String) -> Bool {
    if isRemoteMachineChat(sessionId: sessionId) {
      return remoteChatConnection(for: sessionId)?.isLive == true
    }
    return connectionState == .connected
  }

  /// `isLaneMachineConnected` for drawing and for what a tap may ask. The
  /// streams start and pause by the socket itself.
  func laneMachineShowsLive(laneId: String) -> Bool {
    if let remote = workParseRemoteLaneId(laneId), remote.machineKey != workspaceMachineKey {
      return machineFleet?.connection(for: remote.machineKey)?.presentedLink.showsLive == true
    }
    return presentedLink.showsLive
  }

  /// `chatHostHasLink` for drawing and for what a tap may ask: true through a
  /// return to the app, whose requests wait for the dial. Never for a read or a
  /// poll that needs the socket now.
  func chatHostShowsLive(sessionId: String) -> Bool {
    if isRemoteMachineChat(sessionId: sessionId) {
      return remoteChatConnection(for: sessionId)?.presentedLink.showsLive == true
    }
    return presentedLink.showsLive
  }
}

/// A chat's pull request as this phone last showed it, so the pill and the
/// header have it on the first frame of the next open. Kept with its lane: a
/// chat that moved lanes starts without one.
struct WorkChatLanePrMemory: Equatable {
  var laneId: String
  var tag: LanePrTag?
  var openPr: PullRequestListItem?
  var summary: PrSummary?
  var chatPrs: [PullRequestListItem] = []

  static func screen(sessionId: String) -> String { "chat-pr:\(sessionId)" }
}

/// What the phone already knows about a chat as it opens, read once: the first
/// frame draws it, and the reads that follow replace it in place.
struct WorkSessionDestinationOpening {
  var session: TerminalSessionSummary?
  var lanePr: WorkChatLanePrMemory?
  /// The chat's proof as this phone last listed it for this owner.
  var artifacts: [ComputerUseArtifactSummary] = []
  /// Cross-chat / out-of-page cited proof previously resolved for this owner.
  var citedProofArtifacts: [String: ComputerUseArtifactSummary] = [:]

  /// What the open project's computer last said about new pull requests.
  var prCreateCapabilities: PrCreateCapabilities?

  static let prCreateScreen = "chat-pr-create"
  static func artifactsScreen(sessionId: String) -> String { "chat-proof:\(sessionId)" }

  /// Kept by the view for its life. Not observed: it is filled while the body
  /// that needs it runs, and never changes after.
  @MainActor
  final class Memo {
    private var value: WorkSessionDestinationOpening?

    func value(_ make: () -> WorkSessionDestinationOpening) -> WorkSessionDestinationOpening {
      if let value { return value }
      let made = make()
      value = made
      return made
    }
  }

  @MainActor
  init(
    syncService: SyncService,
    inputs: WorkSessionDestinationSyncInputs,
    sessionId: String,
    initialSession: TerminalSessionSummary?,
    lanes: [LaneSummary],
    chatContext: WorkChatCrossProjectContext?,
    personalChat: Bool,
    showsLaneActions: Bool
  ) {
    let isRemoteOnly = personalChat || inputs.isRemoteMachineChat || hubChatIsForeignProject(
      context: chatContext,
      ownerIsActive: inputs.isActiveProjectForContext
    )
    session = initialSession ?? (isRemoteOnly ? nil : syncService.activeProjectRosterSession(sessionId: sessionId))
    if !personalChat, let ownerKey = inputs.proofOwnerKey,
       let cached = WorkChatProofMetadataCache.shared.cachedEntry(for: ownerKey) {
      artifacts = cached.artifacts
      citedProofArtifacts = cached.citedById
    }
    if inputs.showsHostLive {
      prCreateCapabilities = ScreenMemory.shared.value(Self.prCreateScreen, scope: syncService.screenScope)
    }
    guard let session, WorkChatLanePrPolicy(showsLaneActions: showsLaneActions).resolvesLanePr else { return }
    let headerMachineKey = workChatLaneMachineKey(
      registered: inputs.remoteChatMachineKey,
      context: chatContext,
      isRemoteMachineChat: inputs.isRemoteMachineChat,
      isOtherCheckout: inputs.isOtherCheckoutChatOfOpenProject,
      workspaceMachineKey: inputs.workspaceMachineKey
    )
    let rawLaneId = workChatHeaderLaneId(
      session: session,
      lanes: lanes,
      machineKey: headerMachineKey
    ).trimmingCharacters(in: .whitespacesAndNewlines)
    let laneId = headerMachineKey != nil ? syncService.laneId(rawLaneId, ofChat: session.id) : rawLaneId
    guard !laneId.isEmpty else { return }
    if let kept: WorkChatLanePrMemory = ScreenMemory.shared.value(
      WorkChatLanePrMemory.screen(sessionId: sessionId),
      scope: syncService.screenScope
    ), kept.laneId == laneId {
      lanePr = kept
      return
    }
    // The open project's repo only: its saved list says nothing about another.
    guard !personalChat, !isRemoteOnly || inputs.isOtherCheckoutChatOfOpenProject,
          let lane = lanes.first(where: { $0.id == laneId }),
          let tag = workChatResolveLanePr(
            lane: lane,
            pullRequests: [],
            remoteSummary: nil,
            githubPrs: syncService.cachedLaneGithubPrItems,
            saved: inputs.savedCloudCopyAccountKey.map {
              WorkSavedLanePrs.read(accountKey: $0, laneId: session.laneId, sessionId: sessionId, lane: lane)
            }
          ).tag
    else { return }
    lanePr = WorkChatLanePrMemory(laneId: laneId, tag: tag)
  }
}

/// The lane a chat's header acts on, as an id of the checkout that has the chat.
/// `machineKey` is `workChatLaneMachineKey`: that lane keeps its own id, since
/// `lanes` can hold a lane of the open project with the same name.
func workChatHeaderLaneId(
  session: TerminalSessionSummary,
  lanes: [LaneSummary],
  machineKey: String?
) -> String {
  guard let machineKey, !session.laneId.isEmpty else {
    return resolvedWorkNavigationLaneId(for: session, lanes: lanes)
  }
  guard workParseRemoteLaneId(session.laneId) == nil else { return session.laneId }
  return workRemoteLaneId(machineKey: machineKey, laneId: session.laneId)
}

/// The machine a chat's lane id names: another machine's, or the workspace owner's
/// for a chat of its other checkout of the open project. Nil for a chat of the
/// open project, whose lane ids are plain.
private func workChatLaneMachineKey(
  registered: String?,
  context: WorkChatCrossProjectContext?,
  isRemoteMachineChat: Bool,
  isOtherCheckout: Bool,
  workspaceMachineKey: String?
) -> String? {
  if let registered { return registered }
  if isRemoteMachineChat { return context?.machineKey }
  return isOtherCheckout ? workspaceMachineKey : nil
}

/// A chat's row in a computer's roster, in `projectId`'s project when the chat's
/// route names one: another copy there can have a chat with the same id.
private func workRemoteRosterRow(
  _ sessionId: String,
  on machine: MachineFleet.Machine,
  projectId: String?
) -> (project: RemoteRosterProject, chat: RemoteRosterChat)? {
  for project in machine.projects where projectId == nil || project.projectId == projectId {
    if let chat = project.chats.first(where: { $0.id == sessionId }) { return (project, chat) }
  }
  return nil
}

/// Non-observed throttle timestamp box so updating background refresh watermarks
/// never invalidates `WorkSessionDestinationContent.body`.
private final class WorkDestinationRefreshTimestamps {
  var lastSessionRowRefreshAt = Date.distantPast
  var lastArtifactRefreshAt = Date.distantPast
  /// Active concurrent `refreshArtifacts` invocations for this destination,
  /// refcounted so overlapping/cancelled callers never clear `artifactRefreshInFlight`
  /// early or strand the spinner.
  var activeArtifactRefreshCount = 0
  /// The chat's proof is being read (`artifactRefreshInFlight` is what shows it).
  var isReadingArtifacts = false
  /// Last `proofRefreshKey` handled so reconnects, capability arrivals, and
  /// ownership changes trigger a forced proof refresh while initial open uses
  /// a fresh owner-scoped cache hit when available.
  var lastProofRefreshKey: String? = nil
  /// Proof ids already observed in transcript frames for the current owner so
  /// streaming frames only trigger a refresh when a brand-new proof id appears.
  var seenFrameProofIds: Set<String> = []
  /// Cited ids that no connected computer had, asked again when one connects.
  var proofIdsNotFound: Set<String> = []
  /// See `WorkSessionDestinationContent.firstLinkAttemptRuns`.
  var linkAttemptEnded = false
  /// The chat's computer has answered for its details since this page opened.
  var hostSummaryWasRead = false
}

/// Thin observer shell for `WorkSessionDestinationContent`.
///
/// Subscribes to `SyncMenuSafePublisher.shared`, the account's cloud store and
/// the mute list, distills ONLY the narrow state slices relevant to
/// `sessionId`/`laneId` into `WorkSessionDestinationSyncInputs`, and hands them
/// to a steady `WorkSessionDestinationContent`. Unrelated background
/// publishes from other machines, projects, or streaming sessions short-circuit
/// at `WorkSessionDestinationContent.==` without re-evaluating the chat
/// hierarchy.
struct WorkSessionDestinationView: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  // Read by `WorkDestinationAccountInputs.capture`.
  @ObservedObject private var pushNotificationService = PushNotificationService.shared
  @ObservedObject private var accountCloud = AccountCloudStore.shared
  @ObservedObject private var cloudLaunches = AccountCloudLaunchStore.shared
  // The saved pull requests of a resting chat's lane (`cloudLanePrsRevision`).
  @ObservedObject private var cloudAtRest = CloudAtRestStore.shared
  // "Sign in again" on the chat's computer, from any screen (`cloudLaneState`).
  @ObservedObject private var computerActions = CloudComputerActions.shared

  let sessionId: String
  let initialOpeningPrompt: String?
  var initialOpeningPromptDispatchHandled = false
  var initialOpeningDeliveryState: String? = nil
  var initialOpeningAttachments: [AgentChatFileRef] = []
  let initialSession: TerminalSessionSummary?
  let initialChatSummary: AgentChatSessionSummary?
  let isLive: Bool
  let navigationChrome: WorkSessionNavigationChrome
  var showsLaneActions = true
  var navigationTitleOverride: String?
  var lanes: [LaneSummary] = []
  let lanesRenderSignature: Int
  var crossProjectContext: WorkChatCrossProjectContext?
  var personalChat = false
  var personalChatMachineKey: String?
  var compactComposer = false
  var liveRedirectOnlySends = false
  var sideChatParentSessionId: String?
  var duoPane: DuoWorkPaneModel?
  var duoPaneOpen = false
  var duoShowsSidebar = false
  var onDuoToggleSidebar: (() -> Void)?
  var onDuoBack: (() -> Void)?

  /// Mirrors cloud computer handoff (`followMovedCloudChat`) so the shell builds
  /// `WorkSessionDestinationSyncInputs` against the chat's current computer.
  @State private var followedCloudChat: WorkChatCrossProjectContext?
  @State private var steady = SteadyViewHolder<WorkSessionDestinationContent>()
  /// Mirrors the loaded session's `laneId` when `initialSession` starts nil.
  @State private var observedLaneId: String
  /// Synchronously attached warm thread model seeded once on destination init.
  @State private var seededThreadKey: ChatThreadKey?
  @State private var seededThreadModel: ChatThreadModel?
  @State private var seededArtifacts: [ComputerUseArtifactSummary]
  @State private var opening = WorkSessionDestinationOpening.Memo()

  @MainActor
  init(
    sessionId: String,
    initialOpeningPrompt: String?,
    initialOpeningPromptDispatchHandled: Bool = false,
    initialOpeningDeliveryState: String? = nil,
    initialOpeningAttachments: [AgentChatFileRef] = [],
    initialSession: TerminalSessionSummary?,
    initialChatSummary: AgentChatSessionSummary?,
    isLive: Bool,
    navigationChrome: WorkSessionNavigationChrome,
    showsLaneActions: Bool = true,
    navigationTitleOverride: String? = nil,
    lanes: [LaneSummary] = [],
    crossProjectContext: WorkChatCrossProjectContext? = nil,
    personalChat: Bool = false,
    personalChatMachineKey: String? = nil,
    compactComposer: Bool = false,
    liveRedirectOnlySends: Bool = false,
    sideChatParentSessionId: String? = nil,
    duoPane: DuoWorkPaneModel? = nil,
    duoPaneOpen: Bool = false,
    duoShowsSidebar: Bool = false,
    onDuoToggleSidebar: (() -> Void)? = nil,
    onDuoBack: (() -> Void)? = nil
  ) {
    let initStart = CACurrentMediaTime()
    defer { ScrollDiagnostics.shared.record(.destinationInit, since: initStart) }
    self.sessionId = sessionId
    self.initialOpeningPrompt = initialOpeningPrompt
    self.initialOpeningPromptDispatchHandled = initialOpeningPromptDispatchHandled
    self.initialOpeningDeliveryState = initialOpeningDeliveryState
    self.initialOpeningAttachments = initialOpeningAttachments
    self.initialSession = initialSession
    self.initialChatSummary = initialChatSummary
    self.isLive = isLive
    self.navigationChrome = navigationChrome
    self.showsLaneActions = showsLaneActions
    self.navigationTitleOverride = navigationTitleOverride
    self.lanes = lanes
    self.lanesRenderSignature = workLaneListRenderSignature(lanes)
    self.crossProjectContext = crossProjectContext
    self.personalChat = personalChat
    self.personalChatMachineKey = personalChatMachineKey
    self.compactComposer = compactComposer
    self.liveRedirectOnlySends = liveRedirectOnlySends
    self.sideChatParentSessionId = sideChatParentSessionId
    self.duoPane = duoPane
    self.duoPaneOpen = duoPaneOpen
    self.duoShowsSidebar = duoShowsSidebar
    self.onDuoToggleSidebar = onDuoToggleSidebar
    self.onDuoBack = onDuoBack

    _observedLaneId = State(initialValue: initialSession?.laneId ?? "")
    var initialKey: ChatThreadKey? = nil
    var initialModel: ChatThreadModel? = nil
    var initialArtifacts: [ComputerUseArtifactSummary] = []

    // The thread engine for this chat, synchronously: a warm chat's frame is
    // already there for the first render, a cold one starts its disk load now.
    // The scope is registered first so the key matches the one SyncService
    // routes this chat's frames to. Both calls are idempotent, so a re-init of
    // this struct costs a dictionary lookup.
    if let sync = SyncService.shared {
      if let sideChatParentSessionId {
        sync.adoptSideChatScope(sideSessionId: sessionId, mainSessionId: sideChatParentSessionId)
      }
      workRegisterChatCommandScope(
        sync,
        sessionId: sessionId,
        personalChat: personalChat,
        personalChatMachineKey: personalChatMachineKey,
        crossProjectContext: crossProjectContext
      )
      if let key = sync.chatThreadKey(for: sessionId) {
        ChatThreadSignposts.beginOpen(sessionId: sessionId)
        initialKey = key
        initialModel = sync.chatThreadRegistry.modelForFirstLayout(key)
      }
    }
    #if DEBUG
    if WorkRootPreviewFixture.active != nil, DuoWorkPreviewState.sessionId != nil,
       SyncService.shared?.chatThreadKey(for: sessionId) == nil {
      initialModel = DuoWorkPreviewState.plain
        ? workPreviewDuoPlainThreadModel(sessionId: sessionId)
        : workPreviewDuoThreadModel(sessionId: sessionId)
      if !DuoWorkPreviewState.plain {
        initialArtifacts = workPreviewDuoArtifacts()
      }
    }
    #endif
    _seededThreadKey = State(initialValue: initialKey)
    _seededThreadModel = State(initialValue: initialModel)
    _seededArtifacts = State(initialValue: initialArtifacts)
  }

  var body: some View {
    let syncService = syncPublishes.service
    let syncInputs = WorkSessionDestinationSyncInputs.capture(
      syncService: syncService,
      sessionId: sessionId,
      initialSession: initialSession,
      initialChatSummary: initialChatSummary,
      lanes: lanes,
      chatContext: followedCloudChat ?? crossProjectContext,
      personalChat: personalChat,
      personalChatMachineKey: personalChatMachineKey,
      showsLaneActions: showsLaneActions,
      sideChatParentSessionId: sideChatParentSessionId,
      observedLaneId: observedLaneId
    )
    steady(WorkSessionDestinationContent(
      syncService: syncService,
      syncInputs: syncInputs,
      opening: opening.value {
        WorkSessionDestinationOpening(
          syncService: syncService,
          inputs: syncInputs,
          sessionId: sessionId,
          initialSession: initialSession,
          lanes: lanes,
          chatContext: followedCloudChat ?? crossProjectContext,
          personalChat: personalChat,
          showsLaneActions: showsLaneActions
        )
      },
      followedCloudChat: $followedCloudChat,
      followedCloudChatSnapshot: followedCloudChat,
      observedLaneId: $observedLaneId,
      observedLaneIdSnapshot: observedLaneId,
      sessionId: sessionId,
      initialOpeningPrompt: initialOpeningPrompt,
      initialOpeningPromptDispatchHandled: initialOpeningPromptDispatchHandled,
      initialOpeningDeliveryState: initialOpeningDeliveryState,
      initialOpeningAttachments: initialOpeningAttachments,
      initialSession: initialSession,
      initialChatSummary: initialChatSummary,
      initialThreadKey: seededThreadKey,
      initialThreadModel: seededThreadModel,
      initialArtifacts: seededArtifacts,
      isLive: isLive,
      navigationChrome: navigationChrome,
      showsLaneActions: showsLaneActions,
      navigationTitleOverride: navigationTitleOverride,
      lanes: lanes,
      lanesRenderSignature: lanesRenderSignature,
      crossProjectContext: crossProjectContext,
      personalChat: personalChat,
      personalChatMachineKey: personalChatMachineKey,
      compactComposer: compactComposer,
      liveRedirectOnlySends: liveRedirectOnlySends,
      sideChatParentSessionId: sideChatParentSessionId,
      duoPane: duoPane,
      duoPaneOpen: duoPaneOpen,
      duoShowsSidebar: duoShowsSidebar,
      onDuoToggleSidebar: onDuoToggleSidebar,
      onDuoBack: onDuoBack
    ))
  }

  /// A fixture chat's stand-in stream; nil outside a fixture (and always in
  /// a release build).
  static func fixtureStagePreview(_ kind: LiveStage.Kind) -> LiveStagePreview? {
    #if DEBUG
    WorkRootPreviewFixture.active != nil ? liveStagePreview(kind) : nil
    #else
    nil
    #endif
  }

  #if DEBUG
  /// A fixture chat's stream: each viewer's drawn stand-in, no sync.
  static func liveStagePreview(_ kind: LiveStage.Kind) -> LiveStagePreview {
    switch kind {
    case .simulator:
      return .simulator(AppleDeviceViewerPreview(status: WorkProofPreviewData.toolChipsAppleStatus, mode: .watching))
    case .macDesktop:
      return .macDesktop(.watching)
    case .appControl:
      return .appControl(AppControlViewerPreview())
    case .browser:
      return .browser(.live)
    case .android:
      return .android(.running)
    case .cloudIphone:
      let json = #"{"access":"on","supported":true,"capabilities":["screenshot","tap","type"],"minutes":{"included":300,"used":42,"left":258},"phone":{"id":"preview-phone","state":"ready","device":"iphone","idleSeconds":120}}"#
      return .cloudIphone((try? JSONDecoder().decode(CloudIphoneStatus.self, from: Data(json.utf8))) ?? .off)
    }
  }
  #endif
}

/// Keeps a large value on the heap, so a copy of the struct that holds it copies
/// one pointer. `WorkSessionDestinationContent` is captured whole by dozens of
/// closures, and each capture is a copy on the 1 MB main-thread stack.
@propertyWrapper
final class WorkHeapBoxed<Value> {
  let wrappedValue: Value
  init(wrappedValue: Value) { self.wrappedValue = wrappedValue }
}

/// `@State` for a large optional value, kept on the heap: the screen is copied
/// whole into every closure that reads it, and a chat summary alone is 1.6 KB of
/// each copy. Setting nil over nil changes nothing, like `@State`.
@propertyWrapper
struct WorkBoxedState<Value>: DynamicProperty {
  @State private var box: WorkHeapBoxed<Value>?

  var wrappedValue: Value? {
    get { box?.wrappedValue }
    nonmutating set { box = newValue.map { WorkHeapBoxed(wrappedValue: $0) } }
  }

  var projectedValue: Binding<Value?> {
    Binding(get: { wrappedValue }, set: { wrappedValue = $0 })
  }
}

struct WorkSessionDestinationContent: View {
  /// Non-observed reference: `WorkSessionDestinationView` owns the subscription
  /// and gates re-evaluation through `syncInputs` + `SteadyView`.
  let syncService: SyncService
  /// Boxed, like the two `initial…` rows below: together they are 8 KB of every
  /// copy of this view.
  @WorkHeapBoxed var syncInputs: WorkSessionDestinationSyncInputs
  /// Not observed here: what the chat draws of it is in `syncInputs.account`.
  private var accountCloud: AccountCloudStore { .shared }
  @State var dismiss = SteadyDismiss()
  #if DEBUG
  @Environment(\.cliPreview) private var cliPreview
  #endif
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.duoLayout) private var duoLayout
  @Environment(\.duoWorkFamily) private var duoWorkFamily
  /// Set on the CTO thread only: its calm rendering and its live state.
  @Environment(\.ctoLiveModel) private var ctoLiveModel
  /// A scout's page opens its tools itself; every other chat uses `heldTools`.
  @Environment(\.workHeldTools) private var pageHeldTools
  @State private var heldTools = WorkHeldTools(kinds: ["browser", "screen", "ios", "android"])
  /// This chat's child chats as the Work list holds them. Chat Info lists a
  /// nested subagent only from here, and opens a child through its lane id.
  @Environment(\.workChatChildRoster) var chatChildRoster
  @Environment(\.workOpenCloudCliDraft) private var openCloudCliDraft
  /// On-demand lane sessions hydrated when this parent chat has settled
  /// subagents omitted from the compact Work list (`settledSubagentCount > 0`).
  @State private var hydratedLaneSubagentSessions: [TerminalSessionSummary] = []
  /// Memoized child roster merging `chatChildRoster` with `hydratedLaneSubagentSessions`
  /// so streaming updates never rebuild the roster or copy `chatSummaryCache`.
  @State private var mergedChatChildRoster: WorkChatChildRoster?
  /// A Lead's child chats as their own computers have them now: its footer
  /// shows their status lines, and the list's copy above stops while a chat
  /// covers it on a phone.
  @State private var liveLeadChildren: [String: TerminalSessionSummary] = [:]

  var effectiveChatChildRoster: WorkChatChildRoster {
    mergedChatChildRoster ?? chatChildRoster
  }

  @MainActor
  private func rebuildMergedChatChildRoster() {
    guard !hydratedLaneSubagentSessions.isEmpty, let parent = session ?? initialSession else {
      if mergedChatChildRoster != nil { mergedChatChildRoster = nil }
      return
    }
    var combined = [parent]
    var seen: Set<String> = [parent.id]
    // Prefer fresh lane rows fetched for Chat Info over the Work list's opening snapshot
    // so newly created shells and updated shell statuses appear immediately.
    for row in hydratedLaneSubagentSessions where seen.insert(row.id).inserted {
      combined.append(row)
    }
    for child in chatChildRoster.childrenById.values where seen.insert(child.id).inserted {
      combined.append(child)
    }
    for shell in chatChildRoster.shells where seen.insert(shell.id).inserted {
      combined.append(shell)
    }
    var scopedSummaries = chatChildRoster.summaries
    for row in combined {
      if let cached = syncService.chatSummaryCache[row.id] {
        scopedSummaries[row.id] = cached
      }
    }
    let localArchivedStorage = UserDefaults.standard.string(forKey: "ade.work.archivedSessionIds") ?? ""
    let archivedIds = resolvedWorkArchivedSessionIds(
      localStorage: localArchivedStorage,
      chatSummaries: scopedSummaries,
      sessions: combined,
      openPlace: syncService.place(ofSession: sessionId)
    )
    let next = workChatChildRoster(
      parentId: sessionId,
      sessions: combined,
      parentOnlySessions: chatChildRoster.parentOnlySessions,
      chatSummaries: scopedSummaries,
      archivedSessionIds: archivedIds,
      workspaceMachineKey: syncService.workspaceMachineKey,
      sharedChatIds: chatChildRoster.sharedChatIds,
      now: Date()
    )
    if mergedChatChildRoster != next {
      mergedChatChildRoster = next
    }
  }

  @Binding var followedCloudChat: WorkChatCrossProjectContext?
  let followedCloudChatSnapshot: WorkChatCrossProjectContext?
  @Binding var observedLaneId: String
  let observedLaneIdSnapshot: String
  let sessionId: String
  let initialOpeningPrompt: String?
  var initialOpeningPromptDispatchHandled = false
  var initialOpeningDeliveryState: String? = nil
  var initialOpeningAttachments: [AgentChatFileRef] = []
  @WorkHeapBoxed var initialSession: TerminalSessionSummary?
  @WorkHeapBoxed var initialChatSummary: AgentChatSessionSummary?
  let isLive: Bool
  let navigationChrome: WorkSessionNavigationChrome
  var showsLaneActions = true
  var navigationTitleOverride: String?
  /// Lanes forwarded to the chat composer for `@`-mention autocomplete.
  var lanes: [LaneSummary] = []
  /// Lanes are immutable for this mounted destination. Compute the render
  /// signature once instead of hashing every lane on each streaming update.
  let lanesRenderSignature: Int
  /// Set when this chat is opened from the hub as a cross-project "quick look":
  /// the session lives in a project OTHER than the phone's active one and
  /// streams read-only without a project switch. Nil for the ordinary
  /// same-project path. When set, transcript/streaming/sends route to that
  /// project (via the sync scope registered on appear) and active-project-only
  /// affordances (local DB row observation, lane presence, PR badges, proof
  /// artifacts) are gated off — the existing full-detail path is untouched.
  var crossProjectContext: WorkChatCrossProjectContext?
  /// Where this chat lives now: the computer it moved to, else the route's.
  var chatContext: WorkChatCrossProjectContext? { followedCloudChat ?? crossProjectContext }
  /// Machine-scoped, projectless conversation. Uses the same transcript and
  /// composer as Work while routing every chat operation through
  /// `personalChats.*` and hiding project-only chrome.
  var personalChat = false
  var personalChatMachineKey: String?
  /// CTO uses the Work transcript pipeline with a single-line voice/send
  /// composer. Model, reasoning, fast mode, and identity live in CTO settings.
  var compactComposer = false
  /// CTO again: that session may never queue a message, because the host turns
  /// a queued delivery on it into a live redirect. Kept separate from
  /// `showsLaneActions` and `compactComposer` so none of the three drifts into
  /// standing for the others.
  var liveRedirectOnlySends = false
  /// Set when this destination shows a side chat (`/side`) inside its main
  /// chat's panel: the main chat's id. The side chat is read-only on its main
  /// chat's model, so the composer hides those controls, and it has no lane
  /// chrome of its own.
  var sideChatParentSessionId: String?
  /// The Work tab's tools column, when this chat is shown in a wide display's
  /// detail column. Nil for every pushed chat, so phone layouts never mount it.
  var duoPane: DuoWorkPaneModel?
  /// Mirrors `duoPane?.isOpen` so the equatable gate below re-lays out when the
  /// pane opens or closes (the model itself is not Equatable).
  var duoPaneOpen = false
  /// Wide column only: whether the sessions column is showing beside this chat,
  /// so the header's sidebar toggle can name what it will do.
  var duoShowsSidebar = false
  /// Wide column only: shows or hides the sessions column. This is the header's
  /// leading control; a split has nothing to go back to, so there is no chevron.
  var onDuoToggleSidebar: (() -> Void)?
  /// Wide column only: empties the column when the chat is deleted.
  var onDuoBack: (() -> Void)?

  init(
    syncService: SyncService,
    syncInputs: WorkSessionDestinationSyncInputs,
    opening: WorkSessionDestinationOpening,
    followedCloudChat: Binding<WorkChatCrossProjectContext?>,
    followedCloudChatSnapshot: WorkChatCrossProjectContext?,
    observedLaneId: Binding<String>,
    observedLaneIdSnapshot: String,
    sessionId: String,
    initialOpeningPrompt: String?,
    initialOpeningPromptDispatchHandled: Bool,
    initialOpeningDeliveryState: String?,
    initialOpeningAttachments: [AgentChatFileRef],
    initialSession: TerminalSessionSummary?,
    initialChatSummary: AgentChatSessionSummary?,
    initialThreadKey: ChatThreadKey?,
    initialThreadModel: ChatThreadModel?,
    initialArtifacts: [ComputerUseArtifactSummary],
    isLive: Bool,
    navigationChrome: WorkSessionNavigationChrome,
    showsLaneActions: Bool,
    navigationTitleOverride: String?,
    lanes: [LaneSummary],
    lanesRenderSignature: Int,
    crossProjectContext: WorkChatCrossProjectContext?,
    personalChat: Bool,
    personalChatMachineKey: String?,
    compactComposer: Bool,
    liveRedirectOnlySends: Bool,
    sideChatParentSessionId: String?,
    duoPane: DuoWorkPaneModel?,
    duoPaneOpen: Bool,
    duoShowsSidebar: Bool,
    onDuoToggleSidebar: (() -> Void)?,
    onDuoBack: (() -> Void)?
  ) {
    self.syncService = syncService
    _syncInputs = WorkHeapBoxed(wrappedValue: syncInputs)
    _followedCloudChat = followedCloudChat
    self.followedCloudChatSnapshot = followedCloudChatSnapshot
    _observedLaneId = observedLaneId
    self.observedLaneIdSnapshot = observedLaneIdSnapshot
    self.sessionId = sessionId
    self.initialOpeningPrompt = initialOpeningPrompt
    self.initialOpeningPromptDispatchHandled = initialOpeningPromptDispatchHandled
    self.initialOpeningDeliveryState = initialOpeningDeliveryState
    self.initialOpeningAttachments = initialOpeningAttachments
    _initialSession = WorkHeapBoxed(wrappedValue: initialSession)
    _initialChatSummary = WorkHeapBoxed(wrappedValue: initialChatSummary)
    self.isLive = isLive
    self.navigationChrome = navigationChrome
    self.showsLaneActions = showsLaneActions
    self.navigationTitleOverride = navigationTitleOverride
    self.lanes = lanes
    self.lanesRenderSignature = lanesRenderSignature
    self.crossProjectContext = crossProjectContext
    self.personalChat = personalChat
    self.personalChatMachineKey = personalChatMachineKey
    self.compactComposer = compactComposer
    self.liveRedirectOnlySends = liveRedirectOnlySends
    self.sideChatParentSessionId = sideChatParentSessionId
    self.duoPane = duoPane
    self.duoPaneOpen = duoPaneOpen
    self.duoShowsSidebar = duoShowsSidebar
    self.onDuoToggleSidebar = onDuoToggleSidebar
    self.onDuoBack = onDuoBack

    _session = State(initialValue: opening.session)
    if let lanePr = opening.lanePr {
      _lanePrTag = State(initialValue: lanePr.tag)
      _laneOpenPr = State(initialValue: lanePr.openPr)
      _lanePrSummary = State(initialValue: lanePr.summary)
      _laneChatPrs = State(initialValue: lanePr.chatPrs)
      // The first resolve is then a second look at the same lane, which
      // replaces what is shown instead of clearing it.
      _lastResolvedPrLaneId = State(initialValue: lanePr.laneId)
    }
    _chatSummary = State(initialValue: initialChatSummary)
    _lastKnownChatSummary = State(initialValue: initialChatSummary)
    _threadKey = State(initialValue: initialThreadKey)
    _threadModel = State(initialValue: initialThreadModel)
    _artifacts = State(initialValue: initialArtifacts.isEmpty ? opening.artifacts : initialArtifacts)
    _citedProofArtifacts = State(initialValue: initialArtifacts.isEmpty ? opening.citedProofArtifacts : [:])
    _prCreateCapabilities = State(initialValue: opening.prCreateCapabilities)
  }

  /// Whether this view is a cross-project "quick look" (see `crossProjectContext`).
  /// Becomes false once the background Hub activate commits, so Send/approve
  /// and history paging switch to the active-project path without remounting.
  var isCrossProject: Bool {
    // A chat on another machine never becomes "active": its project id can
    // equal a project id on the workspace owner (the id hashes the path).
    if isRemoteMachineChat { return true }
    return hubChatIsForeignProject(
      context: chatContext,
      ownerIsActive: chatContext.map {
        syncService.isActiveProject(id: $0.projectId, rootPath: $0.projectRootPath)
      } ?? false
    )
  }
  var isRemoteOnlyChat: Bool { isCrossProject || personalChat }
  /// The chat lives on another paired machine (see `WorkChatCrossProjectContext.machineKey`).
  var isRemoteMachineChat: Bool {
    guard let machineKey = personalChat ? personalChatMachineKey : chatContext?.machineKey else { return false }
    return machineKey != syncService.workspaceMachineKey
  }
  /// The other machine the CTO tab's chat lives on. That tab registers the
  /// chat's machine with the sync service (`ensureCtoSession`) and passes no
  /// cross-project context, so `isRemoteMachineChat` reads false there.
  var registeredRemoteMachineKey: String? {
    syncService.routedRemoteMachineChat(sessionId.trimmingCharacters(in: .whitespacesAndNewlines))?.machineKey
  }
  /// Single gate for lane→PR work in this destination. See `WorkChatLanePrPolicy`.
  var resolvesLanePr: Bool {
    WorkChatLanePrPolicy(showsLaneActions: showsLaneActions).resolvesLanePr
  }

  @State var session: TerminalSessionSummary?
  /// The wide chat column's width, in whole points: whether the chat's PR
  /// fits beside its title in the header.
  @State var duoColumnWidth: CGFloat = 0
  @State var chatSummary: AgentChatSessionSummary?
  @State var chatSummaryRefreshGeneration = 0
  /// The live model change (`SyncService.chatLiveModelChanges`) this view's
  /// summary already holds: applied by the reconcile, or older than a fetch.
  @State var appliedLiveModelChangeStamp = 0
  /// The last title another computer's roster gave this chat (see
  /// `followRemoteRosterTitle`).
  @State private var remoteRosterTitleSeen: String?
  /// Pricing v3: the live cloud iPhone this chat holds (`cloudHeldPhoneId`), read
  /// again when the account's live phone changes and after each turn (a turn
  /// is when a chat takes the phone); nil with none.
  @State var sponsoredHeldPhoneId: String?
  /// The DAEX Free Models sheet a send opened; `sendMessage` waits for its answer.
  @State var freeModelsAsk: WorkCloudFreeModelsAsk?
  @State var askingFreeModels = false
  /// The DAEX Free Model a send stopped on because ads are off (`WorkFreeModelsAdsOffCard`).
  @State var adsOffModelId: String?
  /// Counts this chat's finished turns, so the held phone is read again after each.
  @State private var sponsoredTurnsEnded = 0
  // Last non-nil summary this mounted instance ever observed. The composer's
  // model-picker + permission-mode row is gated on `summary.isAvailable`, so a
  // momentary nil summary would blank those controls mid-session. This latch
  // (plus the sync cache) backstops the coalesce in `composerChatSummary` so
  // once the controls have rendered they never disappear while the view stays
  // mounted.
  @State var lastKnownChatSummary: AgentChatSessionSummary?
  /// This chat's thread engine face (see `ChatThreadModel`). Every transcript
  /// the destination reads — echo reconciliation, steer reconciliation, the
  /// subagent roster — comes from its frame. Nil only without a SyncService.
  @State var threadModel: ChatThreadModel?
  @State var threadKey: ChatThreadKey?
  /// Whether this mounted view holds an attach on `threadKey` (keeps the
  /// engine from being evicted while it is on screen).
  @State var threadAttached = false
  @State var threadSubscriptionOpened = false
  /// Count + last id of the transcript the subagent / schedule snapshots were
  /// last derived from. Streaming text deltas do not change it, so the roster
  /// scan runs per new envelope rather than per token.
  @State var chatInfoTranscriptShape = ""
  /// Id and terminal state of the batch-move approval cards near the
  /// transcript's end, so a card that arrives mid-frame or is resolved by
  /// another client refreshes the summary's approval banner.
  @State var crossMachineBatchApprovalCardsSignature = ""
  @State var artifacts: [ComputerUseArtifactSummary] = []
  /// The lane tool chips the chat view polls, handed up for the header's
  /// Tools menus (phone ⋯, Duo rail, iPad toolbar).
  /// Tools relay connecting the background poller, header buttons, and LiveStage.
  @StateObject var toolsRelay = WorkChatToolsRelay()
  /// Non-observed store for the "Now Live" floating pill and header Tools dot.
  /// Stored via `@State` (not `@StateObject`) so stream ticks NEVER invalidate
  /// `WorkSessionDestinationView.body`.
  @State private var livePillStore = WorkNowLivePillStore()
  @State var terminalHeader = TerminalHeaderState()
  /// Request presenting the unified Work Tools Drawer sheet on iPhone
  /// (`initialTab == nil` lands on Desktop's 2-column Bento Tool Grid).
  @State var unifiedToolsDrawerRequest: WorkUnifiedToolsDrawerRequest? = nil
  /// Deferred destination queued when picking Pull Request or Chat Info from
  /// the iPhone Tools drawer, opened in `.sheet`'s `onDismiss` so SwiftUI
  /// never drops the sibling sheet while Tools is still dismissing.
  @State private var pendingToolsDrawerDestination: WorkUnifiedToolTab? = nil
  @State var localEchoMessages: [WorkLocalEchoMessage] = []
  /// Picks held while a turn ran (`heldModelPick`).
  @ObservedObject var heldPicks = WorkHeldModelPickStore.shared
  @ObservedObject private var leadSteps = WorkLeadStepsStore.shared
  /// Post-send reconciliation runs behind the composer rather than in front of
  /// it, so `sending` can drop the moment the host accepts the message. Chained
  /// rather than fire-and-forget: two quick sends must not interleave two
  /// transcript loads.
  @State var postSendRefreshTask: Task<Void, Never>?
  @State private var hubActivationRebindTask: Task<Void, Never>?
  /// Read by the actions in this file's sibling extension, which must not open
  /// another chat over a screen the person already left.
  @State var chatDestinationVisible = false
  @State var optimisticPendingSteers: [WorkPendingSteerModel] = []
  @State var subagentSnapshots: [WorkSubagentSnapshot] = []
  @State var subagentSnapshotsRenderSignature = 0
  @State var remoteSubagentSnapshots: [WorkSubagentSnapshot] = []
  @State var scheduledWorkSnapshots: [WorkScheduledWorkSnapshot] = []
  @State private var cliScheduleRevision = 0
  @State var scheduledWorkSnapshotsRenderSignature = 0
  @State var chatInfoPresented = false
  @State var makeScoutPresented = false
  /// The open Lead's own sheets and questions (`WorkLeadPresentations`).
  @State var customizeLeadTarget: WorkSessionTarget?
  @State var scoutLeadTarget: WorkSessionTarget?
  @State var leadDeletePlan: WorkLeadDeletePlan?
  @State var leadErrorMessage: String?
  /// The GitHub issue picker opened from the composer's Issue context menu.
  @State private var cloudKeySettingsOpen = false
  @State private var cloudPlanConnectTarget: CloudPlanProvider?
  @State private var cloudKeyReview: (hold: WorkCloudBillingHold, user: String, version: CloudKeyVersion?, confirmationId: UUID?)?
  @State private var cloudKeyRepair: (hold: WorkCloudBillingHold, user: String, version: CloudKeyVersion)?
  @State var githubIssueAttachPresented = false
  @State var expandedSubagentDetailIds: Set<String> = []
  @State var remoteSubagentRefreshInFlight = false
  /// Central expansion state for every collapsible transcript card. Lives
  /// here, above the list, so it survives `LazyVStack` recycling and can be
  /// swept in one move when a turn ends.
  @State var cardExpansion = WorkCardExpansionState()
  @State var artifactContent: [String: WorkLoadedArtifactContent] = [:]
  /// URI corresponding to each loaded entry in `artifactContent`, so a URI
  /// change on an existing artifact ID (including citations loaded via DB
  /// fallback) always invalidates stale cached content.
  @State var artifactContentURIs: [String: String] = [:]
  @State var artifactContentRenderSignature = workLoadedArtifactContentRenderSignature([:])
  /// Active coalesced artifact loads keyed by artifact id, so sibling views and
  /// reappearing tiles share in-flight downloads without cancelling each other.
  @State var artifactContentLoadTasks: [String: WorkArtifactInFlightLoad] = [:]
  /// Ended and replaced when the chat goes away, which stops its downloads.
  @State var artifactLoadScope = WorkArtifactLoadScope()
  /// Cited proof outside this chat's list, found on its host (citations only).
  @State var citedProofArtifacts: [String: ComputerUseArtifactSummary] = [:]
  /// Keep the proof drawer reachable while the host resolves cited items.
  @State private var hasProofCitations = false
  /// Per-id failure messages from missing-proof lookups (shown as a Retry card
  /// inside `WorkProofCitationView` rather than claiming the proof does not exist).
  @State var missingProofErrors: [String: String] = [:]
  /// Bumped on reconnect, capability recovery, or ownership change so failed
  /// citations automatically re-try.
  @State var proofRetryGeneration = 0
  /// Shown for a read that takes a while. A quick one stays unseen: it runs on
  /// every open, and drew the whole chat twice.
  @State var artifactRefreshInFlight = false
  @State var artifactRefreshError: String?
  @State var fullscreenImage: WorkFullscreenImage?
  @State var artifactDrawerPresented = false
  @State var sending = false
  @State var errorMessage: String?
  /// The error a failed card answer raised, and its card: it goes when the card closes.
  @State var cardAnswerError: WorkCardAnswerError?
  @State var openingDeliveryWarning: String?
  @State var announcedLaneId: String?
  /// Lane→PR resolved asynchronously for the header overflow menu's "Open PR"
  /// item. Nil until resolved (or when the lane has no cached PR), which keeps
  /// that menu item disabled with a "No PR yet" hint.
  @State var laneOpenPr: PullRequestListItem?
  @State var lanePrSummary: PrSummary?
  @State var lanePrTag: LanePrTag?
  /// Every pull request this chat is linked to, primary first. A chat is not
  /// capped at one PR — the lane may own several, and a PR opened on another
  /// lane can be linked to this session explicitly.
  @State var laneChatPrs: [PullRequestListItem] = []
  /// Project-wide PR catalog, used to find GitHub stack siblings that are not
  /// yet linked to this chat.
  @State var chatPrCatalog: [PullRequestListItem] = []
  /// The user's pick from the switcher. Nil means "show what the resolver
  /// chose", which is the primary row.
  @State var selectedChatPrId: String?
  /// "Not now" on a stack offer, keyed by session+stack so it stays hidden.
  @State var dismissedStackOfferKey: String?
  @State var chatPrLinkBusy = false
  /// Lane the last completed PR resolve ran for; lets same-lane re-resolves
  /// keep showing the current PR instead of clearing it first.
  @State var lastResolvedPrLaneId: String?
  @State var prCreateCapabilities: PrCreateCapabilities?
  @State var createPrPresented = false
  @State var createPrErrorMessage: String?
  @State var createPrPresentationToken = UUID()
  @State var createPrAfterDetailsDismiss = false
  @State var prDetailsPresented = false
  @State var prDetailsSnapshot: PullRequestSnapshot?
  @State var prDetailsRefreshing = false
  @State var prDetailsError: String?
  /// Generation of the newest PR-details refresh. `refreshChatPrDetails(force:)`
  /// deliberately bypasses the `prDetailsRefreshing` guard, so two refreshes can
  /// overlap when the user switches PRs quickly; every refresh-state write is
  /// gated on still owning this token, which keeps a slower earlier request from
  /// publishing its error or clearing the spinner for the one still in flight.
  /// The refresh hands the same token to `resolveLaneOpenPr`, so a superseded
  /// request cannot republish its older PR list or clear the newer pick either.
  @State var prDetailsRequestToken = 0
  @State var prLinkCopied = false
  /// PR Watch / Ship for the PR on screen; nil reads as Off.
  @State var prChatWatch: PrChatWatchSummary?
  @State var prChatWatchBusy = false
  @State var prChatWatchError: String?
  @State var prChatWatchUnknown = false
  /// "Restart agent session" was refused mid-turn; asks before stopping it.
  @State var restartStopTurnConfirmPresented = false
  @State var savedCopyDeleteConfirmPresented = false
  /// Where the chat was as that question opened.
  @State var savedCopyDeletePlace: SyncPlace?
  @State var sessionActionRenamePresented = false
  @State var sessionActionRenameText = ""
  @State var sessionIdCopied = false
  @State var sessionDeepLinkCopied = false
  @State private var refreshTimestamps = WorkDestinationRefreshTimestamps()
  var lastSessionRowRefreshAt: Date {
    get { refreshTimestamps.lastSessionRowRefreshAt }
    nonmutating set { refreshTimestamps.lastSessionRowRefreshAt = newValue }
  }
  var lastArtifactRefreshAt: Date {
    get { refreshTimestamps.lastArtifactRefreshAt }
    nonmutating set { refreshTimestamps.lastArtifactRefreshAt = newValue }
  }
  /// Persistent reference container for `WorkChatSessionView` closures so
  /// `WorkChatSessionView: Equatable` keeps a stable action identity across renders.
  @State private var chatSessionActions = WorkChatSessionActions()
  @State var initialLoadCompleted = false
  @State var openingLoadInFlight = false
  /// A load with a live link ended its bounded hydrate with no session row:
  /// the link names no chat there, so an awake computer shows unavailable.
  @State var liveSessionLookupFoundNothing = false
  @State var handledOpeningPromptKey: String?
  @State var stagedOpeningPromptKey: String?
  @State var composerDraftRestore: WorkChatComposerDraftRestore?
  /// The side-chat panel (`/side`) over this chat, and what it shows.
  @State var sideChatPanelPresented = false
  /// "Move this lane to", opened from the prompt box's machine label.
  @State private var laneMoveSheetSource: LaneMoveSource?
  @State var sideChatPanelState: WorkSideChatPanelState = .closed

  var initialOpeningPromptNeedsManualRetry: Bool {
    initialOpeningPromptDispatchHandled
      && initialOpeningDeliveryState == "failed"
      && !trimmedInitialOpeningPrompt.isEmpty
  }

  /// The engine's folded transcript. Read-only here: the destination never
  /// builds or merges a transcript of its own.
  var transcript: [WorkChatEnvelope] {
    threadModel?.frame?.transcript ?? []
  }

  @MainActor
  func setArtifacts(_ next: [ComputerUseArtifactSummary]) {
    artifacts = next
  }

  /// Current owning machine + project/bot + chat key for proof metadata.
  var currentProofOwnerKey: WorkChatProofOwnerKey? {
    guard !personalChat else { return nil }
    return syncService.chatProofRoute(for: sessionId)?.ownerKey
  }

  /// Drives authoritative proof refreshes on open, reconnect (including brief
  /// link flaps), capability negotiation, cloud computer wake, and owner change.
  var proofRefreshKey: String {
    guard !personalChat else { return "personal:\(sessionId)" }
    let owner = syncInputs.proofOwnerKey.map { "\($0.machineKey)|\($0.ownerScope)|\($0.sessionId)" } ?? "none"
    return "\(sessionId)|\(owner)|\(isLiveAndReachable)|\(syncInputs.supportsProofList)|\(syncInputs.savedCloudCopyAccountKey ?? "")|\(chatConnectionToken)"
  }

  /// Changes with each connection to the chat's computer, a brief flap too.
  var chatConnectionToken: String {
    syncInputs.isRemoteMachineChat
      ? (syncInputs.remoteChatConnectionId.map { String(describing: $0) } ?? "none") + ":" + String(syncInputs.remoteLinkRevision)
      : String(syncInputs.connectionGeneration)
  }

  @MainActor
  func refreshArtifactContentRenderSignature() {
    let signature = workLoadedArtifactContentRenderSignature(artifactContent)
    if artifactContentRenderSignature != signature { artifactContentRenderSignature = signature }
  }

  @MainActor
  func setArtifactContent(_ content: WorkLoadedArtifactContent, for artifactId: String, uri: String) {
    artifactContent[artifactId] = content
    artifactContentURIs[artifactId] = uri
    refreshArtifactContentRenderSignature()
  }

  @MainActor
  func removeArtifactContent(for artifactId: String) {
    artifactContent.removeValue(forKey: artifactId)
    artifactContentURIs.removeValue(forKey: artifactId)
    refreshArtifactContentRenderSignature()
  }

  /// The chat's raw Lead config before deterministic avatar fallback resolution.
  /// Reads `session` / `initialSession` directly in O(1) — live non-saved
  /// remote roster changes write straight into `session.lead` via
  /// `watchRemoteRosterLead`, avoiding full fleet roster scans on render
  /// and keeping an open Lead's config intact if its Cloud computer sleeps.
  var rawChatLead: SessionLeadConfig? {
    if let row = session ?? initialSession {
      return row.lead
    }
    return syncService.remoteMachineRosterChat(sessionId: sessionId)?.lead
  }

  /// The chat's Lead identity; nil for any other chat.
  var chatLead: SessionLeadConfig? {
    guard var lead = rawChatLead else { return nil }
    if syncInputs.drawingLeadAvatar { lead.avatar.generating = true }
    let titleRow = session ?? initialSession
    // Settled here, where the title is known, so every face in the chat matches its row.
    lead.avatar.definition = resolveLeadAvatarSpec(
      lead,
      seed: leadAvatarSeed(
        title: chatSummary?.title ?? titleRow?.title ?? syncService.remoteMachineRosterChat(sessionId: sessionId)?.title,
        sessionId: sessionId
      )
    )
    return lead
  }

  var sessionDestinationNavigationTitle: String {
    if let navigationTitleOverride {
      return navigationTitleOverride
    }
    if let current = session ?? initialSession, !isChatSession(current) {
      return nonEmptyTrimmed(current.title) ?? workSessionRuntimeLabel(session: current)
    }
    // A restored chat has no live summary yet; the durable cache and the
    // roster still know its name, so the header never reads "Session" for a
    // chat the phone can name.
    return chatSummary?.title
      ?? session?.title
      ?? syncService.chatSummaryCache[sessionId]?.title
      ?? syncService.remoteMachineRosterChat(sessionId: sessionId)?.title
      ?? "Session"
  }

  /// The machine this chat lives on, for the ADE Cloud wake: another
  /// machine's key, else the workspace owner's.
  /// ADE Cloud's model list while this chat's cloud computer is not awake
  /// (asleep, waking, deleted); nil for any other machine and an awake one.
  /// The picker and the newer-version offer put the models that computer saved
  /// before it rested on top of it (`workRestingCloudCatalog`).
  var restingCloudModelCatalog: CloudModelCatalog? {
    guard let state = syncInputs.account.laneState else { return nil }
    if case .awake = state { return nil }
    return AccountCloudLaunchStore.shared.catalog ?? .pending
  }

  /// The models this chat's own machine runs, for the composer's
  /// newer-version offer (ADE-300): ADE Cloud's list for a cloud chat, the
  /// personal chat's machine for a personal chat, else the workspace owner's.
  /// Nil for a chat another machine serves: the phone holds no list for it,
  /// so it is never offered a model its machine may not run.
  var modelUpgradeCandidatesLoader: (@MainActor () async -> [String]?)? {
    let sync = syncService
    if restingCloudModelCatalog != nil || providerSignInIsAdeCloud {
      let restingChatId = restingCloudModelCatalog == nil ? nil : sessionId
      return {
        let store = AccountCloudLaunchStore.shared
        await store.loadCatalogIfNeeded(using: sync)
        var catalog = store.catalog
        // Only the copy this phone holds: an opened chat asks for nothing more.
        if let computer = restingChatId.flatMap({ sync.restingCloudMentionAddress(sessionId: $0) }),
           let saved = await CloudAtRestStore.shared.heldSavedModels(machineKey: computer.machineKey, projectKey: computer.projectKey) {
          catalog = workRestingCloudCatalog(
            saved: saved,
            cloud: catalog,
            signIns: store.accountSignIns?.signIns ?? [],
            // An offer never names the chat's own model.
            currentModelId: "",
            currentProvider: ""
          )
        }
        return catalog.map { catalog in
          catalog.providers.flatMap { provider in
            provider.models.filter { restingChatId == nil || $0.credentialId == nil }.map(\.id)
          }
        }
      }
    }
    if personalChat {
      let machineKey = personalChatMachineKey
      return {
        (try? await sync.getPersonalChatModelCatalog(mode: "cached", machineKey: machineKey))
          .map { workAvailableCatalogModelIds($0) }
      }
    }
    guard !isRemoteMachineChat, registeredRemoteMachineKey == nil,
          !sync.isRemoteMachineChat(sessionId: sessionId) else { return nil }
    return { (try? await sync.getChatModelCatalog(mode: "cached")).map { workAvailableCatalogModelIds($0) } }
  }

  /// The account machine key this chat's held messages are filed under:
  /// set only for a chat on an ADE Cloud computer.
  var cloudQueueAccountKey: String? {
    guard let fleetKey = sessionCloudMachineKey, syncService.isCloudFleetKey(fleetKey) else { return nil }
    return syncService.cloudAccountMachineKey(fleetKey: fleetKey)
  }

  /// The messages ADE Cloud holds for this chat, as its thread draws them,
  /// less the ones the transcript already shows (no second copy, even for
  /// the one frame before `retireCloudHeldShownInTranscript` runs). Nil
  /// when there are none. Every action names the chat's own account key.
  func cloudHeldThread(frame: ChatThreadFrame?) -> WorkCloudHeldThread? {
    guard let accountKey = cloudQueueAccountKey else { return nil }
    let held = syncInputs.account.heldMessages
    guard !held.isEmpty else { return nil }
    let shown = cloudHeldMessagesShown(held, in: frame?.transcript ?? [], textMatchedRows: accountCloud.textMatchedTranscriptRows).messageIds
    // The send's own echo can outlive its removal by a frame (the engine
    // takes overlays off the main actor): the held copy of the same text
    // waits until it is gone, so the bubble never shows twice.
    var echoTexts: [String] = (frame?.snapshot.timeline.suffix(8) ?? []).compactMap { entry in
      guard entry.id.hasPrefix("echo-"), case .message(let message) = entry.payload else { return nil }
      return message.markdown.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    let messages = held.filter { message in
      guard !shown.contains(message.messageId) else { return false }
      if let text = nonEmptyTrimmed(message.text), let index = echoTexts.firstIndex(of: text) {
        echoTexts.remove(at: index)
        return false
      }
      return true
    }
    guard !messages.isEmpty else { return nil }
    let sync = syncService
    let chatId = sessionId
    return WorkCloudHeldThread(
      messages: messages,
      onCancel: { messageId in
        let store = AccountCloudStore.shared
        guard let failure = await store.cancelQueued(machineKey: accountKey, chatId: chatId, messageId: messageId, using: sync) else {
          return nil
        }
        // The computer may have taken it meanwhile: show its state now.
        await store.reconcile(machineKey: accountKey, chatId: chatId, using: sync)
        return failure
      },
      onPutBack: { message in
        guard let text = nonEmptyTrimmed(message.text) else { return }
        composerDraftRestore = WorkChatComposerDraftRestore(text: text)
        AccountCloudStore.shared.hideFailedMessage(message.messageId)
      },
      onDismiss: { messageId in
        AccountCloudStore.shared.hideFailedMessage(messageId)
      }
    )
  }

  /// The ADE Cloud computer or one active borrowed runner this chat may show
  /// sponsored cards for while the account's ads may show. A chat on a cloud
  /// computer covers its own machine; a local chat or lane picks one active
  /// shared/legacy runner, never a runner for a personal chat's hidden lane.
  var sponsoredInstanceId: String? {
    // Pricing v3: every plan, including projectless/personal cloud computers, while ads are on or notice is due.
    guard syncInputs.account.adsMayShow else { return nil }
    if let own = syncService.cloudServerInstance(fleetKey: sessionCloudMachineKey)?.id { return own }
    if providerSignInIsAdeCloud { return nil }
    return borrowedRunnerInstanceId
  }

  /// One active borrowed runner for this chat's messages, starts and cards.
  /// Personal chats only see their own legacy chat runner; their hidden primary
  /// lane never matches a lane-owned runner.
  var borrowedRunnerInstanceId: String? {
    guard !providerSignInIsAdeCloud else { return nil }
    let laneId = personalChat ? nil : (composerChatSummary?.laneId ?? (session ?? initialSession)?.laneId)
    return syncService.cloudActiveRunner(
      forChatId: sessionId,
      laneId: laneId,
      personalChat: personalChat,
      recentWork: composerChatSummary?.remoteWork ?? []
    )?.id
  }

  /// The account's ADE Free Models state, while this chat runs an ADE Free
  /// Model the person agreed to: on any machine, any plan. Its cards and the
  /// "someone is watching" reports follow it (`WorkChatSessionView.sponsoredFreeModels`).
  var sponsoredFreeModels: CloudFreeModelsState? {
    guard let state = syncInputs.account.freeModels, state.available, state.granted,
          let summary = composerChatSummary else { return nil }
    return state.lists(summary.modelId ?? "") || state.lists(summary.model) ? state : nil
  }

  /// The DAEX Free Model an outgoing send would run on: idle or resting-cloud
  /// sends carry any held model pick, whereas active-turn steers still run on
  /// the active turn's model. Nil also while the GitHub rule holds it (the line
  /// above the prompt box says so) or the chat reports to a parent: the server's
  /// or the computer's own refusal answers those. The model's own id says it is
  /// one also before the account is read, and where it can't run them.
  func freeModelForOutgoingSend(useSteer: Bool) -> String? {
    let state = accountCloud.account?.freeModels
    guard state?.locked == nil else { return nil }
    let summary = useSteer
      ? composerChatSummary
      : workSummaryShowingHeldPick(composerChatSummary, heldModelPick(for: sessionId))
    guard let summary,
          !workChatReportsToParent(spawnKind: summary.spawnKind, parentSessionId: summary.orchestrationParentSessionId)
    else { return nil }
    return [summary.modelId ?? "", summary.model].first { state?.lists($0) == true || workIsAdeFreeModel($0) }
  }

  /// The DAEX Free Model that stops an outgoing send until the person answers:
  /// ads not agreed to, tracking not allowed on this iPhone, or a place they don't run in. The
  /// server may know this chat from another device where all of that holds, so the phone decides.
  /// Before the account is read, tracking alone does.
  func freeModelHoldingSend(useSteer: Bool) -> String? {
    guard let modelId = freeModelForOutgoingSend(useSteer: useSteer) else { return nil }
    let tracking = CloudSponsoredStore.shared.tracking
    let goes = accountCloud.account?.freeModels.map { $0.available && workFreeModelsSendStep($0, tracking: tracking, turningOn: false) == .send }
      ?? (tracking == CloudSponsoredTracking.authorized)
    return goes ? nil : modelId
  }

  /// Asks what `modelId` needs (`NewChatCloudPick.askFreeModelsIfNeeded`).
  /// False: nothing is sent, and the message stays in the box.
  @MainActor
  func askFreeModels(_ modelId: String, turningOn: Bool = false) async -> Bool {
    guard !askingFreeModels else { return false }
    askingFreeModels = true
    defer { askingFreeModels = false }
    let answer = await NewChatCloudPick.askFreeModelsIfNeeded(
      modelId: modelId, modelName: prettyWorkChatModelName(modelId), turningOn: turningOn, cloudStore: accountCloud,
      zenModelId: { workFreeModelFallbackDefaultId }, into: $freeModelsAsk
    )
    switch answer {
    case .send:
      adsOffModelId = nil
      return true
    case .sendOn(let zen):
      adsOffModelId = nil
      return await selectModel(zen)
    case .adsOff:
      adsOffModelId = modelId
      return false
    case .stop(let message):
      if let message { errorMessage = message }
      return false
    }
  }

  /// Turn ads on: whether the stopped message may go now.
  @MainActor
  func turnFreeModelAdsOn() async -> Bool {
    // Not held any more (another model, turned on elsewhere): the send decides.
    guard let modelId = freeModelForOutgoingSend(useSteer: false) else { return true }
    return await askFreeModels(modelId, turningOn: true)
  }

  func cancelFreeModelsAsk() {
    freeModelsAsk?.answer(nil)
    freeModelsAsk = nil
  }

  var sessionCloudMachineKey: String? {
    if personalChat {
      return personalChatMachineKey ?? syncService.remoteChatMachineKey(sessionId: sessionId)
    }
    return chatContext?.machineKey
      ?? syncService.remoteChatMachineKey(sessionId: sessionId)
      ?? syncService.workspaceMachineKey
  }

  /// The machine name under the header title: the host this phone is
  /// connected to. The project is deliberately not repeated here.
  var sessionDestinationNavigationSubtitle: String? {
    #if DEBUG
    if cliPreview != nil { return "Mac Studio" }
    #endif
    return workChatHeaderSubtitle(
      machineName: syncService.chatMachineName(sessionId: sessionId)
    )
  }

  /// Connection state displayed flush inside the top navigation pill and on
  /// the right-side cloud status dot. Intentionally sleeping DAEX Cloud
  /// computers keep their own computer-power state unless the cloud API itself
  /// is unreachable.
  var sessionHeaderConnectionState: WorkChatHeaderConnectionState {
    #if DEBUG
    if cliPreview != nil { return .connected }
    #endif
    if workChatPreviewForcesReconnecting {
      return .reconnecting
    }
    let isCloudChat = syncService.chatSendsThroughCloudAccount(sessionId: sessionId)
      || sessionCloudLaneState != nil
    if isCloudChat {
      if showsHostLive {
        return .connected
      }
      if syncService.cloudServerLastReadFailed {
        return .offline
      }
      if sessionCloudLaneState != nil && sessionCloudLaneState != .awake {
        return .connected
      }
    }
    if showsHostLive { return .connected }
    switch syncInputs.transportHealth {
    case .connecting, .connected: return .reconnecting
    case .disconnected, .unreachable: return .offline
    }
  }

  /// Summary the composer's model/permission controls render from. Every other
  /// status read coalesces `chatSummary ?? initialChatSummary`, but the composer
  /// context was the lone consumer reading bare `chatSummary` — so a
  /// push/deeplink rebuild (new `.id`, @State reset) that re-seeds from a nil
  /// `initialChatSummary` (the open session can be evicted from the summary
  /// cache by a partial Work-list refresh) blanked the controls. Coalesce
  /// through the seed, the in-view latch, and finally the durable sync cache so
  /// the controls survive both the rebuild and any transient nil.
  var composerChatSummary: AgentChatSessionSummary? {
    let summary = chatSummary
      ?? initialChatSummary
      ?? lastKnownChatSummary
      ?? syncService.chatSummaryCache[sessionId]
    // While this chat's ADE Cloud computer is not awake, the settings it saved
    // at rest are newer than a summary this phone read before it slept
    // (another device may have changed them since). A pick from this phone
    // goes to the computer, so it is awake again before its answer shows.
    let resting = restingCloudModelCatalog != nil
    if summary != nil && !resting { return summary }
    // A chat on another machine has no host summary on this phone, however
    // it was opened (Hub, Work, a notification): its machine's roster row
    // names the provider and model.
    let roster = syncService.remoteMachineRosterChat(sessionId: sessionId)
    guard resting else { return roster?.rosterChatSummary }
    return withSavedCloudSettings(summary ?? roster?.rosterChatSummary, roster: roster)
  }

  /// The summary with the model, preset, thinking level and Fast that the
  /// chat's saved row carries, each only when the row has it.
  private func withSavedCloudSettings(
    _ summary: AgentChatSessionSummary?,
    roster: RemoteRosterChat?
  ) -> AgentChatSessionSummary? {
    guard var summary,
          let settings = roster?.savedSettings, !settings.isEmpty,
          let saved = roster?.rosterChatSummary
    else { return summary }
    let before = summary
    if settings["modelId"] != nil, let modelId = saved.modelId {
      summary.modelId = modelId
      if !saved.model.isEmpty { summary.model = saved.model }
    }
    if settings["presetId"] != nil { summary.presetId = saved.presetId }
    if settings["credentialId"] != nil { summary.credentialId = saved.credentialId }
    if settings["reasoningEffort"] != nil { summary.reasoningEffort = saved.reasoningEffort }
    if settings["fastMode"] != nil { summary.fastMode = saved.fastMode }
    // The key state is about the model and payer it was read with.
    if summary.modelId != before.modelId || summary.presetId != before.presetId || summary.credentialId != before.credentialId {
      summary.openCodeRecovery = saved.openCodeRecovery
    }
    return summary
  }


  var subagentProvider: String? {
    chatSummary?.provider ?? workChatProviderFamilyFromToolType((session ?? initialSession)?.toolType)
  }

  var subagentCapability: WorkSubagentCapability {
    workResolveSubagentCapability(provider: subagentProvider)
  }



  /// The socket, now: for reads and polls. What the screen draws, and what a
  /// tap may ask for, follows `showsHostLive`.
  var hostReachable: Bool {
    syncService.chatHostHasLink(sessionId: sessionId)
  }

  var showsHostLive: Bool {
    syncService.chatHostShowsLive(sessionId: sessionId)
  }

  /// Live polling/load gates require BOTH the parent's "session is live" flag
  /// AND a reachable host. Using `hostReachable` alone enables chat actions
  /// for sessions the parent considers ended/archived.
  var isLiveAndReachable: Bool {
    isLive && hostReachable
  }

  /// `isLiveAndReachable`, as the chat draws it.
  var showsLiveChat: Bool {
    isLive && showsHostLive
  }

  /// This chat's pending thread comments, or none when the host predates them.
  var sendableThreadComments: [ChatThreadComment] {
    guard syncService.supportsThreadComments(sessionId: sessionId) else { return [] }
    return syncService.threadComments(sessionId: sessionId)
  }

  /// Re-lists comments when the chat opens and on every reconnect (including
  /// brief link flaps where `isLiveAndReachable` didn't toggle), flushing any
  /// pending comment mutations and converging host changes.
  var threadCommentsRefreshKey: String {
    "\(sessionId)|\(isLiveAndReachable)|\(syncService.supportsThreadComments(sessionId: sessionId))|\(syncService.connectionGeneration)"
  }

  /// Archived legacy Cursor chats are read-only; the only forward path is
  /// "Continue in Grok Build" (`onForkChatInLane` / local handoff).
  var isRetiredCursorChat: Bool {
    workIsRetiredCursorChat(
      provider: composerChatSummary?.provider,
      toolType: (session ?? initialSession)?.toolType
    )
  }

  var canComposeChatMessages: Bool {
    guard !isRetiredCursorChat else { return false }
    return session != nil || initialSession != nil
  }

  /// Why a send to this cloud chat is blocked right now (account refused work,
  /// deleted computer can't be replaced, computer unavailable, or Mac drive
  /// lost); nil when sending is allowed, and for every non-cloud chat.
  /// Read fresh: a send checks it after waits. `syncInputs.account` carries
  /// the body's dependency on it.
  var cloudNewComputerBlockedReason: String? {
    guard !personalChat else { return nil }
    return cloudSendBlockedReason(fleetKey: sessionCloudMachineKey, sync: syncService, store: accountCloud)
  }

  /// A chat copied from T3 Code is history only. DAEX on its computer
  /// continues it in a new chat (`T3HistoryPane.tsx`), so nothing sends here.
  private var importedCopyBlockedReason: String? {
    guard (session ?? initialSession)?.toolType == "t3-chat" else { return nil }
    return "This chat is a copy from T3 Code. Open it in \(Brand.name) on its computer to continue it in a new chat."
  }

  private var sessionCloudLaneState: CloudLaneState? {
    guard !personalChat else { return nil }
    return cloudLaneState(fleetKey: sessionCloudMachineKey, sync: syncService, store: accountCloud)
  }

  private var sessionCloudReplacementInstance: CloudServerInstance? {
    guard !personalChat else { return nil }
    return syncService.cloudLaneReplacementInstance(fleetKey: sessionCloudMachineKey)
  }

  private var sessionCloudComputerWords: CloudLaneComputerWords {
    CloudLaneComputerWords(
      syncService.cloudServerInstance(fleetKey: sessionCloudMachineKey) ?? sessionCloudReplacementInstance
    )
  }

  private var sessionCloudWakeAction: (() -> Void)? {
    guard !personalChat, let fleetKey = sessionCloudMachineKey, syncService.isCloudFleetKey(fleetKey) else { return nil }
    return {
      ADEHaptics.light()
      wakeCloudLaneComputer(fleetKey: fleetKey, sync: syncService)
    }
  }

  private var cloudBillingHold: WorkCloudBillingHold? {
    guard !personalChat, providerSignInIsAdeCloud, liveTurnActiveHint != true,
          let summary = composerChatSummary, summary.sessionId == sessionId,
          nonEmptyTrimmed(summary.presetId) == nil,
          summary.credentialId == nil || summary.credentialId == "default" else { return nil }
    let onKey = summary.credentialId == "default"
    // A different model held for this chat travels with its next send. Keep
    // the old hold for effort-only changes, steers and unresolved providers.
    if !shouldSteerActiveTurn, let pick = heldModelPick(for: sessionId),
       pick.sessionId == sessionId, let model = nonEmptyTrimmed(pick.modelId),
       !workModelIdsEquivalent(model, summary.modelId ?? summary.model),
       let target = nonEmptyTrimmed(cloudPicksForSend(pick).provider), target != summary.provider {
      if CloudPlanProvider(rawValue: target) != nil, !CloudPlan.isOn(target) {
        return WorkCloudBillingHold(sessionId: sessionId, provider: target, failureId: "held-model",
                                    reason: .subscription, onKey: false)
      }
      return nil
    }
    if CloudPlan.isOn(summary.provider) && !onKey { return nil }
    guard summary.provider == "codex" || summary.provider == "claude" || (onKey && (summary.provider == "antigravity" || summary.provider == "grok")) else { return nil }
    let store = AccountCloudLaunchStore.shared
    let failure = WorkCloudBillingHold.latest(in: transcript, sessionId: sessionId, provider: summary.provider, onKey: onKey)
    if onKey, store.hasCurrentAccountSignIns, let state = store.accountSignIns?.keyState(summary.provider) {
      if state == .rejected || state == .absent {
        return WorkCloudBillingHold(sessionId: sessionId, provider: summary.provider, failureId: failure?.failureId ?? "key",
                                    reason: state == .absent ? .missingKey : .rejectedKey, onKey: true)
      }
    }
    // An old unbound chat can still use a configured machine route. Never
    // mistake a known CLI login (or a legacy ambient key) for that route.
    if !onKey, failure == nil, let host = providerSignInHost,
       let status = syncService.cachedBundledAiStatus(for: host, sessionId: sessionId),
       let connections = status["providerConnections"] as? [String: Any],
       let connection = connections[summary.provider] as? [String: Any],
       let method = connection["authMethod"] as? String, ["subscription", "api_key"].contains(method) {
      return WorkCloudBillingHold(sessionId: sessionId, provider: summary.provider, failureId: "cli-only",
                                  reason: .subscription, onKey: false)
    }
    guard let hold = failure else { return nil }
    // The same failed turn can read as "missing" while the rejected key
    // is being replaced. Match its identity, not the changing explanation.
    if let repair = cloudKeyRepair, hold.onKey, repair.hold.onKey,
       repair.hold.sessionId == hold.sessionId, repair.hold.provider == hold.provider,
       repair.hold.failureId == hold.failureId, repair.user == AccountService.shared.identity?.userId,
       repair.version == store.launchKeyVersion(hold.provider) {
      return nil
    }
    return hold
  }

  private func recheckCloudKey() async {
    guard let review = cloudKeyReview else { return }
    cloudKeyReview = nil
    let store = AccountCloudLaunchStore.shared
    store.signInsMayHaveChanged()
    await store.loadCatalogIfNeeded(using: syncService)
    // Closing settings never sends. Release only the same chat's explicit
    // route after a successful test or replacement, never an unbound chat.
    guard review.hold.sessionId == sessionId, review.hold.onKey,
          review.user == AccountService.shared.identity?.userId,
          let version = store.launchKeyVersion(review.hold.provider) else { return }
    let confirmation = store.keyConfirmations[review.hold.provider]
    let confirmed = confirmation?.id != review.confirmationId && confirmation?.version == version
    guard confirmed || (review.version != nil && review.version != version) else { return }
    cloudKeyRepair = (review.hold, review.user, version)
  }

  var canSendChatMessages: Bool {
    if isRetiredCursorChat || cloudNewComputerBlockedReason != nil || importedCopyBlockedReason != nil || cloudBillingHold != nil { return false }
    // A chat on a sleeping ADE Cloud computer: the account holds the send and
    // wakes the computer, so there is no live link to require.
    if !personalChat, syncService.chatSendsThroughCloudAccount(sessionId: sessionId) { return true }
    let sendSupported = personalChat
      ? syncService.supportsRemoteAction("personalChats.send")
      : syncService.supportsChatRemoteAction("chat.send", sessionId: sessionId)
    guard sendSupported else { return false }
    return workChatCanSendMessages(
      isLive: isLive,
      hostReachable: showsHostLive,
      chatSendQueueable: personalChat
        ? syncService.isRemoteActionQueueable("personalChats.send")
        : syncService.isChatRemoteActionQueueable("chat.send", sessionId: sessionId)
    )
  }

  var sendWillQueueChatMessage: Bool {
    if !personalChat, syncService.chatSendsThroughCloudAccount(sessionId: sessionId) { return true }
    return workChatSendWillQueueMessage(
      isLive: isLive,
      hostReachable: showsHostLive,
      chatSendQueueable: personalChat
        ? syncService.isRemoteActionQueueable("personalChats.send")
        : syncService.isChatRemoteActionQueueable("chat.send", sessionId: sessionId)
    )
  }

  /// True only when a send will queue because the live connection is
  /// reconnecting (never for an intentionally sleeping cloud chat whose
  /// messages wake it through the cloud account queue).
  var sendWillQueueForReconnect: Bool {
    if !personalChat, syncService.chatSendsThroughCloudAccount(sessionId: sessionId) { return false }
    return workChatSendWillQueueMessage(
      isLive: isLive,
      hostReachable: showsHostLive,
      chatSendQueueable: personalChat
        ? syncService.isRemoteActionQueueable("personalChats.send")
        : syncService.isChatRemoteActionQueueable("chat.send", sessionId: sessionId)
    )
  }

  /// Deliberately row-authoritative (does NOT consult `liveTurnActiveHint`):
  /// a stale-true hint must never route a fresh message into the steer queue
  /// of an idle session, where it could sit undispatched. During the window
  /// where the hint is true but the row hasn't flipped yet, `sendMessage`'s
  /// "turn already active" error fallback retries the send as a steer.
  var shouldSteerActiveTurn: Bool {
    showsHostLive && workChatShouldSteerActiveTurn(session: session, summary: chatSummary)
  }

  /// Live host-side "turn is running" hint (chat_subscribe ack + status/done
  /// events), tracked by the thread engine. Fresher than the synced session
  /// row, which arrives via the slower changeset pump.
  var liveTurnActiveHint: Bool? {
    threadModel?.frame?.hostTurnActiveHint
  }

  /// Host-gated as well as provider-gated. A brain that predates
  /// `chat.dispatchSteer` can neither promote a staged row nor honor an atomic
  /// `dispatchMode`, so the staged strip's buttons and the send path have to
  /// read the same empty list — otherwise the send path would ask for a mode
  /// the strip is hiding the recovery for.
  var manualSteerDispatchModes: [WorkActiveSendMode] {
    guard syncService.supportsChatRemoteAction("chat.dispatchSteer", sessionId: sessionId) else {
      return []
    }
    return workChatManualSteerDispatchModes(
      session: session,
      summary: composerChatSummary ?? chatSummary,
      hostSupportsOpenCodeSteer: syncService.supportsOpenCodeInboxSteer,
      hostHasProviderProfiles: hostHasProviderProfiles
    )
  }

  /// The chat's brain builds its steer table from the provider profiles. Read
  /// as "the chat's own machine advertises `chat.setGoal`", which shipped in
  /// the same brain; an older brain refuses the newer modes.
  var hostHasProviderProfiles: Bool {
    syncService.supportsChatRemoteAction("chat.setGoal", sessionId: sessionId)
  }

  /// Lane id the header menu acts on. Resolved against the loaded lane list so
  /// the PR lookup and lane navigation share one canonical id; empty when no
  /// session is available yet (menu is then hidden).
  var headerMenuLaneId: String {
    guard let session = session ?? initialSession else { return "" }
    let machineKey = laneMachineKey(sessionId: session.id)
    // A quick look into another project: `lanes` are not its lanes, so none of
    // them stands in for its "Primary".
    if machineKey == nil, isCrossProject { return session.laneId }
    let raw = workChatHeaderLaneId(session: session, lanes: lanes, machineKey: machineKey)
    return machineKey != nil ? syncService.laneId(raw, ofChat: session.id) : raw
  }

  private func laneMachineKey(sessionId: String) -> String? {
    workChatLaneMachineKey(
      registered: syncService.remoteChatMachineKey(sessionId: sessionId),
      context: chatContext,
      isRemoteMachineChat: isRemoteMachineChat,
      isOtherCheckout: isOtherCheckoutChatOfOpenProject,
      workspaceMachineKey: syncService.workspaceMachineKey
    )
  }

  /// The lane's name as this chat shows it. A chat from the Hub can carry the
  /// lane's plain id, which a lane of the open project can share.
  func shownLaneName(_ session: TerminalSessionSummary) -> String {
    var named = session
    let laneId = headerMenuLaneId
    if !laneId.isEmpty { named.laneId = laneId }
    return workSessionLaneDisplayName(named, lanes: lanes)
  }

  /// The composer's rule: a chat in another checkout of the open project works
  /// as one of its own, on any computer. A same-machine quick look at another
  /// project's chat stays read-only until it activates.
  var isReadOnlyQuickLook: Bool {
    isCrossProject && !isRemoteMachineChat && !isOtherCheckoutChatOfOpenProject
  }

  /// True when this chat shares the active project's repo: in the open project,
  /// or in another checkout of it on this or another paired machine.
  var sharesActiveProjectRepo: Bool {
    !personalChat && (!isRemoteOnlyChat || isOtherCheckoutChatOfOpenProject)
  }

  var headerMenuPrLookupKey: String {
    let laneId = headerMenuLaneId.trimmingCharacters(in: .whitespacesAndNewlines)
    let laneBranch = lanes.first(where: { $0.id == laneId })?.branchRef ?? ""
    // Do not serialize `laneGithubPrItems` into this key: `resolveLaneOpenPr`
    // refreshes it mid-task, which would otherwise cancel and double-fire the
    // RPC on cold open. Reactive updates from external PRs-tab refreshes are
    // handled directly via `.onChange(of: syncService.laneGithubPrItems)`.
    return "\(laneId)|\(laneBranch)|\(hostReachable)|\(syncService.connectionState == .connected)|\(isOtherCheckoutChatOfOpenProject)|\(liveTurnActiveHint == true)|\(syncService.prsProjectionRevision)|\(syncService.prsRemoteRevision)|\(syncInputs.cloudLanePrsRevision)"
  }

  /// The lane whose sharing the header shows: a lane-backed session of the
  /// project (not a personal chat), on the lane's own machine. Nil for none.
  /// A chat on another machine counts when it is in that machine's copy of
  /// the open project; a quick look into another project never does.
  var chatLaneShareLaneId: String? {
    guard !personalChat, showsLaneActions, let current = session ?? initialSession else { return nil }
    if isRemoteOnlyChat && !isOtherCheckoutChatOfOpenProject { return nil }
    let laneId = current.laneId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !laneId.isEmpty else { return nil }
    if let machineKey = laneMachineKey(sessionId: current.id),
       let tagged = workParseRemoteLaneId(laneId), tagged.machineKey != machineKey { return nil }
    return ownCopyLaneId(laneId, ofChat: current.id)
  }

  /// A chat's lane as an id that leads to the chat's own copy of the project. A
  /// chat of another checkout can carry the lane's plain id, which a lane of
  /// the open project can share.
  private func ownCopyLaneId(_ laneId: String, ofChat chatId: String) -> String {
    guard !laneId.isEmpty, let machineKey = laneMachineKey(sessionId: chatId) else { return laneId }
    let tagged = isWorkRemoteLaneId(laneId) ? laneId : workRemoteLaneId(machineKey: machineKey, laneId: laneId)
    return syncService.laneId(tagged, ofChat: chatId)
  }

  /// A chat in another checkout of the open project (another machine's, or
  /// another folder on this one), not a chat of another project.
  var isOtherCheckoutChatOfOpenProject: Bool { syncInputs.isOtherCheckoutChatOfOpenProject }

  /// The chat's lane for the ⋯ menu's "Share lane…" (the main checkout too),
  /// nil when the phone can't share it now.
  var chatLaneShareMenuTarget: LaneShareTarget? {
    chatShareLane.flatMap(syncService.laneShareMenuTarget(for:))
  }

  private var chatShareLane: LaneShareChatLane? {
    guard let laneId = chatLaneShareLaneId, let current = session ?? initialSession else { return nil }
    return syncService.laneShareChatLane(laneId: laneId, laneName: current.laneName, in: lanes)
  }

  /// The chat lane's share mark: nil while the lane is not shared.
  var chatLaneShareState: LaneShareHeaderState? {
    chatShareLane.flatMap(syncService.laneShareHeaderState(for:))
  }

  /// This chat's turn runs now: the header's Sleep asks first without
  /// waiting on the computer's status read, and picks wait for the next send.
  var chatTurnRuns: Bool {
    shouldSteerActiveTurn || liveTurnActiveHint == true
  }

  /// True when this chat can use Work Tools (Unified Tools Drawer, LiveStage
  /// streams, and device source switching). Disabled for personal chats, side
  /// chats, and read-only cross-project chats on the active host. That includes
  /// the workspace owner's other checkout, until its live streams are proven to
  /// run on the project link for a project other than the open one.
  var canUseWorkTools: Bool {
    !personalChat && sideChatParentSessionId == nil && (!isCrossProject || isRemoteMachineChat)
  }

  /// Trailing nav-bar overflow menu for chat sessions: proof drawer plus lane
  /// shortcuts when the session is lane-backed.
  @ViewBuilder
  var sessionHeaderTrailingControls: some View {
    HStack(spacing: 8) {
      // An ADE Cloud chat's computer: asleep, waking or awake. Shown before
      // the chat's row loads too (an asleep chat with nothing cached).
      CloudLaneHeaderStateButton(
        fleetKey: sessionCloudMachineKey,
        inTerminal: isTerminalSession,
        trackedCli: (session ?? initialSession).map(terminalIsAgentCli) == true,
        turnRunning: isTerminalSession ? nil : chatTurnRuns,
        connectionState: sessionHeaderConnectionState,
        chatId: sessionId,
        chatLaneId: personalChat ? nil : (session ?? initialSession)?.laneId,
        personalChat: personalChat
      )
      // The chat's machine is short of memory; hidden while it is healthy.
      MachineMemoryStressHeaderButton(fleetKey: sessionCloudMachineKey, machineName: syncService.chatMachineName(sessionId: sessionId))
      // The lane is shared: who has access, filled while a guest is here now.
      if let shareState = chatLaneShareState {
        LaneShareHeaderButton(state: shareState)
      }
      if let session = session ?? initialSession {
        if terminalIsAgentCli(session) {
          TerminalMessageToggle(header: terminalHeader)
        }
        if isChatSession(session), currentSideChatSessionId != nil {
          WorkSideChatHeaderButton(answering: currentSideChatStatus.answering) { openSideChatFromActions() }
        }
        sessionHeaderMenu(session, toolbarLabel: false)
        if canUseWorkTools {
          WorkToolsHeaderButton(livePillStore: livePillStore) {
            openUnifiedToolsDrawer()
          }
        }
      }
    }
  }

  /// The same controls as rail buttons (the Duo's outer display).
  @ViewBuilder
  var sessionRailControls: some View {
    CloudLaneHeaderStateButton(
      fleetKey: sessionCloudMachineKey,
      inToolbar: true,
      inTerminal: isTerminalSession,
      trackedCli: (session ?? initialSession).map(terminalIsAgentCli) == true,
      turnRunning: isTerminalSession ? nil : chatTurnRuns,
      connectionState: sessionHeaderConnectionState,
      chatId: sessionId,
      chatLaneId: personalChat ? nil : (session ?? initialSession)?.laneId,
      personalChat: personalChat
    )
    MachineMemoryStressHeaderButton(fleetKey: sessionCloudMachineKey, machineName: syncService.chatMachineName(sessionId: sessionId), inToolbar: true)
    if let shareState = chatLaneShareState {
      LaneShareHeaderButton(state: shareState, inToolbar: true)
    }
    if let session = session ?? initialSession {
      if terminalIsAgentCli(session) {
        TerminalMessageToggle(header: terminalHeader, inToolbar: true)
      }
      let place = syncService.place(ofSession: sessionId)
      WorkChatRailButtons(
        model: headerMenuModel(session),
        session: session,
        livePillStore: canUseWorkTools ? livePillStore : nil,
        onOpenToolsDrawer: canUseWorkTools ? { openUnifiedToolsDrawer() } : nil,
        onShowChatInfo: { showChatInfo() },
        onOpenTool: { openChatTool($0) },
        onOpenCloudIphone: { openCloudIphoneOnLiveStage() },
        onCreatePullRequest: { presentCreateLanePr() },
        onOpenLane: { openSessionLane() },
        onRename: { presentSessionRename() },
        onDelete: { Task { await deleteCurrentChatSession(at: place) } },
        onCopySessionId: { copyCurrentSessionId() },
        onCopySessionDeepLink: { copyCurrentSessionDeepLink() },
        onTogglePinned: { Task { await toggleCurrentSessionPinned() } },
        onRestartAgent: { Task { await restartAgentSession(stopFirst: false) } },
        onOpenSideChat: { openSideChatFromActions() }
      )
      .environment(\.laneShareMenuTarget, chatLaneShareMenuTarget)
    }
  }

  /// Chat Actions & Info menu (Desktop `flowchart` icon, strictly Chat Info + Chat Actions).
  func sessionHeaderMenu(_ session: TerminalSessionSummary, toolbarLabel: Bool) -> some View {
    let place = syncService.place(ofSession: sessionId)
    return WorkChatHeaderMenu(
      model: headerMenuModel(session),
      session: session,
      onShowChatInfo: { showChatInfo() },
      onOpenTool: { openChatTool($0) },
      onOpenCloudIphone: { openCloudIphoneOnLiveStage() },
      onCreatePullRequest: { presentCreateLanePr() },
      onOpenLane: { openSessionLane() },
      onRename: { presentSessionRename() },
      onDelete: { Task { await deleteCurrentChatSession(at: place) } },
      onCopySessionId: { copyCurrentSessionId() },
      onCopySessionDeepLink: { copyCurrentSessionDeepLink() },
      onTogglePinned: { Task { await toggleCurrentSessionPinned() } },
      onRestartAgent: { Task { await restartAgentSession(stopFirst: false) } },
      onOpenSideChat: { openSideChatFromActions() }
    )
    .equatable()
    .environment(\.laneShareMenuTarget, chatLaneShareMenuTarget)
  }

  // MARK: - Wide display: tools beside this chat

  /// Whether this chat can put its tools in the wide display's third column.
  /// True for the whole wide column, open or closed: a menu item opens the pane
  /// on its tab rather than presenting a sheet over the thread.
  private var duoUsesPane: Bool {
    duoPane != nil
  }

  /// The lane every tool acts on, in the chat's own copy of the project.
  private var duoToolLaneId: String {
    guard let current = session ?? initialSession else { return "" }
    return personalChat ? current.laneId : ownCopyLaneId(current.laneId, ofChat: current.id)
  }

  /// The PR badge chip's own condition: a PR the chat can show, not merely a
  /// lane that could have one.
  private var duoHasPullRequest: Bool {
    duoPanePrTag != nil || duoPanePr != nil || duoPanePrSummary != nil
  }

  private var workToolsGridContext: WorkToolsGridContext {
    let current = session ?? initialSession
    let isChat = current.map(isChatSession) ?? false
    let prNumber = duoPanePrTag?.githubPrNumber ?? duoPanePr?.githubPrNumber
    let prTitle = duoPanePrTag?.title ?? duoPanePr?.title
    let prLabel: String? = prNumber.map { num in
      if let t = nonEmptyTrimmed(prTitle) { return "#\(num) · \(t)" }
      return "PR #\(num)"
    }
    return WorkToolsGridContext(
      proofCount: personalChat ? 0 : artifacts.count,
      chatInfoCount: isChat ? workChatInfoItemCount(subagents: subagentSnapshots, scheduledWork: scheduledWorkSnapshots) : 0,
      prLabel: prLabel,
      prState: duoPanePrTag?.state ?? duoPanePr?.state,
      canShowPr: showsLaneActions && !personalChat,
      canShowChatInfo: isChat,
      canUseLaneTools: canUseWorkTools
    )
  }

  @ViewBuilder
  private var duoToolsGridContent: some View {
    WorkDuoToolsGridHost(
      laneId: duoToolLaneId,
      sessionId: sessionId,
      lanes: lanes,
      livePillStore: livePillStore,
      context: workToolsGridContext,
      remoteDevices: workRemoteWorkDevices(composerChatSummary?.remoteWork),
      onPickTab: { picked in
        switch picked {
        case .pr:
          showPrDetails()
        case .chatInfo:
          showChatInfo()
        case .proof:
          showProof()
        default:
          duoPane?.open(picked.duoToolTab)
        }
      }
    )
  }

  @ViewBuilder
  private var duoToolsPane: some View {
    if let duoPane {
      DuoToolsPane(
        model: duoPane,
        gridContent: { duoToolsGridContent },
        content: { tab, seed, targetLaneId in
          duoToolContent(tab, seed: seed, targetLaneId: targetLaneId)
        }
      )
    }
  }

  @ViewBuilder
  private func duoToolContent(_ tab: DuoToolTab, seed: DuoToolSeed, targetLaneId: String?) -> some View {
    switch tab {
    case .git:
      WorkDrawerGitTabView(laneId: duoToolLaneId, lanes: lanes)
    case .files:
      FilesRootScreen(
        preferredLaneId: duoToolLaneId.isEmpty ? nil : duoToolLaneId,
        embeddedInPane: true
      )
    case .simulator:
      duoResolvedDevicePane(kind: .ios, tab: .ios, seed: seed, overrideLaneId: targetLaneId)
    case .cloudIphone:
      duoLiveStageSlot(.cloudIphone(seed.cloudIphoneStatus ?? CloudIphoneLiveStore.shared.latestStatus), targetLaneId: duoToolLaneId)
    case .android:
      duoResolvedDevicePane(kind: .android, tab: .android, seed: seed, overrideLaneId: targetLaneId)
    case .macDesktop:
      duoResolvedDevicePane(kind: .screen, tab: .desktop, seed: seed, overrideLaneId: targetLaneId)
    case .appControl:
      duoResolvedDevicePane(kind: .app, tab: .appControl, seed: seed, overrideLaneId: targetLaneId)
    case .browser:
      // A computer that serves no picture of a tab gets its tabs as a sheet.
      if seed.browserStream || syncService.supportsWorkToolsBrowserTabFrame(laneId: duoToolLaneId) {
        duoLiveStageSlot(.browser(seed.laneState))
      } else {
        WorkToolsSheet(laneId: duoToolLaneId, tool: .browser, embedded: true)
      }
    case .pr:
      chatPullRequestView(embedded: true)
    case .createPr:
      chatCreatePrWizard(embedded: true)
    case .proof:
      duoProofContent
    case .chatInfo:
      chatInfoDetailsContent(sections: .all, embedded: true)
    }
  }

  /// Resolves the authoritative machine & lane for a device tool inside `DuoToolsPane`
  /// via the SAME `workDrawerResolveTarget` used on iPhone, so a Windows chat with an
  /// active Mac Studio simulator opens Mac Studio immediately instead of hitting Windows.
  @ViewBuilder
  private func duoResolvedDevicePane(
    kind: WorkDeviceKind,
    tab: WorkUnifiedToolTab,
    seed: DuoToolSeed,
    overrideLaneId: String?
  ) -> some View {
    WorkDuoResolvedDeviceHost(
      kind: kind,
      tab: tab,
      chatLaneId: duoToolLaneId,
      sessionId: sessionId,
      remoteDevices: workRemoteWorkDevices(composerChatSummary?.remoteWork),
      livePillStore: livePillStore,
      overrideLaneId: overrideLaneId,
      onClearOverride: { [weak pane = duoPane] in
        pane?.clearTargetLaneOverride()
      },
      onAskAgent: { message in
        Task { _ = await sendMessage(message) }
      },
      onResolvedLane: { resolvedLane, isRemote in
        let resolvedSeed: LiveStage.Seed
        switch kind {
        case .ios:
          let status = isRemote ? toolsRelay.remoteRead?(resolvedLane)?.apple : seed.appleStatus
          resolvedSeed = .simulator(status)
        case .android:
          let status = isRemote ? toolsRelay.remoteRead?(resolvedLane)?.android : seed.androidStatus
          resolvedSeed = .android(status)
        case .screen:
          let desktop = isRemote ? toolsRelay.remoteRead?(resolvedLane)?.macDesktop : seed.macDesktop
          resolvedSeed = .macDesktop(desktop)
        case .app:
          let app = isRemote ? toolsRelay.remoteRead?(resolvedLane)?.appControl : seed.appControl
          resolvedSeed = .appControl(app)
        }
        return AnyView(
          Group {
            if kind == .screen, !isRemote, !seed.macDesktopStream, !syncService.supportsMacDesktopStream(laneId: resolvedLane) {
              WorkToolsSheet(laneId: resolvedLane, tool: .macDesktop, embedded: true)
            } else if kind == .app, !isRemote, !seed.appControlStream, !syncService.supportsAppControlStream(laneId: resolvedLane) {
              WorkToolsSheet(laneId: resolvedLane, tool: .appControl, embedded: true)
            } else {
              duoLiveStageSlot(resolvedSeed, targetLaneId: resolvedLane)
            }
          }
        )
      },
      onResolvedCloudIphone: {
        AnyView(duoLiveStageSlot(.cloudIphone(seed.cloudIphoneStatus ?? CloudIphoneLiveStore.shared.latestStatus), targetLaneId: duoToolLaneId))
      }
    )
  }

  /// Builds the source-switching, ask-agent, and full-screen-to-pane docking context
  /// shared by `LiveStage`.
  private func makeLiveStageSourceContext() -> LiveStageSourceContext {
    let remoteDevices = workRemoteWorkDevices(composerChatSummary?.remoteWork)
    return LiveStageSourceContext(
      chatLaneId: duoToolLaneId,
      remoteDevices: remoteDevices,
      isAgentTurnActive: chatTurnRuns,
      onAskAgent: { message in
        Task { _ = await sendMessage(message) }
      },
      onSwitchSource: { [weak pane = duoPane] kind, option in
        // Keep the open pane tab aligned with the selected iOS source in both
        // directions (Mac simulator <-> Cloud iPhone) without opening a closed
        // pane during full-screen streaming.
        if let pane, pane.isOpen, kind == .ios {
          if !option.isCloudIphone && pane.tab == .cloudIphone {
            pane.open(.simulator, targetLaneId: nil)
            return
          }
          if option.isCloudIphone && pane.tab == .simulator {
            pane.open(.cloudIphone, targetLaneId: nil)
            return
          }
        }
        // Clear any pinned remote/local override after an explicit Source
        // switch so folds and pane re-resolves honor the user's new pick.
        pane?.clearTargetLaneOverride()
      },
      onRequestDock: duoPane == nil ? nil : { [weak pane = duoPane] kind, laneId, _ in
        let tab: DuoToolTab
        switch kind {
        case .simulator: tab = .simulator
        case .cloudIphone: tab = .cloudIphone
        case .android: tab = .android
        case .macDesktop: tab = .macDesktop
        case .appControl: tab = .appControl
        case .browser: tab = .browser
        }
        let isRemote = !laneId.isEmpty && laneId != duoToolLaneId
        pane?.open(tab, targetLaneId: laneId, targetIsRemote: isRemote)
      }
    )
  }

  /// Opens the Unified Work Tools Bento Grid on iPhone (`initialTab == nil`) or
  /// Duo/iPad (`duoPane.openGrid()`), or jumps straight into a named tool when
  /// `tab != nil`.
  private func openUnifiedToolsDrawer(initial tab: WorkUnifiedToolTab? = nil) {
    guard canUseWorkTools else { return }
    if let duoPane {
      if let tab {
        duoPane.open(tab.duoToolTab)
      } else {
        duoPane.openGrid()
      }
    } else {
      unifiedToolsDrawerRequest = WorkUnifiedToolsDrawerRequest(initialTab: tab)
    }
  }

  /// Points the hand-off cards at this chat's tools: its lane now, and how a tool opens here.
  private func setHeldTools() -> WorkHeldTools {
    heldTools.laneId = { duoToolLaneId }
    heldTools.open = { facts in
      switch facts.kind {
      case "browser": openUnifiedToolsDrawer(initial: .browser)
      case "ios": openUnifiedToolsDrawer(initial: .ios)
      case "android": openUnifiedToolsDrawer(initial: .android)
      default: openUnifiedToolsDrawer(initial: .desktop)
      }
      return true
    }
    return heldTools
  }

  /// A "Watch on this iPhone" card: the simulator of the lane the card names,
  /// pinned like a live pill tap, so the chat's saved device choice (another
  /// Mac, the Cloud iPhone) never opens instead.
  private func openWatchedSimulator(laneId: String) {
    guard canUseWorkTools, !laneId.isEmpty else { return }
    if let duoPane {
      duoPane.open(.simulator, targetLaneId: laneId, targetIsRemote: laneId != duoToolLaneId)
    } else {
      LiveStage.shared.open(
        .simulator(nil),
        laneId: laneId,
        chatSessionId: sessionId,
        fromPane: false,
        onClose: nil,
        sourceContext: makeLiveStageSourceContext()
      )
    }
  }

  /// Opens DAEX Cloud iPhone directly onto `LiveStage` (full-screen on iPhone,
  /// beside/above/fullScreen on iPad & foldable Duo — retiring the old modal sheet).
  private func openCloudIphoneOnLiveStage() {
    guard canUseWorkTools else { return }
    if let duoPane {
      duoPane.open(.cloudIphone)
    } else {
      var stagePreview: LiveStagePreview?
      #if DEBUG
      if WorkRootPreviewFixture.active != nil {
        stagePreview = Self.liveStagePreview(.cloudIphone)
      }
      #endif
      LiveStage.shared.open(
        .cloudIphone(CloudIphoneLiveStore.shared.latestStatus),
        laneId: duoToolLaneId,
        chatSessionId: sessionId,
        fromPane: false,
        onClose: nil,
        preview: stagePreview,
        sourceContext: makeLiveStageSourceContext()
      )
    }
  }

  /// A live stream (the simulator, Cloud iPhone, the Android emulator, the lane's screen,
  /// App Control, a browser tab) puts itself on stage over the pane, seeded with the state the chip was
  /// already showing; the pane only holds its place. Watching stays the
  /// default, and Control is the viewer's own deliberate act.
  private func duoLiveStageSlot(_ seed: LiveStage.Seed, targetLaneId: String? = nil) -> some View {
    LiveStagePaneSlot(
      laneId: targetLaneId ?? duoToolLaneId,
      chatSessionId: sessionId,
      seed: seed,
      onClose: { [weak pane = duoPane] in pane?.close() },
      preview: Self.fixtureStagePreview(seed.kind),
      sourceContext: makeLiveStageSourceContext()
    )
  }

  /// Forwarders so internal call sites keep using `Self.fixtureStagePreview` /
  /// `Self.liveStagePreview` while external callers use `WorkSessionDestinationView`.
  static func fixtureStagePreview(_ kind: LiveStage.Kind) -> LiveStagePreview? {
    WorkSessionDestinationView.fixtureStagePreview(kind)
  }

  #if DEBUG
  static func liveStagePreview(_ kind: LiveStage.Kind) -> LiveStagePreview {
    WorkSessionDestinationView.liveStagePreview(kind)
  }
  #endif

  private var duoProofContent: some View {
    WorkProofSheet(
      artifacts: artifacts,
      transcript: transcript,
      artifactContent: $artifactContent,
      isRefreshing: artifactRefreshInFlight,
      refreshError: artifactRefreshError,
      onRefresh: { await refreshArtifacts(force: true, userInitiated: true) },
      onLoadArtifact: { artifact, intent in
        await loadThisChatArtifact(artifact, intent)
      },
      embedded: true
    )
    .onAppear {
      handleProofDrawerPresented(true)
    }
  }

  /// On a Lead's chat, the instant before which a helper's failure is history.
  private var leadFailuresSettledAt: Date? {
    guard chatLead != nil, let session else { return nil }
    let roster = effectiveChatChildRoster.withLiveRows(liveLeadChildren)
    return workLeadFailuresSettledAt(
      session: session,
      summary: composerChatSummary,
      state: workCanonicalSessionState(session: session, summary: composerChatSummary, now: Date()),
      latestOwnChildStartedAt: workLatestOwnChildStart(
        // By id: a helper this open chat just started is in no list yet.
        of: sessionId, in: roster.childrenById.values, summaries: roster.summaries, archivedIds: roster.archivedIds
      )
    )
  }

  /// Chat Info over this chat's own transcript snapshot. Shared by the sheet and
  /// the pane so the two can never show different rosters.
  @ViewBuilder
  private var chatInfoDetailsContent: some View {
    chatInfoDetailsContent(sections: .all, embedded: false)
  }

  @ViewBuilder
  private func chatInfoDetailsContent(sections: WorkChatInfoSections, embedded: Bool) -> some View {
    let threadSnapshot = threadModel?.frame?.snapshot ?? .empty
    let managedLaneNamesById: [String: String] = Dictionary(
      effectiveChatChildRoster.managed.compactMap { child in
        let name = threadLaneName(child)
        return name.isEmpty ? nil : (child.id, name)
      },
      uniquingKeysWith: { first, _ in first }
    )
    WorkChatInfoDetailsSheet(
      sections: sections,
      sessionId: sessionId,
      subagentSnapshots: subagentSnapshots,
      managedChildIds: effectiveChatChildRoster.managedIds,
      leadConfig: chatLead,
      failuresSettledAt: leadFailuresSettledAt,
      managedLaneNamesById: managedLaneNamesById,
      scheduledWorkSnapshots: scheduledWorkSnapshots,
      scheduledWorkPaused: composerChatSummary?.scheduledWorkPaused == true,
      nextWakeAt: workEffectiveNextWakeAt(session: session, summary: composerChatSummary),
      provider: subagentProvider,
      expandedTaskIds: $expandedSubagentDetailIds,
      sessionModel: composerChatSummary?.model,
      sourceRefs: threadSnapshot.sourceRefs,
      omittedSourceRefCount: threadSnapshot.omittedSourceRefCount,
      taskList: threadSnapshot.taskList,
      onResolveSourceFavicons: { domains in try await syncService.resolveSourceFavicons(domains: domains) },
      onSelect: handleSubagentSelection,
      onCancelScheduledWork: scheduledWorkCancelAction,
      onSetScheduledWorkPaused: scheduledWorkPauseAction,
      eventWaitSource: eventWaitSource,
      onStopTask: stopTaskAction,
      proof: personalChat ? [] : artifacts,
      hasProofCitations: !personalChat && hasProofCitations,
      onShowProof: personalChat ? nil : {
        if duoUsesPane {
          duoPane?.open(.proof)
        } else {
          // The proof drawer replaces this sheet.
          closeChatInfoThen { artifactDrawerPresented = true }
        }
      },
      embedded: embedded,
      accountFooter: chatAccountFooter,
      onSetGoal: chatInfoSetGoalAction,
      setGoalLockedReason: chatInfoSetGoalLockedReason,
      teamEntry: chatInfoTeamEntry(sections: sections),
      shells: effectiveChatChildRoster.shells,
      onOpenShell: { shell in
        requestWorkNavigation(WorkSessionNavigationRequest(sessionId: shell.id, laneId: shell.laneId))
      }
    )
    .task(id: sessionId) { await refreshCliScheduledWork() }
  }

  /// The chat's team (an Antigravity swarm or a Claude agent team), above its
  /// agents: the way into the team board. Only those two agents run teams.
  private func chatInfoTeamEntry(sections: WorkChatInfoSections) -> AnyView? {
    guard sections.contains(.agents),
          subagentProvider == "antigravity" || subagentProvider == "claude",
          workTeamBoardServed(sessionId: sessionId)
    else { return nil }
    return AnyView(WorkTeamBoardEntry(sessionId: sessionId, syncService: syncService))
  }

  /// A provider whose goal is a `/goal` turn takes a new one between turns
  /// only (desktop `GoalCard` `locked`): the row says so while a turn runs.
  private var chatInfoSetGoalLockedReason: String? {
    guard let summary = composerChatSummary,
          WorkChatGoalControls.forProvider(summary.provider)?.betweenTurns == true
    else { return nil }
    let turnActive = liveTurnActiveHint == true
      || normalizedWorkChatSessionStatus(session: session, summary: chatSummary) == "active"
    guard turnActive else { return nil }
    let name = ADESharedTheme.providerDisplayName(for: summary.provider) ?? "The agent"
    return "\(name) takes a goal between turns."
  }

  /// Chat Info's "Set a goal" (desktop `GoalCard` with no goal): the chat's
  /// provider has goals, the chat's own machine takes `chat.setGoal` (the
  /// brain picks the engine: Codex's goal API, a `/goal` turn, Muse's MSP), and
  /// no goal is in force; a live goal has the composer chip instead.
  private var chatInfoSetGoalAction: ((String) -> Void)? {
    guard !isRetiredCursorChat,
          let summary = composerChatSummary,
          WorkChatGoalControls.forProvider(summary.provider) != nil,
          syncService.supportsChatRemoteAction("chat.setGoal", sessionId: sessionId)
    else { return nil }
    let frame = threadModel?.frame
    let live = workChatGoalModel(
      provider: summary.provider,
      claudeGoal: frame.map(\.claudeGoal) ?? summary.claudeGoal,
      codexGoal: summary.codexGoal,
      chatGoal: frame.map(\.chatGoal) ?? summary.chatGoal
    )
    guard live == nil else { return nil }
    return { objective in Task { await runChatGoalAction("chat.setGoal", objective: objective) } }
  }

  /// Which login, API key, or source this chat runs on, and the switch to
  /// another compatible one on the chat's own machine.
  private var chatAccountFooter: AnyView? {
    guard let summary = composerChatSummary else { return nil }
    let provider = summary.provider.lowercased()
    let status: String = normalizedWorkChatSessionStatus(session: session ?? initialSession, summary: chatSummary ?? initialChatSummary)
    let machineKey = AccountService.shared.accountMachineKey(forFleetKey: chatMachineKey) ?? chatMachineKey
    let isCloud = providerSignInIsAdeCloud
    let keptSeparate: Bool = {
      if isCloud { return false }
      let known = AccountService.shared.machines.first {
        $0.machineKey == machineKey || $0.machineKey == chatMachineKey
      }?.keptSeparate
      return known ?? true
    }()
    let isSideChat = nonEmptyTrimmed(summary.sideChatParentSessionId) != nil
    let canSwitchConnections = !isReadOnlyQuickLook
      && !isTerminalSession
      && !isSideChat
      && providerSignInHost != nil
      && syncService.canInvokeChatRemoteAction("chat.updateSession", sessionId: sessionId)
    let switchConnection: (@MainActor (WorkChatAccountConnectionTarget) async -> String?)?
    if canSwitchConnections {
      let targetModel = summary.modelId ?? summary.model
      switchConnection = { target in
        await switchChatAccountConnection(to: target, modelId: targetModel)
      }
    } else {
      switchConnection = nil
    }
    let cachedProviderEmail = providerSignInHost.flatMap { host in
      workProviderConnectionAccountEmail(
        from: syncService.cachedBundledAiStatus(for: host, sessionId: sessionId),
        provider: provider
      )
    }
    let note = WorkChatAccountNote(
      provider: provider,
      modelId: summary.modelId ?? summary.model,
      instanceId: summary.instanceId,
      presetId: summary.presetId,
      credentialId: summary.credentialId,
      openCodeSelection: summary.openCodeSelection,
      antigravityGoogle: summary.antigravityGoogle,
      providerAccountEmail: cachedProviderEmail,
      pendingAccountSwitch: summary.pendingAccountSwitch,
      machineKey: isCloud ? IntegrationWhereScope.cloudKey : machineKey,
      isCloud: isCloud,
      keptSeparate: keptSeparate,
      cacheKey: "\(chatMachineKey)|\(provider)",
      loadAccounts: chatAccountRegistryLoader(provider: provider),
      // The live turn flag wins; the session row lags it after a turn ends.
      busy: liveTurnActiveHint ?? (status == "active"),
      onSwitch: (isTerminalSession || isSideChat) ? nil : chatAccountSwitchAction,
      onSwitchConnection: switchConnection
    )
    return AnyView(note)
  }

  /// The chat's pull request, as the PRs tab shows it (Overview / Files /
  /// Checks, merge controls), loaded through the PRs domain exactly as that
  /// tab loads it. The chat's own PR surfaces stay around it: the switcher
  /// between the PRs this chat links, and its PR watch. With no PR yet, the
  /// chat's own page offers to create or link one.
  @ViewBuilder
  private func chatPullRequestView(embedded: Bool) -> some View {
    if let prId = chatPullRequestId {
      let route = resolvedChatPrRoute(for: prId)
      if embedded {
        chatPrDetailView(route: route, embedded: true)
          .id(route.effectiveRouteId)
      } else {
        NavigationStack {
          chatPrDetailView(route: route, embedded: false)
            .toolbar {
              ToolbarItem(placement: .cancellationAction) {
                Button("Done") { prDetailsPresented = false }
              }
              ToolbarItem(placement: .topBarTrailing) {
                chatPullRequestAccessory
              }
            }
        }
        .id(route.effectiveRouteId)
      }
    } else {
      chatPrDetailsContent(embedded: embedded)
    }
  }

  private struct ResolvedChatPrRoute {
    let effectiveRouteId: String
    let repoOwner: String?
    let repoName: String?
    let prNumber: Int?
    let isRemoteLane: Bool
  }

  private func resolvedChatPrRoute(for prId: String) -> ResolvedChatPrRoute {
    let urlCoords = duoPanePrTag.flatMap { prGitHubCoordinates(fromUrl: $0.githubUrl) }
    let routeCoords = prGitHubCoordinates(fromRouteId: prId)
    let repoOwner = [duoPanePr?.repoOwner, duoPanePrSummary?.repoOwner, urlCoords?.repoOwner, routeCoords?.repoOwner]
      .compactMap(nonEmptyTrimmed)
      .first
    let repoName = [duoPanePr?.repoName, duoPanePrSummary?.repoName, urlCoords?.repoName, routeCoords?.repoName]
      .compactMap(nonEmptyTrimmed)
      .first
    let prNumber = [duoPanePr?.githubPrNumber, duoPanePrSummary?.githubPrNumber, duoPanePrTag?.githubPrNumber, urlCoords?.githubPrNumber, routeCoords?.githubPrNumber]
      .compactMap { $0 }
      .first { $0 > 0 }
    let isRemoteLane = isRemoteMachineChat || isWorkRemoteLaneId(headerMenuLaneId)
    let effectiveRouteId: String = {
      // A chat on another computer or DAEX Cloud holds a PR row UUID from that
      // remote computer, which does not exist in the workspace owner's local
      // `pull_requests` table. Route by GitHub coordinates so `PrDetailView`
      // loads its full detail via `prs.getMobileGithubDetail` (and still
      // matches a local row if the workspace owner happens to track the PR).
      if (isRemoteLane || routeCoords != nil),
         let repoOwner, let repoName, let prNumber {
        return prSyntheticGitHubId(repoOwner: repoOwner, repoName: repoName, githubPrNumber: prNumber)
      }
      return prId
    }()
    return ResolvedChatPrRoute(
      effectiveRouteId: effectiveRouteId,
      repoOwner: repoOwner,
      repoName: repoName,
      prNumber: prNumber,
      isRemoteLane: isRemoteLane
    )
  }

  private func chatPrDetailView(route: ResolvedChatPrRoute, embedded: Bool) -> PrDetailView {
    let remoteLink: PrRemoteLaneLink? = {
      guard route.isRemoteLane,
        let parsed = workParseRemoteLaneId(headerMenuLaneId),
        let repoOwner = route.repoOwner,
        let repoName = route.repoName,
        let prNumber = route.prNumber
      else { return nil }
      let name = lanes.first(where: { $0.id == headerMenuLaneId })?.name ?? duoPanePr?.laneName ?? duoPanePr?.headBranch ?? duoPanePrSummary?.headBranch
      return PrRemoteLaneLink(
        repoOwner: repoOwner,
        repoName: repoName,
        githubPrNumber: prNumber,
        laneId: headerMenuLaneId,
        laneName: name,
        machineKey: parsed.machineKey,
        machineName: syncService.chatMachineName(sessionId: sessionId) ?? "Remote computer"
      )
    }()
    return PrDetailView(
      prId: route.effectiveRouteId,
      transitionNamespace: nil,
      requestedRepoOwner: route.repoOwner,
      requestedRepoName: route.repoName,
      availableLanes: lanes,
      remoteLaneLink: remoteLink,
      surface: .chat,
      embedded: embedded,
      embeddedHeaderAccessory: embedded ? AnyView(chatPullRequestAccessory) : nil
    )
  }

  /// The id the PRs tab knows the chat's PR by. Falls back to synthetic GitHub
  /// coordinates (`gh:owner/repo#number`) when the PR was matched from GitHub
  /// or lives on another machine so the full `PrDetailView` opens immediately.
  private var chatPullRequestId: String? {
    if let id = (duoPanePr?.id ?? duoPanePrSummary?.id ?? duoPanePrTag?.prId)?
      .trimmingCharacters(in: .whitespacesAndNewlines),
       !id.isEmpty {
      return id
    }
    if let tag = duoPanePrTag {
      if let coords = prGitHubCoordinates(fromUrl: tag.githubUrl) {
        return prSyntheticGitHubId(
          repoOwner: coords.repoOwner,
          repoName: coords.repoName,
          githubPrNumber: coords.githubPrNumber
        )
      }
      if sharesActiveProjectRepo,
         let item = syncService.laneGithubPrItems.first(where: { $0.githubPrNumber == tag.githubPrNumber }),
         !item.repoOwner.isEmpty, !item.repoName.isEmpty {
        return prSyntheticGitHubId(for: item)
      }
    }
    return nil
  }

  /// The chat's own controls beside the PR: which linked PR (when it links
  /// several), and Watch / Ship.
  @ViewBuilder
  private var chatPullRequestAccessory: some View {
    Group {
      if laneChatPrs.count > 1 {
        DuoPaneActionMenu(title: "Switch pull request", systemImage: "arrow.triangle.swap") {
          Picker("Pull request", selection: Binding(
            get: { duoPanePr?.id ?? "" },
            set: { selectChatPr($0) }
          )) {
            ForEach(laneChatPrs) { pr in
              Text(verbatim: "#\(pr.githubPrNumber) \(pr.title)").tag(pr.id)
            }
          }
        }
      }
      if let watch = duoPanePrWatch {
        DuoPaneRowOnly {
          WorkChatPrWatchChip(model: watch) { mode in Task { await setPrChatWatch(mode: mode) } }
        }
      }
    }
  }

  /// The phone's PR sheet: the PRs tab's detail at full height, or the
  /// chat's own create/link page (a medium sheet) when there is no PR yet.
  @ViewBuilder
  private var chatPullRequestSheet: some View {
    if chatPullRequestId != nil {
      chatPullRequestView(embedded: false)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    } else {
      chatPrDetailsContent
        .presentationDetents([.height(500), .large])
        .presentationDragIndicator(.visible)
        .presentationContentInteraction(.scrolls)
    }
  }

  /// The PR summary the header menu's "View PR details" shows, shared by its
  /// sheet and the pane.
  private var chatPrDetailsContent: some View {
    chatPrDetailsContent(embedded: false)
  }

  private func chatPrDetailsContent(embedded: Bool) -> some View {
    WorkChatPrDetailsSheet(
      tag: duoPanePrTag,
      pr: duoPanePr,
      summary: duoPanePrSummary,
      snapshot: prDetailsSnapshot,
      laneColor: headerMenuLaneColor,
      canCreate: canCreatePullRequestForHeaderLane,
      createBlockedReason: createPullRequestBlockedReason,
      isRefreshing: prDetailsRefreshing,
      errorMessage: prDetailsError,
      onRefresh: {
        Task { await refreshChatPrDetails(force: true) }
      },
      onCreate: {
        presentCreateLanePr()
      },
      onOpenPrsTab: {
        // The DISPLAYED PR decides, not the lane's resolved one: a PR this
        // chat linked from another lane shows in the switcher while
        // `lanePrTag` stays nil, and branching on the lane tag sent the
        // user to the creation flow instead of to the PR they picked.
        if duoPanePrTag == nil {
          openPrCreationInPrsTab()
        } else {
          openLaneOpenPr()
        }
      },
      onOpenGitHub: openLanePrOnGitHub,
      linkedPrs: laneChatPrs,
      selectedPrId: duoPanePr?.id,
      onSelectPr: { selectChatPr($0) },
      stackOffer: visibleChatStackOffer,
      linkablePrs: chatPrLinkableCatalog,
      canLink: showsHostLive && !sessionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      linkBusy: chatPrLinkBusy,
      onLinkStack: { Task { await linkChatStackOffer() } },
      onDismissStackOffer: {
        if let offer = visibleChatStackOffer {
          dismissedStackOfferKey = "\(sessionId):\(offer.stackNumber)"
        }
      },
      onLinkPr: { prId, allowCrossLane in
        Task { await linkChatPr(prId: prId, allowCrossLane: allowCrossLane) }
      },
      onUnlink: { Task { await unlinkCurrentChatPr() } },
      embedded: embedded,
      prWatch: embedded ? duoPanePrWatch : nil,
      onSetPrWatch: embedded ? { mode in Task { await setPrChatWatch(mode: mode) } } : nil
    )
  }

  /// The PR trio, with the fixture's own PR in DEBUG screenshot runs (the
  /// fixture host has no synced PR rows for the resolver to find).
  private var duoPanePrTag: LanePrTag? {
    #if DEBUG
    if let preview = DuoWorkPreviewState.pr { return preview.tag }
    #endif
    return chatDisplayPrTag
  }

  private var duoPanePr: PullRequestListItem? {
    #if DEBUG
    if let preview = DuoWorkPreviewState.pr { return preview.pr }
    #endif
    return chatDisplayPr
  }

  /// The PR page's Watch / Ship control, with the fixture's own watch in
  /// DEBUG screenshot runs (no host to read the watch from).
  private var duoPanePrWatch: WorkChatPrWatchModel? {
    #if DEBUG
    if let preview = DuoWorkPreviewState.pr, chatPrWatchModel == nil {
      return WorkChatPrWatchModel(
        prNumber: preview.tag.githubPrNumber,
        mode: "watch",
        holding: false,
        lastToldAt: nil,
        lastToldSummary: nil,
        armedByAgent: false,
        busy: false,
        error: nil,
        unknown: false
      )
    }
    #endif
    return chatPrWatchModel
  }

  private var duoPanePrSummary: PrSummary? {
    #if DEBUG
    if DuoWorkPreviewState.pr != nil { return nil }
    #endif
    return chatDisplayPrSummary
  }

  /// Opening a menu item that lives in the pane must not also present its
  /// sheet. `origin` is the corner the pane grows from: the pill row's
  /// (bottom-leading) or the toolbar's (top-trailing).
  private func showChatInfo(origin: UnitPoint = .topTrailing) {
    if duoUsesPane {
      duoPane?.open(.chatInfo, origin: origin)
      refreshChatInfoSnapshots()
      Task { await refreshRemoteSubagentSnapshots() }
    } else {
      Task { await prepareChatInfoPresentation() }
    }
  }

  private func showProof() {
    if duoUsesPane {
      duoPane?.open(.proof)
    } else {
      artifactDrawerPresented = true
    }
  }

  private func showPrDetails(origin: UnitPoint = .topTrailing) {
    if duoUsesPane {
      duoPane?.open(.pr, origin: origin)
      Task { await refreshChatPrDetails(force: true) }
    } else {
      presentChatPrDetails()
    }
  }

  /// A Tools menu item or a tile: the tool beside the thread on a wide
  /// display, its sheet or viewer on the phone (exactly what its pill opens).
  private func openChatTool(_ tab: DuoToolTab, origin: UnitPoint = .topTrailing) {
    switch tab {
    case .pr:
      showPrDetails(origin: origin)
    case .createPr:
      presentCreateLanePr()
    case .chatInfo:
      showChatInfo(origin: origin)
    case .proof:
      showProof()
    case .git:
      openUnifiedToolsDrawer(initial: .git)
    case .files:
      openUnifiedToolsDrawer(initial: .files)
    case .cloudIphone:
      openCloudIphoneOnLiveStage()
    case .simulator, .android, .macDesktop, .appControl, .browser:
      guard canUseWorkTools else { return }
      if let duoPane {
        duoPane.open(tab, origin: origin)
      } else if let chip = toolsRelay.chips.first(where: { $0.duoToolTab == tab }) {
        toolsRelay.open(chip)
      } else {
        openUnifiedToolsDrawer(initial: WorkUnifiedToolTab(duoToolTab: tab))
      }
    }
  }

  /// The running tools, as the Tools menus list them.
  private var chatToolMenuItems: [WorkChatToolMenuItem] {
    toolsRelay.chips.map { WorkChatToolMenuItem(tab: $0.duoToolTab, detail: $0.displayLabel) }
  }

  /// What the Chat Info pill says: agents or background work running now,
  /// else the proof filed. Nil when neither, so the pill only shows while
  /// something is going on.
  private var chatInfoPillModel: WorkChatInfoPillModel? {
    let runningAgents = workChatInfoSubagents(subagentSnapshots).filter { $0.status == .running }.count
    let runningBackground = workChatInfoBackgroundItems(scheduledWorkSnapshots).filter {
      $0.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "running"
    }.count
    return WorkChatInfoPillModel(
      running: runningAgents + runningBackground,
      proof: personalChat ? 0 : artifacts.count,
      hasCitations: !personalChat && hasProofCitations
    )
  }

  /// The stacked layout's top half with nothing open: the canonical Bento Card Grid.
  private var duoToolTiles: some View {
    ZStack {
      WorkToolsPickerBackdropView()
      duoToolsGridContent
    }
  }

  /// The wide column's subtitle: machine · lane · model, the three facts that
  /// tell two chats with the same title apart. The machine goes first: a
  /// narrow column (the book pose) cuts the end of the line, and the machine
  /// is where a message sent here runs, while the model chip in the prompt
  /// box names the model too.
  private var duoChatSubtitle: String? {
    let current = session ?? initialSession
    var parts: [String] = []
    if let machine = sessionDestinationNavigationSubtitle { parts.append(machine) }
    if let current,
       let lane = nonEmptyTrimmed(shownLaneName(current)) {
      parts.append(lane)
    }
    if !isTerminalSession {
      let model = shortModelLabel(composerChatSummary?.model)
      if !model.isEmpty { parts.append(model) }
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  /// The wide chat's toolbar: Chat Info, Tools and ⋯, drawn from the same
  /// menu model as the phone's ⋯ (DuoWorkSplit.swift).
  private func duoChatRail(_ pane: DuoWorkPaneModel) -> DuoChatRail {
    let current = session ?? initialSession
    let place = syncService.place(ofSession: sessionId)
    let menu = current.map(headerMenuModel) ?? WorkChatHeaderMenuModel(
      chatInfoCount: 0,
      artifactCount: 0,
      showsLaneActions: false,
      prTag: nil,
      prGitHubUrlAvailable: false,
      prLinkCopied: false,
      laneAvailable: false,
      createPrBlockedReason: nil,
      sessionPinned: false,
      sessionIdCopied: false,
      sessionDeepLinkCopied: false,
      showsProof: false,
      showsPinAction: false,
      showsSessionLink: false
    )
    let isChat = current.map(isChatSession) ?? false
    return DuoChatRail(
      pane: pane,
      model: DuoChatRailModel(
        title: sessionDestinationNavigationTitle,
        subtitle: duoChatSubtitle,
        provider: composerChatSummary?.provider ?? current?.toolType,
        menu: menu,
        session: current,
        isChat: isChat,
        prBadge: duoPrLabelInHeader ? chatPrBadgeModel : nil,
        laneShare: chatLaneShareState,
        terminalHeader: isTerminalSession ? terminalHeader : nil,
        terminalMachineKey: isTerminalSession ? sessionCloudMachineKey : nil,
        terminalMachineName: isTerminalSession ? sessionDestinationNavigationSubtitle : nil,
        chatLaneId: personalChat ? nil : (current?.laneId ?? composerChatSummary?.laneId),
        personalChat: personalChat
      ),
      showsSidebarButton: !duoShowsSidebar && onDuoToggleSidebar != nil,
      actions: DuoChatRailActions(
        onToggleSidebar: onDuoToggleSidebar,
        onChatInfo: { showChatInfo() },
        onOpenToolsGrid: { openUnifiedToolsDrawer(initial: nil) },
        onOpenTool: { openChatTool($0) },
        onOpenCloudIphone: { openCloudIphoneOnLiveStage() },
        onCreatePullRequest: { presentCreateLanePr() },
        onOpenLane: { openSessionLane() },
        onRename: { presentSessionRename() },
        onRestartAgent: { Task { await restartAgentSession(stopFirst: false) } },
        onCopySessionId: { copyCurrentSessionId() },
        onCopySessionDeepLink: { copyCurrentSessionDeepLink() },
        onTogglePinned: { Task { await toggleCurrentSessionPinned() } },
        onDelete: { Task { await deleteCurrentChatSession(at: place) } }
      )
    )
  }

  /// The chat's PR as a badge (the pill above the composer, or the header
  /// label), or nil when the chat shows none.
  private var chatPrBadgeModel: WorkChatPrBadgeModel? {
    guard WorkChatLanePrPolicy(showsLaneActions: showsLaneActions).rendersPrBadge else { return nil }
    return workChatPrBadgeModel(
      tag: duoPanePrTag,
      pr: duoPanePr,
      summary: duoPanePrSummary,
      linkedCount: laneChatPrs.count
    )
  }

  /// The PR shows as a label in the chat's header while the chat has the room
  /// for it: held landscape on the Duo, alone on the right (no pane beside
  /// it). Squeezed (pane open, upright, iPad, phone) it is the pill instead.
  private var duoPrLabelInHeader: Bool {
    duoPane != nil && duoLayout.hasEdgeBar && !duoPaneOpen && duoWorkFamily != .tall
      && duoColumnWidth >= DuoWorkMetrics.headerPrMinColumnWidth
  }

  /// DEBUG screenshots only: opens the fixture's tool tab once the chat is up.
  private var duoPanePreviewKey: String {
    #if DEBUG
    "\(sessionId)|\(duoPaneOpen)|\(duoPane?.previewToolChipCount ?? 0)"
    #else
    ""
    #endif
  }

  private func openDuoPreviewTabIfNeeded() {
    #if DEBUG
    guard WorkRootPreviewFixture.active != nil else { return }
    if DuoWorkPreviewState.showsGrid, DuoWorkPreviewState.openedSessions.insert(sessionId).inserted {
      if let duoPane {
        duoPane.openGrid()
      } else {
        Task { @MainActor in
          try? await Task.sleep(for: .milliseconds(700))
          openUnifiedToolsDrawer(initial: nil)
        }
      }
      return
    }
    guard let tab = DuoWorkPreviewState.tab,
          DuoWorkPreviewState.openedSessions.insert(sessionId).inserted
    else { return }
    if tab == .chatInfo { refreshChatInfoSnapshots() }
    if duoPane != nil {
      // The lane's screen and App Control stream from drawn stand-ins in a
      // fixture; seeded here because the tab can open before the chips' poll.
      if tab == .macDesktop || tab == .appControl {
        let state = DuoWorkPreviewState.laneTools?.state
        duoPane?.open(tab, seed: DuoToolSeed(
          macDesktop: state?.macDesktop,
          appControl: state?.appControl,
          appControlStream: true,
          macDesktopStream: true
        ))
      } else {
        duoPane?.open(tab)
      }
    } else {
      // The phone layout: the sheet the pill opens, once the push has landed.
      Task { @MainActor in
        try? await Task.sleep(for: .milliseconds(900))
        openChatTool(tab)
      }
    }
    #endif
  }

  private func headerMenuModel(_ session: TerminalSessionSummary) -> WorkChatHeaderMenuModel {
    WorkChatHeaderMenuModel(
      // Chat Info now owns subagents + background + schedule, so its badge count
      // is the sum across all three sections (mirrors desktop's chat-info pane).
      chatInfoCount: workChatInfoItemCount(
        subagents: subagentSnapshots,
        scheduledWork: scheduledWorkSnapshots
      ),
      artifactCount: artifacts.count,
      showsLaneActions: showsLaneActions && !personalChat,
      prTag: lanePrTag,
      prGitHubUrlAvailable: !lanePrGitHubUrlString.isEmpty,
      prLinkCopied: prLinkCopied,
      laneAvailable: !headerMenuLaneId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      createPrBlockedReason: createPullRequestBlockedReason,
      sessionPinned: session.pinned,
      sessionIdCopied: sessionIdCopied,
      sessionDeepLinkCopied: sessionDeepLinkCopied,
      sessionId: session.id,
      sessionMuted: syncInputs.account.isMuted,
      showsProof: !personalChat,
      showsPinAction: !personalChat,
      accountPinId: personalChat ? accountChatPinId(sessionId: session.id) : nil,
      showsSessionLink: !personalChat,
      showsRename: true,
      // Optional on mobile: an older host has no restart, and the item hides.
      showsRestartAgent: !isRetiredCursorChat
        && (isChatSession(session) || terminalIsAgentCli(session))
        && syncService.supportsChatRemoteAction("chat.restartSession", sessionId: session.id),
      terminalDeleteLabel: isChatSession(session) ? nil : (isStoppableRuntimeSession(session) ? "Stop & delete" : "Delete session"),
      tools: personalChat ? [] : chatToolMenuItems,
      // Only while the account has the ADE Cloud iPhone on (the account
      // server's answer): anyone else sees no button at all.
      showsCloudIphone: !personalChat && syncInputs.account.phoneOn
        && syncService.supportsChatRemoteAction("cloudPhone.status", sessionId: sessionId),
      hasPullRequest: showsLaneActions && !personalChat && duoHasPullRequest,
      canCreatePullRequest: showsLaneActions && !personalChat && !duoHasPullRequest
        && canCreatePullRequestForHeaderLane,
      actionsKey: chatActionsKey(session),
      sideChatStatus: !isRetiredCursorChat && isChatSession(session) && offersSideChat
        ? workSideChatMenuStatus(
          exists: currentSideChatSessionId != nil,
          answering: currentSideChatStatus.answering,
          turnsBehind: currentSideChatStatus.turnsBehind
        )
        : nil,
      isLead: chatLead != nil,
      place: syncService.place(ofSession: sessionId),
      offersCall: !isRetiredCursorChat && isChatSession(session) && VoicePreferencesStore.shared.value.enabled && syncService.offersVoiceCall(sessionId: session.id)
    )
  }

  /// Everything the shared actions list draws from the session, so an open
  /// ⋯ is rebuilt when (and only when) one of its items would change.
  private func chatActionsKey(_ session: TerminalSessionSummary) -> String {
    let summary = composerChatSummary
    let muted = syncInputs.account.isMuted
    var parts: [String] = [session.id, session.title, session.status]
    parts.append(session.pinned ? "pinned" : "-")
    parts.append(session.isSnoozed() ? "snoozed" : "-")
    parts.append(session.settledAt ?? "-")
    parts.append(session.attentionRequestedAt ?? "-")
    parts.append(String(describing: summary?.spawnKind))
    parts.append(summary?.orchestrationParentSessionId ?? "-")
    parts.append(muted ? "muted" : "-")
    return parts.joined(separator: "|")
  }

  /// Follows the switcher: "Open on GitHub" must open the PR on screen, not the
  /// one the resolver happened to pick first.
  var lanePrGitHubUrlString: String {
    (chatDisplayPrTag?.githubUrl ?? chatDisplayPr?.githubUrl ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private var headerMenuLaneColor: Color? {
    let laneId = headerMenuLaneId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !laneId.isEmpty,
          let lane = lanes.first(where: { $0.id == laneId })
    else { return nil }
    return LaneColorPalette.color(forHex: lane.color)
  }

  private var canCreatePullRequestForHeaderLane: Bool {
    guard showsHostLive else { return false }
    let laneId = headerMenuLaneId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !laneId.isEmpty else { return false }
    if let eligibility = prCreateCapabilities?.lanes.first(where: { $0.laneId == laneId }) {
      return eligibility.canCreate
    }
    if let capabilities = prCreateCapabilities {
      return capabilities.canCreateAny
    }
    return !lanes.isEmpty
  }

  private var createPullRequestBlockedReason: String? {
    let laneId = headerMenuLaneId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !laneId.isEmpty else { return nil }
    let reason = prCreateCapabilities?
      .lanes
      .first(where: { $0.laneId == laneId })?
      .blockedReason?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    guard let reason, !reason.isEmpty else { return nil }
    return reason
  }

  @ViewBuilder
  private var chatCreatePrWizardSheet: some View {
    chatCreatePrWizard(embedded: false)
    .presentationDetents([.large])
    .presentationDragIndicator(.visible)
    .presentationContentInteraction(.scrolls)
  }

  /// The create-PR form: a sheet on the phone, the pane on a wide display.
  private func chatCreatePrWizard(embedded: Bool) -> some View {
    let laneId = headerMenuLaneId.trimmingCharacters(in: .whitespacesAndNewlines)
    var wizard = CreatePrWizardView(
      lanes: lanes,
      createCapabilities: prCreateCapabilities,
      initialLaneId: laneId.isEmpty ? nil : laneId,
      externalErrorMessage: createPrErrorMessage,
      onCreateSingle: handleChatCreateSinglePr
    )
    wizard.embedded = embedded
    return wizard
      .environmentObject(syncService)
      .onAppear {
        createPrPresentationToken = UUID()
        createPrErrorMessage = nil
      }
      .onDisappear {
        createPrPresentationToken = UUID()
        createPrErrorMessage = nil
      }
      .task { await loadPrCreateCapabilitiesIfNeeded() }
  }

  /// The chrome this destination draws: the wide column's is the rail around the split.
  private var sessionChromeMode: WorkSessionNavigationChrome {
    duoUsesPane ? .embedded : navigationChrome
  }

  var isTerminalSession: Bool {
    guard let current = session ?? initialSession else { return false }
    return !isChatSession(current)
  }

  private var scheduledWorkCancelAction: (@MainActor (WorkScheduledWorkSnapshot) async -> Void)? {
    guard syncService.canInvokeChatRemoteAction("chat.cancelScheduledWork", sessionId: sessionId) else {
      return nil
    }
    return { item in
      do {
        let result = try await syncService.cancelScheduledWork(sessionId: sessionId, scheduleId: item.id)
        if (session ?? initialSession).map(terminalIsAgentCli) == true {
          // The provider can still be cancelling. Show its answer until the list catches up.
          if let index = scheduledWorkSnapshots.firstIndex(where: { $0.id == result.schedule.id }),
             let updated = mergeManagedWorkScheduledWorkSnapshots(local: [], managedWork: [result.schedule]).first {
            scheduledWorkSnapshots[index] = updated
          }
          await refreshCliScheduledWork()
          return
        }
        applyScheduledWorkCancellationResult(result)
        await refreshChatSummaryFromHost()
        refreshScheduledWorkSnapshots()
      } catch {
        errorMessage = error.localizedDescription
      }
    }
  }

  /// Nil while the chat's computer is away (a read would only fail, or wake
  /// it), and on a computer older than event waits.
  private var eventWaitSource: WorkEventWaitSource? {
    guard hostReachable, syncService.canInvokeChatRemoteAction("chat.listEventWaits", sessionId: sessionId) else {
      return nil
    }
    return WorkEventWaitSource(
      sessionId: sessionId,
      connection: chatConnectionToken,
      read: { try await syncService.listEventWaits(sessionId: sessionId) },
      cancel: eventWaitCancelAction
    )
  }

  private var eventWaitCancelAction: (@MainActor (AgentChatEventWait) async throws -> Void)? {
    guard !isReadOnlyQuickLook,
          syncService.canInvokeChatRemoteAction("chat.cancelEventWait", sessionId: sessionId) else {
      return nil
    }
    return { wait in
      try await syncService.cancelEventWait(sessionId: sessionId, id: wait.id)
    }
  }

  private var scheduledWorkPauseAction: (@MainActor (Bool) async -> Void)? {
    guard !isTerminalSession,
          syncService.canInvokeChatRemoteAction("chat.setScheduledWorkPaused", sessionId: sessionId) else {
      return nil
    }
    return { paused in
      await setScheduledWorkPausedOptimistically(paused)
    }
  }

  /// "Run in background" on a running Claude command row: only a Claude chat
  /// on a machine that takes `chat.backgroundCommand`.
  private var backgroundCommandAction: (@MainActor (String) async -> Void)? {
    guard subagentProvider == "claude",
          syncService.canInvokeChatRemoteAction("chat.backgroundCommand", sessionId: sessionId) else {
      return nil
    }
    return { itemId in
      await backgroundChatCommand(itemId: itemId)
    }
  }

  private var stopTaskAction: (@MainActor (String) async -> Void)? {
    guard syncService.canInvokeChatRemoteAction("chat.stopTask", sessionId: sessionId) else {
      return nil
    }
    return { taskId in
      await stopChatTask(taskId: taskId)
    }
  }

  @MainActor
  private func setScheduledWorkPausedOptimistically(_ paused: Bool) async {
    let previousSummary = composerChatSummary
    if var optimisticSummary = previousSummary {
      optimisticSummary.scheduledWorkPaused = paused
      chatSummary = optimisticSummary
      lastKnownChatSummary = optimisticSummary
    }

    do {
      let result = try await syncService.setScheduledWorkPaused(sessionId: sessionId, paused: paused)
      if var confirmedSummary = composerChatSummary {
        confirmedSummary.scheduledWorkPaused = result.paused
        confirmedSummary.nextWakeAt = result.nextWakeAt
        chatSummary = confirmedSummary
        lastKnownChatSummary = confirmedSummary
      }
      await refreshChatSummaryFromHost()
      refreshScheduledWorkSnapshots()
    } catch {
      if let previousSummary {
        chatSummary = previousSummary
        lastKnownChatSummary = previousSummary
      }
      errorMessage = error.localizedDescription
    }
  }

  /// The chat column is built in three separate view updates on purpose
  /// (`WorkChatColumnPresentationsPart`, `WorkChatColumnRootPart`). Written as
  /// one chain, it broke phones in two ways:
  /// - Its ~40 modifiers are a single nested generic type, and the Swift runtime
  ///   builds its metadata on the main thread the first time a chat opens:
  ///   seconds on a phone (Sentry ADE-IOS-R/S).
  /// - Every step holds copies of this view and of the chat view on the stack at
  ///   once. Together they passed the main thread's 1 MB, and the app crashed
  ///   when a chat opened (Sentry ADE-IOS-3W/3X). The simulator's main thread
  ///   has 8 MB, so this never shows there.
  /// Each part is a small non-generic view that SwiftUI builds after its parent
  /// has returned, so neither the types nor the stack frames add up.
  ///
  /// A part must not be the only reader of an observed value. When it runs alone
  /// it still gets this view as it was at the last `body`, so read the value in
  /// `body` too (here `threadFrameRevision` does that).
  var body: some View {
    Group {
      if let duoPane {
        // The wide Work detail column: ONE stack around the thread and the
        // tools pane, so its toolbar is the rail along the Duo's curved edge
        // and nothing inside it declares toolbar items of its own
        // (DuoWorkSplit.swift).
        NavigationStack {
          DuoWorkChatPaneSplit(
            isOpen: duoPaneOpen,
            origin: duoPane.origin,
            showsIdle: true,
            stagePane: duoPane,
            chat: { chatColumnBody },
            tools: { duoToolsPane },
            idle: { duoToolTiles }
          )
          // The fold between thread and pane is empty space; it shows the
          // page, not the stack's default white.
          .background(ADEColor.pageBackground.ignoresSafeArea())
          .onGeometryChange(for: CGFloat.self) { $0.size.width.rounded() } action: { width in
            if duoColumnWidth != width { duoColumnWidth = width }
          }
          .modifier(duoChatRail(duoPane))
        }
      } else {
        // Every pushed chat, the CTO composer and the hub quick look keep
        // today's hierarchy exactly.
        chatColumnBody
      }
    }
    .fills(dismiss)
    .task(id: duoPanePreviewKey) { openDuoPreviewTabIfNeeded() }
    // The shell folds its sidebar away while the tools column is up, and only
    // while this chat is the one on screen. The destination's own lifetime is
    // the right clock: leaving the chat or the tab clears it, and coming back
    // re-asserts it from the pane's state.
    .onAppear { syncDuoShellSidebar() }
    .onDisappear { DuoShellChrome.shared.setSidebarPreferredHidden(false) }
    .onChange(of: duoPaneOpen) { _, _ in syncDuoShellSidebar() }
    // When unfolding from the compact cover screen onto a wide display (or
    // when a stream opens while this wide chat is active), keep the LiveStage
    // session's docking callback fresh so Placement always offers Beside/Above.
    .onChange(of: duoPane != nil, initial: true) { _, hasPane in
      if hasPane {
        LiveStage.shared.updateSourceContext(
          forChatSessionId: sessionId,
          context: makeLiveStageSourceContext()
        )
      }
    }
    .onReceive(LiveStage.shared.$session) { active in
      guard duoPane != nil,
            let active,
            active.chatSessionId == sessionId,
            active.sourceContext?.onRequestDock == nil else { return }
      // `@Published` emits in `willSet`; defer one MainActor hop so
      // `LiveStage.shared.session` has committed `active` before updating it.
      Task { @MainActor in
        LiveStage.shared.updateSourceContext(
          forChatSessionId: sessionId,
          context: makeLiveStageSourceContext()
        )
      }
    }
    // A plain chat's ⋯ offers "Make this a scout", a Lead's "Save as Scout": made on the chat's own machine.
    .environment(\.workChatMakeScout, makeScoutAction)
    .modifier(leadPresentations)
    // Its ⋯ Pin is the account pin, and Scout-started chats show the parent
    // Scout's live avatar and name: read the scouts list once if nothing has yet.
    .task(id: personalChat || nonEmptyTrimmed((session ?? initialSession)?.parentBotId) != nil) {
      let needsBots = personalChat || nonEmptyTrimmed((session ?? initialSession)?.parentBotId) != nil
      guard needsBots, !BotsStore.shared.loaded, !BotsStore.shared.loading else { return }
      await BotsStore.shared.reload()
    }
    .sheet(isPresented: $makeScoutPresented) {
      MakeScoutFromChatSheet(
        store: BotsStore.shared,
        sessionId: sessionId,
        chatTitle: composerChatSummary?.title ?? session?.title,
        machineKey: personalChatMachineKey,
        machineName: syncService.chatMachineName(sessionId: sessionId) ?? "this computer",
        // The plain chat is gone: leave it (the Chats list opens the scout).
        onMade: { _ in dismiss() }
      )
    }
  }

  private func syncDuoShellSidebar() {
    DuoShellChrome.shared.setSidebarPreferredHidden(duoUsesPane && duoPaneOpen)
  }

  /// Header chrome, analytics screen marker, and Free Models sheet prompt.
  /// Split into concrete `*Part` wrapper views below so Swift does not decode
  /// a single 16-level `ModifiedContent<...>` generic type on chat entry (ADE-IOS-3J).
  fileprivate func chatColumnChrome(box: WorkHeapBoxed<WorkSessionDestinationContent>) -> some View {
    WorkChatColumnRootPart(column: { box.wrappedValue })
      .modifier(chatColumnCloudAndStateModifier)
      .workSessionNavigationChrome(
        // The wide column's chrome is the rail around the split (`body`).
        mode: sessionChromeMode,
        title: sessionDestinationNavigationTitle,
        subtitle: isTerminalSession ? duoChatSubtitle : sessionDestinationNavigationSubtitle,
        terminalHeader: isTerminalSession ? terminalHeader : nil,
        // A still face: the footer above the composer shows the work.
        leadAvatar: chatLead.map { LeadAvatarView(lead: $0, seed: sessionId, size: 32, animated: false) },
        onTapLeadAvatar: customizeLeadAction,
        connectionState: sessionHeaderConnectionState,
        leadingSymbol: "sidebar.left",
        leadingLabel: duoShowsSidebar ? "Hide chats" : "Show chats",
        leadingIdentifier: "Duo.Work.SidebarToggle",
        // A split column has no stack to pop: the leading control is the
        // sidebar toggle, and only the delete path uses `onDuoBack`.
        onBack: duoUsesPane ? onDuoToggleSidebar : onDuoBack,
        railControls: { AnyView(sessionRailControls) },
        trailingControls: { sessionHeaderTrailingControls }
      )
      // No zoom navigation transition here: a zoom-pushed screen closes on a
      // downward swipe, so pulling down at the top of the thread (to load
      // older messages) closed the chat. Back is the button or the edge swipe.
      .adeAnalyticsScreen(.workSession)
      .workCloudFreeModelsAsk($freeModelsAsk)
  }

  fileprivate func chatColumnPrimarySheets(box: WorkHeapBoxed<WorkSessionDestinationContent>) -> some View {
    WorkChatColumnChromePart(column: box)
      .sheet(item: $fullscreenImage) { image in
        WorkFullscreenImageView(image: image)
      }
      .sheet(isPresented: $sideChatPanelPresented) {
        sideChatPanel
      }
      .sheet(isPresented: $chatInfoPresented) {
        chatInfoDetailsContent
          .presentationDetents([.medium, .large])
          .presentationDragIndicator(.visible)
          .task {
            await refreshRemoteSubagentSnapshots()
          }
      }
      .sheet(isPresented: $cloudKeySettingsOpen, onDismiss: { Task { await recheckCloudKey() } }) {
        NavigationStack { SettingsProvidersPage(syncService: syncService) }
      }
      .sheet(item: $cloudPlanConnectTarget) { plan in
        CloudPlanSheet(plan: plan)
      }
      .sheet(isPresented: $githubIssueAttachPresented) {
        WorkGitHubIssuePickerSheet(syncService: syncService) { issue, repo in
          githubIssueAttachPresented = false
          Task { await attachGitHubIssueToChat(issue, repo: repo) }
        }
      }
  }

  fileprivate func chatColumnToolsAndPrSheets(box: WorkHeapBoxed<WorkSessionDestinationContent>) -> some View {
    WorkChatColumnPrimarySheetsPart(column: box)
      .sheet(item: $laneMoveSheetSource) { source in
        LaneMoveSheet(source: source)
      }
      .sheet(item: $unifiedToolsDrawerRequest, onDismiss: {
        guard let next = pendingToolsDrawerDestination else { return }
        pendingToolsDrawerDestination = nil
        switch next {
        case .pr: showPrDetails()
        case .chatInfo: showChatInfo()
        default: break
        }
      }) { request in
        WorkUnifiedToolsDrawer(
          laneId: duoToolLaneId,
          sessionId: sessionId,
          lanes: lanes,
          artifacts: artifacts,
          transcript: transcript,
          artifactContent: $artifactContent,
          artifactRefreshInFlight: artifactRefreshInFlight,
          artifactRefreshError: artifactRefreshError,
          onRefreshArtifacts: { await refreshArtifacts(force: true, userInitiated: true) },
          onLoadArtifact: { artifact, intent in
            await loadThisChatArtifact(artifact, intent)
          },
          remoteDevices: workRemoteWorkDevices(composerChatSummary?.remoteWork),
          livePillStore: livePillStore,
          gridContext: workToolsGridContext,
          isChatTurnRunning: chatTurnRuns,
          initialTab: request.initialTab,
          onOpenLiveStage: { seed, targetLane in
            LiveStage.shared.open(
              seed,
              laneId: targetLane,
              chatSessionId: sessionId,
              fromPane: false,
              onClose: nil,
              preview: Self.fixtureStagePreview(seed.kind),
              sourceContext: makeLiveStageSourceContext()
            )
          },
          onAskAgent: { message in
            Task { _ = await sendMessage(message) }
          },
          onOpenPr: { pendingToolsDrawerDestination = .pr },
          onOpenChatInfo: { pendingToolsDrawerDestination = .chatInfo }
        )
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
      }
      .onAppear {
        toolsRelay.makeSourceContext = { makeLiveStageSourceContext() }
      }
      .sheet(isPresented: $createPrPresented) {
        chatCreatePrWizardSheet
      }
      .sheet(isPresented: $prDetailsPresented, onDismiss: {
        if createPrAfterDetailsDismiss {
          createPrAfterDetailsDismiss = false
          createPrPresented = true
        }
      }) {
        chatPullRequestSheet
      }
      .task(id: prChatWatchTaskKey) {
        await refreshPrChatWatch()
      }
  }

  fileprivate func chatColumnAlerts(box: WorkHeapBoxed<WorkSessionDestinationContent>) -> some View {
    WorkChatColumnToolsAndPrSheetsPart(column: box)
      .alert("Stop the turn and restart?", isPresented: $restartStopTurnConfirmPresented) {
        Button("Cancel", role: .cancel) {}
        Button("Stop and restart", role: .destructive) {
          Task { await restartAgentSession(stopFirst: true) }
        }
      } message: {
        Text("The agent is mid-turn. Restarting stops this turn and any background jobs it started. The conversation is kept.")
      }
      .alert(
        session.map { isChatSession($0) ? "Delete this chat?" : "Delete this session?" } ?? "Delete this chat?",
        isPresented: $savedCopyDeleteConfirmPresented
      ) {
        Button("Cancel", role: .cancel) {}
        Button("Delete", role: .destructive) {
          guard let place = savedCopyDeletePlace else { return }
          Task { await deleteCurrentChatSession(at: place, confirmed: true) }
        }
      } message: {
        let borrowed = syncService.cloudBorrowedInstances(deletingChats: [sessionId])
        let base = syncService.cloudSessionRest(sessionId) == .deleted
          ? "Its computer was deleted, so this can't be undone."
          : ""
        Text(cloudPrependingBorrowedDelete(borrowed, subject: session.map(isChatSession) == false ? .session : .chat, to: base))
      }
      .alert("Rename session", isPresented: $sessionActionRenamePresented) {
        TextField("Title", text: $sessionActionRenameText)
        Button("Cancel", role: .cancel) {
          sessionActionRenameText = ""
        }
        Button("Save") {
          let title = sessionActionRenameText
          Task { await submitCurrentSessionRename(title) }
        }
      }
  }

  private var chatColumnCloudAndStateModifier: WorkSessionDestinationCloudAndStateModifier {
    WorkSessionDestinationCloudAndStateModifier(
      fleetKey: sessionCloudMachineKey,
      sessionId: sessionId,
      restingStateInHeader: sessionChromeMode != .embedded || syncService.botChatId(for: sessionId) != nil,
      cloudMovedMachineKey: syncService.cloudMovedChatContext(sessionId: sessionId, from: chatContext)?.machineKey,
      cloudDeletedMachineKey: syncService.cloudDeletedChatContext(
        sessionId: sessionId,
        fleetKey: sessionCloudMachineKey,
        from: chatContext
      )?.machineKey,
      chatDestinationVisible: chatDestinationVisible,
      sending: sending,
      savedCloudCopyAccountKey: savedCloudCopyAccountKey,
      isLiveAndReachable: isLiveAndReachable,
      hostIsConnecting: syncInputs.hostIsConnecting,
      onLinkAttemptEnded: { refreshTimestamps.linkAttemptEnded = true },
      onAwake: { await loadMissingSessionWhenLive() },
      onFollowMovedCloudChat: { Task { await followMovedCloudChat() } },
      onSavedCloudCopyReachable: { accountKey in
        guard accountKey != nil, threadModel?.frame?.transcript.isEmpty ?? true,
              let key = syncService.chatThreadKey(for: sessionId) else { return }
        syncService.chatThreadRequestSnapshot(key, reason: "saved copy reachable")
      },
      onLiveAndReachable: { live in
        guard live, initialLoadCompleted else { return }
        if session == nil {
          Task { await loadMissingSessionWhenLive() }
        } else {
          Task { await loadDetailsMissedOffline() }
        }
      }
    )
  }

  /// Boxed once, so the lifecycle closures share one heap copy of this view
  /// instead of each copying it onto the stack (see `body`).
  private var chatColumnBody: some View {
    let column = WorkHeapBoxed(wrappedValue: self)
    return WorkChatColumnPresentationsPart(column: column)
      .modifier(Self.makeLifecycleModifier(column: column))
  }

  private static func makeLifecycleModifier(
    column: WorkHeapBoxed<WorkSessionDestinationContent>
  ) -> WorkSessionDestinationLifecycleModifier {
    WorkSessionDestinationLifecycleModifier(
      syncService: column.wrappedValue.syncService,
      sessionId: column.wrappedValue.sessionId,
      isCrossProject: column.wrappedValue.isCrossProject,
      threadFrameRevision: column.wrappedValue.threadModel?.frame?.revision,
      threadOverlayInputs: column.wrappedValue.threadOverlayInputs,
      effectiveTranscriptStatus: workChatTranscriptPreferenceStatus(
        sessionStatus: normalizedWorkChatSessionStatus(
          session: column.wrappedValue.session,
          summary: column.wrappedValue.chatSummary
        ),
        liveTurnActiveHint: column.wrappedValue.liveTurnActiveHint
      ),
      activeLaneId: (column.wrappedValue.session ?? column.wrappedValue.initialSession)?.laneId ?? "",
      chatLaneShareLaneId: column.wrappedValue.chatLaneShareLaneId,
      sponsoredHeldPhoneTaskKey: column.wrappedValue.sponsoredHeldPhoneTaskKey,
      headerMenuPrLookupKey: column.wrappedValue.headerMenuPrLookupKey,
      pollingKey: column.wrappedValue.pollingKey,
      proofRefreshKey: column.wrappedValue.proofRefreshKey,
      proofPeerLinks: column.wrappedValue.syncInputs.proofPeerLinks,
      proofOwnerKey: column.wrappedValue.syncInputs.proofOwnerKey,
      artifactDrawerPresented: column.wrappedValue.artifactDrawerPresented,
      threadCommentsRefreshKey: column.wrappedValue.threadCommentsRefreshKey,
      chatSummary: column.wrappedValue.chatSummary,
      hostPendingInputItemId: column.wrappedValue.hostPendingInputItemId,
      chatInfoPresented: column.wrappedValue.chatInfoPresented,
      chatChildRoster: column.wrappedValue.chatChildRoster,
      hydratedLaneSubagentSessions: column.wrappedValue.hydratedLaneSubagentSessions,
      settledHydrationKey: column.wrappedValue.settledHydrationKey,
      remoteRosterTitlePublisher: column.wrappedValue.remoteRosterTitlePublisher,
      remoteRosterLeadWatchKey: column.wrappedValue.remoteRosterLeadWatchKey,
      remoteRosterRowWait: RemoteRosterRowWait(
        sessionId: column.wrappedValue.sessionId,
        machineKey: column.wrappedValue.remoteRosterRoute?.machineKey,
        waiting: column.wrappedValue.session == nil
      ),
      onAppear: { column.wrappedValue.enterChatDestination() },
      onCrossProjectChange: { wasForeign, isForeign in
        switch hubChatActivationScopeTransition(wasForeign: wasForeign, isForeign: isForeign) {
        case .rebindToActive:
          column.wrappedValue.hubActivationRebindTask?.cancel()
          column.wrappedValue.syncService.clearCrossProjectChatScope(sessionId: column.wrappedValue.sessionId)
          column.wrappedValue.hubActivationRebindTask = Task { await column.wrappedValue.rebindChatAfterHubActivation() }
        case .restoreForeign:
          column.wrappedValue.hubActivationRebindTask?.cancel()
          if let announcedLaneId = column.wrappedValue.announcedLaneId {
            column.wrappedValue.syncService.releaseLaneOpen(laneId: announcedLaneId)
            column.wrappedValue.announcedLaneId = nil
          }
          column.wrappedValue.registerChatCommandScope()
          column.wrappedValue.hubActivationRebindTask = Task { await column.wrappedValue.restoreForeignChatScopeAfterActivationRollback() }
        case .none:
          break
        }
      },
      onInitialTask: { await column.wrappedValue.runInitialTask() },
      onThreadFrameApplied: { column.wrappedValue.handleThreadFrameApplied() },
      onSyncThreadOverlays: { column.wrappedValue.syncThreadOverlays() },
      onTurnStatusChanged: { previous, current in
        guard previous == "active", current != "active" else { return }
        column.wrappedValue.sponsoredTurnsEnded += 1
        Task { await column.wrappedValue.reconcileOptimisticSteersAfterTurnEnd() }
        if !column.wrappedValue.personalChat && column.wrappedValue.isLiveAndReachable {
          Task { await column.wrappedValue.refreshArtifacts(force: true) }
        }
      },
      onWorkProjectionTick: {
        guard !column.wrappedValue.isRemoteOnlyChat else { return }
        column.wrappedValue.refreshLiveLeadChildren()
        if column.wrappedValue.chatInfoPresented || column.wrappedValue.duoPaneOpen {
          Task { await column.wrappedValue.hydrateSettledSubagents() }
        }
        guard column.wrappedValue.shouldRefreshSessionRowFromLocalStore() else {
          column.wrappedValue.refreshLeadFieldsFromLocalStore()
          return
        }
        Task { await column.wrappedValue.refreshSessionRowFromLocalStore() }
      },
      onProofRefresh: { await column.wrappedValue.handleProofRefreshTrigger() },
      onProofPeerConnected: { column.wrappedValue.handleProofPeerConnected() },
      onProofInvalidation: { owner in
        let chat = column.wrappedValue
        guard chat.currentProofOwnerKey == owner, chat.isLiveAndReachable, chat.syncInputs.supportsProofList else { return }
        await chat.refreshArtifacts(force: true)
      },
      onProofOwnerChanged: { oldOwner, newOwner in
        column.wrappedValue.handleProofOwnerChange(from: oldOwner, to: newOwner)
      },
      onProofDrawerPresented: { presented in
        column.wrappedValue.handleProofDrawerPresented(presented)
      },
      onLaneIdChanged: { newLaneId in
        if column.wrappedValue.observedLaneId != newLaneId {
          column.wrappedValue.observedLaneId = newLaneId
        }
      },
      onSyncLanePresence: { await column.wrappedValue.syncLanePresence() },
      onSyncSponsoredHeldPhone: { await column.wrappedValue.syncSponsoredHeldPhone() },
      onHeaderMenuPrLookup: { await column.wrappedValue.lookUpHeaderMenuPr() },
      onLaneGithubPrItemsChanged: { newItems in column.wrappedValue.applyLaneGithubPrItems(newItems) },
      onPollIfNeeded: { await column.wrappedValue.pollIfNeeded() },
      onRunEmptyThreadProbe: { await column.wrappedValue.runEmptyThreadProbe() },
      onRefreshThreadComments: {
        guard column.wrappedValue.isLiveAndReachable,
              column.wrappedValue.syncService.supportsThreadComments(sessionId: column.wrappedValue.sessionId)
        else { return }
        column.wrappedValue.syncService.flushPendingThreadCommentSync(sessionId: column.wrappedValue.sessionId)
        try? await column.wrappedValue.syncService.refreshThreadComments(sessionId: column.wrappedValue.sessionId)
      },
      onChatSummaryChanged: { newValue in
        if let newValue {
          column.wrappedValue.lastKnownChatSummary = newValue
        }
        column.wrappedValue.refreshScheduledWorkSnapshots()
      },
      onPendingInputChanged: { column.wrappedValue.refreshSubagentSnapshots() },
      onChatInfoPresentationChanged: { presented in column.wrappedValue.handleChatInfoPresentationChange(presented) },
      onChildRosterChanged: {
        column.wrappedValue.rebuildMergedChatChildRoster()
        column.wrappedValue.refreshSubagentSnapshots()
      },
      onSettledSubagentsTask: { await column.wrappedValue.hydrateSettledSubagents() },
      onRemoteRosterTitle: { title in column.wrappedValue.followRemoteRosterTitle(title) },
      onWatchRemoteRosterLead: { await column.wrappedValue.watchRemoteRosterLead() },
      onLiveModelChangeHeard: {
        column.wrappedValue.reconcileChatSummaryModeFromCacheIfNeeded()
        Task { await column.wrappedValue.refreshChatSummaryFromHost() }
      },
      onAdoptRemoteRosterRow: { await column.wrappedValue.adoptRemoteRosterRowWhenListed() },
      onDisappear: { column.wrappedValue.leaveChatDestination() }
    )
  }

  private var settledHydrationKey: String {
    let row = session ?? initialSession
    return "\(sessionId)|\(row?.laneId ?? "")|\(row?.settledSubagentCount ?? 0)|\(chatInfoPresented || duoPaneOpen)"
  }

  private func enterChatDestination() {
    ChatOpenCloseTiming.destinationAppeared(sessionId: sessionId)
    // A swipe back that is let go brings the page back without it having left.
    if !chatDestinationVisible {
      chatDestinationVisible = true
      syncService.noteChatDestinationAppeared(sessionId: sessionId)
    }
    registerChatCommandScope()
    attachThreadModel()
    syncThreadOverlays()
    openThreadSubscriptionIfNeeded()
    let openedSessionId = sessionId
    Task { await PushNotificationService.shared.removeDeliveredNotifications(sessionId: openedSessionId) }
  }

  private func runInitialTask() async {
    registerChatCommandScope()
    if session == nil {
      session = initialSession
    }
    if chatSummary == nil {
      chatSummary = initialChatSummary
      appliedLiveModelChangeStamp = syncService.chatLiveModelChanges[sessionId]?.stamp ?? 0
    }
    if lastKnownChatSummary == nil {
      lastKnownChatSummary = initialChatSummary
    }
    if initialOpeningPromptNeedsManualRetry, let initialOpeningPrompt {
      composerDraftRestore = WorkChatComposerDraftRestore(text: initialOpeningPrompt)
      openingDeliveryWarning = SyncRequestTimeout.chatSendMessage
    }
    stageInitialOpeningPromptEchoIfNeeded()
    let wasLiveBeforeLoad = isLiveAndReachable
    await load()
    initialLoadCompleted = true
    if !wasLiveBeforeLoad, session == nil {
      await loadMissingSessionWhenLive()
    }
    await sendInitialOpeningPromptIfNeeded()
    refreshChatInfoSnapshots()
    if !isRemoteOnlyChat {
      await refreshRemoteSubagentSnapshots()
    }
  }

  private func lookUpHeaderMenuPr() async {
    guard !personalChat,
          !isRemoteOnlyChat || isRemoteMachineChat || isOtherCheckoutChatOfOpenProject
    else { return }
    guard resolvesLanePr else { return }
    await resolveLaneOpenPr(for: headerMenuLaneId)
    if sharesActiveProjectRepo {
      await loadPrCreateCapabilitiesIfNeeded()
    }
  }

  private func applyLaneGithubPrItems(_ newItems: [GitHubPrListItem]) {
    guard sharesActiveProjectRepo, resolvesLanePr else { return }
    let trimmed = headerMenuLaneId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, let lane = lanes.first(where: { $0.id == trimmed }) else { return }
    let saved = restingLanePrs
    let listedTag = workChatResolveLanePr(
      lane: lane,
      pullRequests: laneOpenPr.map { [$0] } ?? [],
      remoteSummary: nil,
      githubPrs: newItems,
      saved: saved
    ).tag
    if let resolvedTag = saved == nil ? listedTag : workChatRestingPrTag(shown: lanePrTag, next: listedTag) {
      if lanePrTag != resolvedTag {
        lanePrTag = resolvedTag
      }
      if let existingSummary = lanePrSummary,
         existingSummary.githubPrNumber != resolvedTag.githubPrNumber || existingSummary.state != resolvedTag.state {
        lanePrSummary = nil
      }
    } else if lanePrSummary == nil && laneOpenPr == nil {
      if lanePrTag != nil { lanePrTag = nil }
    } else if let existingSummary = lanePrSummary {
      let summaryTag = workChatLanePrTag(from: existingSummary)
      if lanePrTag != summaryTag { lanePrTag = summaryTag }
    }
    rememberLanePr()
  }


  private func hydrateSettledSubagents() async {
    let activeRow = session ?? initialSession
    guard !isRemoteOnlyChat,
          chatInfoPresented || duoPaneOpen,
          let laneId = activeRow?.laneId,
          !laneId.isEmpty,
          !isWorkRemoteLaneId(laneId)
    else {
      if !hydratedLaneSubagentSessions.isEmpty {
        hydratedLaneSubagentSessions = []
      }
      return
    }
    let fetched = await syncService.fetchLaneSessionsForSubagents(laneId: laneId)
    guard !Task.isCancelled else { return }
    hydratedLaneSubagentSessions = fetched
  }

  private func leaveChatDestination() {
    // The unsubscribe task below outlives this view: it holds these, not the view.
    let syncService = self.syncService
    let sessionId = self.sessionId
    cancelFreeModelsAsk()
    if chatDestinationVisible {
      chatDestinationVisible = false
      syncService.noteChatDestinationDisappeared(sessionId: sessionId)
    }
    detachThreadModel()
    threadSubscriptionOpened = false
    ChatThreadSignposts.cancelOpen(sessionId: sessionId)
    hubActivationRebindTask?.cancel()
    hubActivationRebindTask = nil
    if let announcedLaneId {
      syncService.releaseLaneOpen(laneId: announcedLaneId)
      self.announcedLaneId = nil
    }
    cleanupLoadedArtifactContent()
    postSendRefreshTask?.cancel()
    postSendRefreshTask = nil
    let wasCrossProject = isCrossProject
    let wasPersonalChat = personalChat
    if wasCrossProject || wasPersonalChat {
      Task { @MainActor in
        guard !syncService.chatDestinationIsVisible(sessionId: sessionId) else { return }
        try? await syncService.unsubscribeFromChatEvents(sessionId: sessionId)
        if wasCrossProject {
          syncService.clearCrossProjectChatScope(sessionId: sessionId)
        } else {
          syncService.clearPersonalChatScope(sessionId: sessionId)
        }
      }
    } else if let currentSession = session ?? initialSession,
              isChatSession(currentSession),
              !syncService.chatDestinationIsVisible(sessionId: sessionId) {
      syncService.scheduleChatEventUnsubscribe(sessionId: sessionId)
    }
  }

  /// Foreign Hub open → owning project committed. The switch tears the socket
  /// and clears chat subscriptions; clearing the scope map alone would leave
  /// this session unsubscribed. Rebind onto the active-project stream.
  @MainActor
  func rebindChatAfterHubActivation() async {
    guard hubChatShouldContinueActivationRebind(
      destinationVisible: chatDestinationVisible,
      taskCancelled: Task.isCancelled
    ) else { return }
    syncService.clearCrossProjectChatScope(sessionId: sessionId)
    guard hubChatShouldContinueActivationRebind(
      destinationVisible: chatDestinationVisible,
      taskCancelled: Task.isCancelled
    ) else { return }
    guard let currentSession = session ?? initialSession, isChatSession(currentSession) else {
      return
    }
    syncService.retainChatEventSubscription(sessionId: sessionId)
    guard hubChatShouldContinueActivationRebind(
      destinationVisible: chatDestinationVisible,
      taskCancelled: Task.isCancelled
    ) else {
      syncService.scheduleChatEventUnsubscribe(sessionId: sessionId)
      return
    }
    // The scope changed, so the engine key did too: attach the active-project
    // engine before its snapshot arrives.
    rebindThreadModelIfNeeded()
    _ = try? await syncService.subscribeToChatEvents(sessionId: sessionId, requestSnapshot: true)
    guard hubChatShouldContinueActivationRebind(
      destinationVisible: chatDestinationVisible,
      taskCancelled: Task.isCancelled
    ) else {
      syncService.scheduleChatEventUnsubscribe(sessionId: sessionId)
      return
    }
    await syncLanePresence()
  }

  /// Activation committed, then `switchToDesktopProject` restored the previous
  /// project. Foreign scope was cleared on the way in; put it back so send and
  /// transcript stay on the chat's owner.
  @MainActor
  func restoreForeignChatScopeAfterActivationRollback() async {
    guard hubChatShouldContinueActivationRebind(
      destinationVisible: chatDestinationVisible,
      taskCancelled: Task.isCancelled
    ) else { return }
    if let announcedLaneId {
      syncService.releaseLaneOpen(laneId: announcedLaneId)
      self.announcedLaneId = nil
    }
    registerChatCommandScope()
    guard hubChatShouldContinueActivationRebind(
      destinationVisible: chatDestinationVisible,
      taskCancelled: Task.isCancelled
    ) else { return }
    guard let currentSession = session ?? initialSession, isChatSession(currentSession) else {
      return
    }
    syncService.retainChatEventSubscription(sessionId: sessionId)
    guard hubChatShouldContinueActivationRebind(
      destinationVisible: chatDestinationVisible,
      taskCancelled: Task.isCancelled
    ) else {
      syncService.scheduleChatEventUnsubscribe(sessionId: sessionId)
      return
    }
    rebindThreadModelIfNeeded()
    _ = try? await syncService.subscribeToChatEvents(sessionId: sessionId, requestSnapshot: true)
    guard hubChatShouldContinueActivationRebind(
      destinationVisible: chatDestinationVisible,
      taskCancelled: Task.isCancelled
    ) else {
      syncService.scheduleChatEventUnsubscribe(sessionId: sessionId)
      return
    }
  }

  func registerChatCommandScope() {
    workRegisterChatCommandScope(
      syncService,
      sessionId: sessionId,
      personalChat: personalChat,
      personalChatMachineKey: personalChatMachineKey,
      crossProjectContext: chatContext
    )
  }

  var sessionDestinationRoot: some View {
    let bodyStart = CACurrentMediaTime()
    defer { ScrollDiagnostics.shared.record(.destinationBody, since: bodyStart) }
    return sessionDestinationRootContent
  }

  // Use the same fixed machine and project for the PTY and header actions.
  private func remoteTerminalContext(_ row: TerminalSessionSummary) -> WorkRemoteTerminalContext? {
    guard let context = crossProjectContext, let key = context.machineKey else { return nil }
    return WorkRemoteTerminalContext(
      machineKey: key, projectId: context.projectId, rootPath: context.projectRootPath ?? "", session: row
    )
  }

  private var sessionDestinationRootContent: some View {
    sessionDestinationScreen
      .safeAreaInset(edge: .top, spacing: 0) {
        WorkUnconfirmedSendsNotice(
          sessionId: sessionId,
          personalChat: personalChat,
          openedMachineKey: personalChat ? personalChatMachineKey : chatContext?.machineKey,
          openedProjectId: personalChat ? nil : chatContext?.projectId
        ) { send in
          // The bubble that still says queued goes with it. The draft stays.
          guard let echoId = send.clientSendId else { return }
          localEchoMessages.removeAll { $0.id == echoId }
          syncThreadOverlays()
        }
      }
      .task(id: waitsForChat ? sessionId : nil) {
        guard waitsForChat else { return }
        await watchChatConnecting()
      }
  }

  @ViewBuilder
  private var sessionDestinationScreen: some View {
    if let session = shownSession {
      if isChatSession(session) {
        chatSessionDestinationRoot(for: session)
      } else {
        TerminalSessionScreen(
          session: session,
          header: terminalHeader,
          remoteTerminal: remoteTerminalContext(session),
          refreshScheduledWork: { await refreshCliScheduledWork() },
          openChildSession: openWaitingSession,
          actionError: $errorMessage
        )
          .environmentObject(syncService)
      }
    } else if let cloudState = sessionCloudLaneState {
      cloudUnavailableSessionView(state: cloudState)
        .adeScreenBackground()
    } else {
      ADEEmptyStateView(
        symbol: "bubble.left.and.bubble.right",
        title: "Session unavailable",
        message: "This session is no longer cached on the phone. Reconnect and refresh Work to restore it."
      )
      .adeScreenBackground()
    }
  }

  /// The chat's row. While it is being read, and for a cloud chat with
  /// messages held but no row on this phone, a stand-in: the chat then opens in
  /// its own screen, with its real prompt box, instead of a frame that is
  /// swapped for it. Nil once the read ended and found no chat.
  private var shownSession: TerminalSessionSummary? {
    if let session { return session }
    guard !initialLoadCompleted || cloudHeldThread(frame: nil) != nil else { return nil }
    if let listed = syncService.remoteMachineRosterChat(sessionId: sessionId) {
      return listed.asTerminalSessionSummary(laneName: "")
    }
    let summary = composerChatSummary
    return TerminalSessionSummary(
      id: sessionId,
      laneId: observedLaneId ?? "",
      laneName: "",
      ptyId: nil,
      tracked: false,
      pinned: false,
      manuallyNamed: nil,
      goal: nil,
      toolType: "\(summary?.provider ?? "")-chat",
      title: summary?.title ?? "",
      status: summary?.status ?? "idle",
      startedAt: "",
      endedAt: nil,
      exitCode: nil,
      transcriptPath: "",
      headShaStart: nil,
      headShaEnd: nil,
      lastOutputPreview: nil,
      summary: nil,
      runtimeState: "",
      resumeCommand: nil,
      resumeMetadata: nil,
      chatIdleSinceAt: nil
    )
  }

  /// The chat's row, or the thread it is drawn from, is not here yet.
  private var waitsForChat: Bool {
    guard let session else { return !initialLoadCompleted }
    return threadModel == nil && isChatSession(session)
  }

  /// Why the prompt box takes nothing: a cloud chat this phone has never read.
  private var unreadCloudChatNotice: String? {
    guard session == nil, initialLoadCompleted else { return nil }
    return "This chat loads when its \(Brand.cloudName) computer is up."
  }

  @ViewBuilder
  private func cloudUnavailableSessionView(state: CloudLaneState) -> some View {
    let words = sessionCloudComputerWords
    let isMac = words.macPhase != nil
    if syncService.cloudServerLastReadFailed {
      ADEEmptyStateView(
        symbol: "wifi.slash",
        title: "Can't reach \(Brand.cloudName)",
        message: "Check your connection and try again to load this chat."
      ) {
        Button("Try again") {
          Task {
            await syncService.refreshCloudServerInstances()
            await load()
          }
        }
        .buttonStyle(ADEKitButtonStyle())
      }
    } else {
      switch state {
      case .waking:
        ADEEmptyStateView(
          symbol: isMac ? "desktopcomputer" : "cloud",
          title: isMac ? words.wakingTitle(isStartingReplacement: false) : "Waking computer…",
          message: isMac
            ? words.wakingDetail
            : "This lane's \(Brand.cloudName) computer is starting. The chat will load automatically."
        ) {
          ProgressView().controlSize(.regular).padding(.top, 4)
        }
      case .asleep:
        if let unavailable = words.unavailable {
          ADEEmptyStateView(
            symbol: "exclamationmark.icloud",
            title: CloudMacWords.unavailableLabel,
            message: unavailable
          )
        } else if words.macPhase == .driveLost {
          ADEEmptyStateView(
            symbol: "exclamationmark.triangle",
            title: CloudMacPhase.driveLost.label,
            message: words.macSentence ?? CloudMacWords.stateSentence("drive_lost") ?? "This Mac's drive was lost."
          )
        } else {
          ADEEmptyStateView(
            symbol: isMac ? "desktopcomputer" : "icloud",
            title: isMac ? "Mac is stopped" : "Computer is asleep",
            message: isMac
              ? "This chat isn't cached on your phone yet. Start the Mac \(CloudMacWords.startWords) to load it."
              : "This chat isn't cached on your phone yet. Wake this lane's \(Brand.cloudName) computer to load it."
          ) {
            if !words.stopping, words.macPhase != .stopping, let wake = sessionCloudWakeAction {
              Button(isMac ? "Start Mac" : "Wake computer", action: wake)
                .buttonStyle(ADEKitButtonStyle())
            }
          }
        }
      case .wakeFailed(let message):
        ADEEmptyStateView(
          symbol: "exclamationmark.icloud",
          title: "Couldn't wake computer",
          message: message
        ) {
          if let wake = sessionCloudWakeAction {
            Button("Try again", action: wake)
              .buttonStyle(ADEKitButtonStyle())
          }
        }
      case .refused(let message):
        ADEEmptyStateView(
          symbol: "exclamationmark.icloud",
          title: "Can't start computer",
          message: message
        )
      case .signedOut(let signingIn):
        CloudComputerSignedOutEmptyState(signingIn: signingIn, signIn: sessionCloudWakeAction)
      case .deleted:
        ADEEmptyStateView(
          symbol: "icloud.slash",
          title: "Computer was deleted",
          message: "This chat wasn't saved to your phone before its \(Brand.cloudName) computer was deleted."
        )
      case .awake:
        if liveSessionLookupFoundNothing, !openingLoadInFlight {
          // The live computer's bounded lookup ended with no such chat (a stale link).
          ADEEmptyStateView(
            symbol: "bubble.left.and.bubble.right",
            title: "Session unavailable",
            message: "This session is no longer cached on the phone. Reconnect and refresh Work to restore it."
          ) {
            Button("Try again") { Task { await load() } }
              .buttonStyle(ADEKitButtonStyle())
          }
        } else {
          ADEEmptyStateView(
            symbol: "icloud",
            title: "Connecting to computer…",
            message: "This lane's \(Brand.cloudName) computer is awake. Loading this chat."
          ) {
            ProgressView().controlSize(.regular).padding(.top, 4)
          }
        }
      }
    }
  }

  @ViewBuilder
  private func chatSessionDestinationRoot(for session: TerminalSessionSummary) -> some View {
    if let threadModel {
      // Keyed on the engine too: a Hub activation moves the chat to another
      // scope's engine, and the transcript view's scroll state belongs to one.
      duoFixtureChatView(makeWorkChatSessionView(for: session, thread: threadModel))
        .equatable()
        // The prompt box names the computer the chat runs on.
        .environment(\.workChatComposerMachineName, syncService.chatMachineName(sessionId: sessionId))
        // The label opens "Move this lane to" when the chat's lane can move.
        .environment(\.workChatComposerLaneMove, composerLaneMoveAction(for: session))
        // A "Watch on this iPhone" card opens its lane's live simulator.
        .environment(\.workWatchSimulator, canUseWorkTools ? { openWatchedSimulator(laneId: $0) } : nil)
        // A hand-off card opens the tool it is about.
        .environment(\.workHeldTools, pageHeldTools ?? (canUseWorkTools ? setHeldTools() : nil))
        .onAppear { _ = setHeldTools() }
        .onDisappear { heldTools.clear() }
        .id("main-\(session.id)-\(threadModel.key.description)")
    } else {
      connectingFrame
    }
  }

  /// The machine label's move: the chat's lane, from wherever it is. A side
  /// chat follows its main chat and moves with it, so its label stays a label.
  private func composerLaneMoveAction(for session: TerminalSessionSummary) -> WorkComposerLaneMoveAction? {
    guard !isSideChatSurface, !personalChat,
          nonEmptyTrimmed(chatSummary?.sideChatParentSessionId) == nil,
          let source = laneMoveSourceForChat(
            sessionId: session.id,
            laneId: session.laneId,
            laneName: session.laneName,
            surface: chatSummary?.surface,
            fleetKey: sessionCloudMachineKey,
            sync: syncService
          )
    else { return nil }
    let sync = syncService
    let summary = chatSummary
    // The chat's own machine, not the workspace owner: a bare lane id would
    // name the workspace owner.
    let fleetKey = sessionCloudMachineKey
    return WorkComposerLaneMoveAction(key: "\(session.id)|\(session.laneId)|\(source.kind.rawValue)") {
      // Read again on the tap: the lane's computer may have woken or gone since.
      laneMoveSheetSource = laneMoveSourceForChat(
        sessionId: session.id,
        laneId: session.laneId,
        laneName: session.laneName,
        surface: summary?.surface,
        fleetKey: fleetKey,
        sync: sync
      )
    }
  }

  /// The CTO and personal chats keep a reading width; a Work chat fills the
  /// column (see `WorkChatSessionView.chatColumnMaxWidth`).
  private var usesReadableChatWidth: Bool { ctoLiveModel != nil || personalChat }

  private var connectingFrame: some View {
    // Only while no machine is known for the chat, so it has no thread. This
    // frame then draws the held messages.
    WorkChatConnectingFrame(
      machineName: sessionDestinationNavigationSubtitle,
      held: cloudHeldThread(frame: nil),
      sessionId: sessionId,
      unavailableNotice: unreadCloudChatNotice,
      readableWidth: usesReadableChatWidth
    )
  }

  /// Runs until the chat is here. Resolves the owning machine and, when the
  /// machine stays unreachable for `SyncService.workSessionNavigationTimeout`,
  /// leaves for the Hub with a notice. A slow load over a live connection is
  /// progress, not a failure, so it never times out.
  private func watchChatConnecting() async {
    #if DEBUG
    // A fixture chat has no machine to answer; leaving for the Hub after the
    // timeout would close it before it can be looked at.
    if WorkRootPreviewFixture.active != nil { return }
    #endif
    var deadline = Date().addingTimeInterval(SyncService.workSessionNavigationTimeout)
    var ownerResolved = false
    while Date() < deadline {
      try? await Task.sleep(nanoseconds: 500_000_000)
      if Task.isCancelled { return }
      // Same owner lookup an outside link gets, but only once Clerk has
      // restored the account: resolving during the cold launch's own
      // reconnect turned a plain launch into a machine switch.
      if !ownerResolved,
         AccountService.shared.phase == .signedIn,
         syncService.connectionState != .connecting,
         let ownerKey = syncService.navigationMachineKey(rawMachineKey: nil, sessionId: sessionId),
         !syncService.accountMachineHostsWorkspace(ownerKey),
         !syncService.isCloudMachineResting(accountMachineKey: ownerKey) {
        ownerResolved = true
        _ = await syncService.ensureAccountMachineForNavigation(ownerKey, sessionId: sessionId)
        if Task.isCancelled { return }
        // The wait above can include the Wake & open prompt, however long the
        // person took. Give the chat a fresh window to load on the machine
        // it just reached.
        deadline = Date().addingTimeInterval(SyncService.workSessionNavigationTimeout)
      }
      // Connected to the chat's own machine: the chat is loading, however
      // slowly. Only an unreachable owner runs the clock down, and the time
      // the app was away does not count.
      let ownerKey = syncService.navigationMachineKey(rawMachineKey: nil, sessionId: sessionId)
      if syncService.presentedLink.showsLive,
         ownerKey == nil || syncService.accountMachineHostsWorkspace(ownerKey) {
        deadline = Date().addingTimeInterval(SyncService.workSessionNavigationTimeout)
      }
      // An ADE Cloud computer that is waking is progress too: it gets a
      // fresh window once it answers.
      if syncService.wakingCloudMachineName(fleetKey: sessionCloudMachineKey) != nil {
        deadline = Date().addingTimeInterval(SyncService.workSessionNavigationTimeout)
      }
      // Never time out under the Wake & open prompt; give the open a fresh
      // window once the person has answered.
      if syncService.pendingMachineWake != nil {
        while syncService.pendingMachineWake != nil {
          try? await Task.sleep(nanoseconds: 500_000_000)
          if Task.isCancelled { return }
        }
        deadline = Date().addingTimeInterval(SyncService.workSessionNavigationTimeout)
      }
    }
    guard !Task.isCancelled else { return }
    let machine = sessionDestinationNavigationSubtitle
    syncService.clearOpenWorkSessionRoute()
    dismiss()
    syncService.landOnHub(
      notice: machine.map { "\($0) did not answer. The chat did not open." }
        ?? "The chat did not open."
    )
  }

  /// `duo-work*` fixtures: the chat's lane tools come from the fixture, so its
  /// chips and the pane's live tabs show without a machine.
  private func duoFixtureChatView(_ view: WorkChatSessionView) -> WorkChatSessionView {
    #if DEBUG
    var view = view
    if WorkRootPreviewFixture.active != nil, DuoWorkPreviewState.sessionId != nil, view.previewLaneTools == nil {
      view.previewLaneTools = DuoWorkPreviewState.laneTools
    }
    return view
    #else
    return view
    #endif
  }

  private func makeWorkChatSessionView(
    for session: TerminalSessionSummary,
    thread: ChatThreadModel
  ) -> WorkChatSessionView {
    let artifactsForView: [ComputerUseArtifactSummary] = artifacts
    let sessionStatus = normalizedWorkChatSessionStatus(session: session, summary: chatSummary)
    let shouldSteer = showsHostLive && sessionStatus == "active"
    let prPolicy = WorkChatLanePrPolicy(showsLaneActions: showsLaneActions)
    // In the header (held landscape, chat alone on the right) or as the pill
    // above the composer: never both.
    let chatPrBadge: WorkChatPrBadgeModel? = duoPrLabelInHeader ? nil : chatPrBadgeModel
    let openPrDetails: (() -> Void)? = prPolicy.rendersPrBadge ? { showPrDetails(origin: .bottomLeading) } : nil
    // PR watch lives inside the PR view, not as a pill of its own.
    let prWatchModel: WorkChatPrWatchModel? = nil
    let setPrWatchAction: ((String?) -> Void)? = nil
    // Codex goal controls, host-gated per command like desktop's panel.
    let setCodexGoalAction: ((String) -> Void)? = syncService.supportsChatRemoteAction("chat.setCodexGoal", sessionId: session.id)
      ? { objective in Task { await setCodexGoal(objective: objective) } }
      : nil
    let setCodexGoalPausedAction: ((Bool) -> Void)? = syncService.supportsChatRemoteAction("chat.setCodexGoalStatus", sessionId: session.id)
      ? { paused in Task { await setCodexGoalStatus(paused ? "paused" : "active") } }
      : nil
    // Mark it reached (`complete`) or `blocked` by hand (desktop `GoalCard`
    // `onMarkOutcome`, Codex's profile `markOutcome`).
    let markCodexGoalOutcomeAction: ((String) -> Void)? = syncService.supportsChatRemoteAction("chat.setCodexGoalStatus", sessionId: session.id)
      ? { status in Task { await setCodexGoalStatus(status) } }
      : nil
    let clearCodexGoalAction: (() -> Void)? = syncService.supportsChatRemoteAction("chat.clearCodexGoal", sessionId: session.id)
      ? { Task { await clearCodexGoal() } }
      : nil
    // The shared goal actions, one per concept, for every other provider with
    // goals; each gated on the chat's own machine advertising it.
    let editChatGoalAction: ((String) -> Void)? = syncService.supportsChatRemoteAction("chat.editGoal", sessionId: session.id)
      ? { objective in Task { await runChatGoalAction("chat.editGoal", objective: objective) } }
      : nil
    let setChatGoalPausedAction: ((Bool) -> Void)? = syncService.supportsChatRemoteAction("chat.pauseGoal", sessionId: session.id)
      && syncService.supportsChatRemoteAction("chat.resumeGoal", sessionId: session.id)
      ? { paused in Task { await runChatGoalAction(paused ? "chat.pauseGoal" : "chat.resumeGoal") } }
      : nil
    let clearChatGoalAction: (() -> Void)? = syncService.supportsChatRemoteAction("chat.clearGoal", sessionId: session.id)
      ? { Task { await runChatGoalAction("chat.clearGoal") } }
      : nil
    let inputLockMessage: String? = nil
    let openLaneAction: (() -> Void)? = showsLaneActions ? { openSessionLane() } : nil
    // Wired per mode, not per provider, so a provider that gains or loses a
    // mode needs no change here. Matches the desktop pane, which gates each
    // handler on the same table.
    // Also host-gated: a brain that predates `chat.dispatchSteer` cannot
    // promote a staged row at all, so the buttons would only ever produce an
    // error toast. `manualSteerDispatchModes` carries the same gate.
    let activeSendModesAvailable = syncService.supportsChatRemoteAction(
      "chat.dispatchSteer",
      sessionId: session.id
    )
    let manualDispatchModes = manualSteerDispatchModes
    let dispatchSteerInlineAction: (@MainActor (String) async -> Void)?
    if manualDispatchModes.contains(.inline) {
      dispatchSteerInlineAction = { steerId in await dispatchSteerInline(steerId) }
    } else {
      dispatchSteerInlineAction = nil
    }
    let dispatchSteerInterruptAction: (@MainActor (String) async -> Void)?
    if manualDispatchModes.contains(.interrupt) {
      dispatchSteerInterruptAction = { steerId in await dispatchSteerInterrupt(steerId) }
    } else {
      dispatchSteerInterruptAction = nil
    }
    // Host-gated like dispatch: an older brain has no `chat.moveSteer`.
    let moveSteerAction: (@MainActor (String, Int) async -> Void)?
    if syncService.supportsChatRemoteAction("chat.moveSteer", sessionId: session.id),
       workChatQueuedSteersCanReorder(session: session, summary: composerChatSummary ?? chatSummary) {
      moveSteerAction = { steerId, toIndex in await moveSteer(steerId, toIndex: toIndex) }
    } else {
      moveSteerAction = nil
    }
    let resolvedSessionStatus: String? = sessionStatus
    let loadOlderTranscriptAction: (@MainActor () async -> WorkChatOlderHistoryLoadResult)?
    // An ADE Cloud chat whose computer is asleep or deleted pages its saved
    // copy from the account (`AccountCloudStore.olderSavedPage`), with no
    // live link and no wake.
    if isCrossProject
      && !syncService.supportsSubscribedChatHistory(sessionId: sessionId)
      && !syncService.chatSendsThroughCloudAccount(sessionId: sessionId) {
      // Older hosts have no scoped transcript-page envelope. Do not fall back
      // to a foreign project command, which would activate its runtime just to
      // read history; the next host upgrade makes the same cached view pageable.
      loadOlderTranscriptAction = nil
    } else {
      loadOlderTranscriptAction = { await thread.loadOlder() }
    }
    let supportsRecovery = syncService.supportsChatRemoteAction(
      "chat.recoverTurn",
      sessionId: session.id
    ) || syncService.supportsChatRemoteAction(
      "chat.recoverCodexTurn",
      sessionId: session.id
    )
    let supportsUnprocessedResolution = syncService.supportsChatRemoteAction(
      "chat.resolveUnprocessedMessage",
      sessionId: session.id
    )
    let queueAwareStopAvailable = syncService.supportsChatRemoteAction(
      "chat.interruptWithQueueMode",
      sessionId: session.id
    )
    // Host-gated, not permission-gated: a brain that predates
    // `chat.resumeUsageLimitNow` cannot run it at all, so the sheet hides the
    // button rather than offering one that could only ever produce an error.
    // A viewer device or a dropped connection keeps the button — the tap
    // routes through `requireInvokableRemoteAction` and says which of the two
    // it was.
    let resumeUsageLimitNowAction: (@MainActor () async -> Void)?
    if syncService.supportsChatRemoteAction(
      "chat.resumeUsageLimitNow",
      sessionId: session.id
    ) {
      resumeUsageLimitNowAction = { await resumeUsageLimitNow() }
    } else {
      resumeUsageLimitNowAction = nil
    }
    let continueUsageLimitOnAlternateAction: (@MainActor () async -> Void)?
    if syncService.supportsChatRemoteAction(
      "chat.continueUsageLimitOnAlternate",
      sessionId: session.id
    ) {
      continueUsageLimitOnAlternateAction = { await continueUsageLimitOnAlternate() }
    } else {
      continueUsageLimitOnAlternateAction = nil
    }
    let canWriteSpawnKind = syncService.supportsSpawnKindUpdate
    // An older brain advertises no comment commands and the chip never appears.
    let threadCommentsAvailable = syncService.supportsThreadComments(sessionId: session.id)
    let threadCommentsForView = sendableThreadComments
    let updateThreadCommentAction: (@MainActor (String, String?, Bool?) async throws -> Void)?
    let deleteThreadCommentAction: (@MainActor (String) async throws -> Void)?
    if threadCommentsAvailable {
      let commentSessionId = session.id
      let service = syncService
      updateThreadCommentAction = { commentId, body, includeInNextSend in
        try await service.updateThreadComment(
          sessionId: commentSessionId,
          commentId: commentId,
          body: body,
          includeInNextSend: includeInNextSend
        )
      }
      deleteThreadCommentAction = { commentId in
        try await service.deleteThreadComment(sessionId: commentSessionId, commentId: commentId)
      }
    } else {
      updateThreadCommentAction = nil
      deleteThreadCommentAction = nil
    }
    let createThreadCommentAction: (@MainActor (WorkThreadCommentDraft) async throws -> Void)?
    if syncService.supportsCreatingThreadComments(sessionId: session.id) {
      let commentSessionId = session.id
      let service = syncService
      createThreadCommentAction = { draft in
        try await service.createThreadComment(
          sessionId: commentSessionId,
          messageKey: draft.messageKey,
          messageExcerpt: draft.messageExcerpt,
          quote: draft.anchor.quote,
          prefix: draft.anchor.prefix,
          suffix: draft.anchor.suffix,
          body: draft.body,
          clientId: draft.clientId
        )
      }
    } else {
      createThreadCommentAction = nil
    }
    let restoreCancelledQueueAction: (@MainActor (String) async -> Void)?
    if syncService.supportsChatRemoteAction(
      "chat.restoreCancelledQueue",
      sessionId: session.id
    ) {
      restoreCancelledQueueAction = { recoveryId in
        await restoreCancelledQueue(recoveryId: recoveryId)
      }
    } else {
      restoreCancelledQueueAction = nil
    }
    // A chat a real scout started names that scout rather than a parent chat,
    // the same target its "Reporting to" link opens (desktop `reportingTo`).
    // Legacy rows without a `parentBotId` do not advertise an outdated CTO label.
    let parentBotId = nonEmptyTrimmed((session ?? initialSession)?.parentBotId)
    let parentScoutTitle = parentBotId.map { botId in
      workResolveParentScoutDisplay(botId: botId).displayName
    }
    let reportingParentTitle = workParentChatRowId(composerChatSummary?.orchestrationParentSessionId).flatMap { parentId in
      syncService.chatSummaryCache[parentId]?.title
        ?? syncService.remoteMachineRosterChat(sessionId: parentId)?.title
    }
    var summaryContext = WorkChatSummaryRenderContext(
      workSummaryShowingHeldPick(composerChatSummary, heldModelPick(for: sessionId)),
      parentTitle: parentScoutTitle ?? reportingParentTitle,
      parentBotId: parentBotId
    )
    if isSideChatSurface { summaryContext.isSideChat = true }
    summaryContext.offersSideChat = offersSideChat
    let openSideChatAction: (() -> Void)? = currentSideChatSessionId == nil
      ? nil
      : { openSideChatPanel() }
    let actions = chatSessionActions
    actions.onOpenLane = openLaneAction
    actions.onSend = { text, attachments, mode in
      await sendMessage(text, attachments: attachments, deliveryMode: mode)
    }
    actions.onSendWithCompaction = { text, attachments, mode, enabled in
      await sendMessage(text, attachments: attachments, deliveryMode: mode, compactFirst: enabled)
    }
    actions.onTurnFreeModelAdsOn = { await turnFreeModelAdsOn() }
    actions.onSteerPlainText = { text in await steerPlainText(text) }
    actions.onInterrupt = interruptSession
    actions.onRestoreCancelledQueue = restoreCancelledQueueAction
    actions.onSetUsageLimitAutoContinue = setUsageLimitAutoContinue
    actions.onResumeUsageLimitNow = resumeUsageLimitNowAction
    actions.onContinueUsageLimitOnAlternate = continueUsageLimitOnAlternateAction
    actions.onStopSubagentTask = stopTaskAction
    actions.onBackgroundCommand = backgroundCommandAction
    actions.onSelectSubagent = { snapshot in await handleSubagentSelection(snapshot) }
    actions.onOpenRemoteSpawnedChat = { spawn in openRemoteSpawnedChat(spawn) }
    actions.onOpenLeadThread = { snapshot in openLeadThread(snapshot) }
    actions.onOpenSubagentDetail = { snapshot in await openSubagentDetail(snapshot) }
    actions.childChatTitle = { childId in childChatTitle(childId) }
    actions.onApproveRequest = approveRequest
    actions.onImplementPlanInNewChat = implementPlanInNewChat
    actions.onRespondToQuestion = respondToQuestion
    actions.onSubmitQuestionAnswers = submitQuestionAnswers
    actions.onDeclineQuestion = declineQuestion
    actions.onDismissQuestion = dismissPendingQuestion
    actions.onRespondToPermission = respondToPermission
    actions.onAnswerAgentCard = answerAgentCard
    actions.onRetryLoad = load
    actions.onOpenFile = openFileReference
    actions.onOpenPr = openPullRequestReference
    actions.onLoadArtifact = { artifact, intent in
      await loadThisChatArtifact(artifact, intent)
    }
    actions.onRefreshArtifacts = {
      await refreshArtifacts(force: true, userInitiated: true)
    }
    actions.onResolveMissingProof = { artifactId in
      await resolveMissingProof(artifactId)
    }
    actions.onCancelSteer = cancelSteer
    actions.onEditSteer = editSteer
    actions.onDispatchSteerInline = dispatchSteerInlineAction
    actions.onDispatchSteerInterrupt = dispatchSteerInterruptAction
    actions.onMoveSteer = moveSteerAction
    actions.onSelectModel = { modelId, provider in await selectModel(modelId, provider: provider) }
    actions.onSelectPayer = { modelId, provider, change in await selectModel(modelId, provider: provider, payer: change) }
    actions.onSelectRuntimeMode = selectRuntimeMode
    actions.onSelectEffort = selectReasoningEffort
    actions.onSelectCodexFastMode = selectCodexFastMode
    actions.onSelectCopilotTiers = selectCopilotTiers
    actions.onOpenParentSession = { openParentSession() }
    actions.onOpenChildSession = openWaitingSession
    actions.loadModelUpgradeCandidates = modelUpgradeCandidatesLoader
    actions.onLoadOlderTranscript = loadOlderTranscriptAction
    actions.onOpenChatInfo = { showChatInfo(origin: .bottomLeading) }
    actions.onForkChatInLane = {
      let retired = isRetiredCursorChat
      let modelId: String
      if retired {
        let catalogResult: Result<[String]?, Error>
        if restingCloudModelCatalog != nil || providerSignInIsAdeCloud {
          catalogResult = .success(await modelUpgradeCandidatesLoader?())
        } else if personalChat {
          do {
            let catalog = try await syncService.getPersonalChatModelCatalog(mode: "cached", machineKey: personalChatMachineKey)
            catalogResult = .success(workAvailableCatalogModelIds(catalog))
          } catch {
            catalogResult = .failure(error)
          }
        } else if !isRemoteMachineChat, registeredRemoteMachineKey == nil,
                  !syncService.isRemoteMachineChat(sessionId: sessionId) {
          do {
            let catalog = try await syncService.getChatModelCatalog(mode: "cached")
            catalogResult = .success(workAvailableCatalogModelIds(catalog))
          } catch {
            catalogResult = .failure(error)
          }
        } else if let host = providerSignInHost {
          do {
            let catalog = try await workReadModelCatalog(on: host, mode: "cached")
            catalogResult = .success(catalog.map { workAvailableCatalogModelIds($0) })
          } catch {
            catalogResult = .failure(error)
          }
        } else {
          catalogResult = .success(nil)
        }
        if case .failure(let error) = catalogResult {
          CrashReporting.breadcrumb(
            "retired-cursor-fork",
            message: "catalog read failed",
            data: ["error": CrashReporting.redactedErrorDescription(error)]
          )
          if !workModelPickerShouldStopRefresh(error, taskCancelled: Task.isCancelled) {
            CrashReporting.capture(error, context: ["area": "retired_cursor.fork_catalog"], withText: false)
          }
        }
        switch WorkRetiredCursorGrokTargetResolution.resolve(catalogResult) {
        case .target(let target):
          modelId = target
        case .connectRequired:
          errorMessage = "Connect Grok Build on this computer before continuing."
          return
        case .catalogUnavailable:
          errorMessage = "Couldn’t check models on this computer. Try again."
          return
        }
      } else {
        modelId = (composerChatSummary?.modelId ?? composerChatSummary?.model ?? "")
          .trimmingCharacters(in: .whitespacesAndNewlines)
      }
      guard !modelId.isEmpty else {
        errorMessage = "Choose a model before forking this chat."
        return
      }
      do {
        try await syncService.handoffChatSession(
          sourceSessionId: session.id,
          targetModelId: modelId,
          mode: "fork",
          handoffNote: retired ? "Continuing in Grok Build" : "Continuing after Claude session limit"
        )
      } catch {
        errorMessage = error.localizedDescription
      }
    }
    actions.onOpenPrDetails = openPrDetails
    actions.onSetPrWatch = setPrWatchAction
    actions.onSetCodexGoal = setCodexGoalAction
    actions.onSetCodexGoalPaused = setCodexGoalPausedAction
    actions.onMarkCodexGoalOutcome = markCodexGoalOutcomeAction
    actions.onClearCodexGoal = clearCodexGoalAction
    actions.onEditChatGoal = editChatGoalAction
    actions.onSetChatGoalPaused = setChatGoalPausedAction
    actions.onClearChatGoal = clearChatGoalAction
    actions.onRecoverCodexTurn = !isRetiredCursorChat && workChatCodexRecoveryAvailable(hostSupportsRecovery: supportsRecovery)
      ? recoverCodexTurn
      : nil
    actions.onRunUnprocessedMessage = !isRetiredCursorChat && supportsUnprocessedResolution
      ? runUnprocessedMessage
      : nil
    actions.onEditUnprocessedMessage = editUnprocessedMessage
    actions.onDismissUnprocessedMessage = !isRetiredCursorChat && supportsUnprocessedResolution
      ? dismissUnprocessedMessage
      : nil
    actions.onRetryTranscript = {
      registerChatCommandScope()
      thread.retry()
    }
    actions.onTakeOverSubagent = !isRetiredCursorChat && canWriteSpawnKind ? takeOverSubagent : nil
    actions.onKeepReportingSubagent = !isRetiredCursorChat && canWriteSpawnKind ? keepReportingSubagent : nil
    actions.onUpdateThreadComment = updateThreadCommentAction
    actions.onDeleteThreadComment = deleteThreadCommentAction
    actions.onCreateThreadComment = createThreadCommentAction
    actions.crossMachineHandoffActions = isRetiredCursorChat ? nil : crossMachineHandoffActions
    actions.openCodeKey = openCodeKeyActions
    actions.crossMachineBatchMoveApprovalActions = isRetiredCursorChat ? nil : crossMachineBatchMoveApprovalActions
    actions.onAttachIssue = isRetiredCursorChat || personalChat || isCrossProject || isRemoteMachineChat
      || !showsLaneActions || sideChatParentSessionId != nil
      || !syncService.canInvokeChatRemoteAction("lanes.attachLinearIssueToSession", sessionId: session.id)
      ? nil
      : {
        ADEHaptics.light()
        syncService.linearPaneAttachSessionId = session.id
        syncService.linearPanePresented = true
      }
    actions.onAttachGitHubIssue = isRetiredCursorChat || personalChat || isCrossProject || isRemoteMachineChat
      || !showsLaneActions || sideChatParentSessionId != nil
      || !syncService.canInvokeChatRemoteAction("lanes.attachGitHubIssueToSession", sessionId: session.id)
      || !syncService.supportsGitHubIssuesPane
      ? nil
      : {
        ADEHaptics.light()
        githubIssueAttachPresented = true
      }
    actions.onOpenSideChat = isRetiredCursorChat ? nil : openSideChatAction
    actions.onReactToAssistantMessage = assistantReactionAction
    actions.onWakeCloudComputer = sessionCloudWakeAction
    actions.onMakeLead = isRetiredCursorChat ? nil : makeLead

    let billingHold = cloudBillingHold
    // A model held for the next Cloud send carries no payer. Even after wake,
    // the person must be able to go back without changing the running chat.
    actions.onUndoHeldModel = nil
    actions.onOpenCloudCliDraft = nil
    actions.onUseGrokSignIn = nil
    actions.onUsePlan = nil
    actions.onConnectPlan = nil
    if billingHold?.failureId == "held-model", let held = heldModelPick(for: sessionId) {
      actions.onUndoHeldModel = {
        guard heldModelPick(for: sessionId) == held, cloudBillingHold == billingHold else { return }
        heldModelPick = nil
      }
    } else if let billingHold, billingHold.provider == "grok", billingHold.onKey,
              billingHold.reason == .rejectedKey || billingHold.reason == .missingKey,
              !isRetiredCursorChat, !personalChat, !summaryContext.isSideChat,
              !holdsModelPicks, !picksRideCloudSend,
              providerSignInHost?.providerAccountsConnected == true,
              let chat = composerChatSummary, chat.sessionId == sessionId,
              chat.provider == "grok", chat.credentialId == "default",
              nonEmptyTrimmed(chat.presetId) == nil,
              let targetModelId = nonEmptyTrimmed(chat.modelId ?? chat.model) {
      actions.onUseGrokSignIn = {
        guard cloudBillingHold == billingHold,
              !holdsModelPicks, !picksRideCloudSend,
              providerSignInHost?.providerAccountsConnected == true,
              composerChatSummary?.sessionId == sessionId,
              composerChatSummary?.provider == "grok",
              composerChatSummary?.credentialId == "default",
              composerChatSummary?.modelId == chat.modelId,
              composerChatSummary?.model == chat.model else {
          errorMessage = "Chat changed. Check its computer and account."
          return
        }
        _ = await selectModel(
          targetModelId,
          provider: "grok",
          payer: .grokConnection(ChatSessionConnection(id: "account:grok"))
        )
      }
    } else if let billingHold, billingHold.onKey, billingHold.reason != .subscription,
              let plan = CloudPlanProvider(rawValue: billingHold.provider), CloudPlan.isOn(plan.rawValue),
              let harness = ConnectionHarness(rawValue: plan.rawValue),
              !isRetiredCursorChat, !personalChat, !summaryContext.isSideChat,
              !holdsModelPicks, !picksRideCloudSend,
              let chat = composerChatSummary, chat.sessionId == sessionId, chat.provider == plan.rawValue,
              let targetModelId = nonEmptyTrimmed(chat.modelId ?? chat.model) {
      let hostHasSubscription: () -> Bool = {
        guard let host = providerSignInHost,
              let status = syncService.cachedBundledAiStatus(for: host, sessionId: sessionId),
              let connections = status["providerConnections"] as? [String: Any],
              let connection = connections[plan.rawValue] as? [String: Any] else { return false }
        return connection["authAvailable"] as? Bool == true
          && connection["authMethod"] as? String == "subscription"
      }
      if providerSignInHost?.providerAccountsConnected == true,
         CloudPlan.runs(plan) || hostHasSubscription() {
        actions.onUsePlan = {
          guard cloudBillingHold == billingHold, CloudPlan.isOn(plan.rawValue),
                CloudPlan.runs(plan) || hostHasSubscription(),
                !holdsModelPicks, !picksRideCloudSend,
                providerSignInHost?.providerAccountsConnected == true,
                composerChatSummary?.sessionId == sessionId,
                composerChatSummary?.provider == chat.provider,
                composerChatSummary?.credentialId == chat.credentialId,
                composerChatSummary?.modelId == chat.modelId,
                composerChatSummary?.model == chat.model else {
            errorMessage = "Chat changed. Check its computer and account."
            return
          }
          let accountId = CloudPlan.runs(plan) ? CloudPlan.chatAccount(plan) : plan.rawValue
          _ = await selectModel(
            targetModelId,
            provider: plan.rawValue,
            payer: .connection(ChatSessionConnection(id: "account:\(accountId)"), target: harness)
          )
        }
      } else if !CloudPlan.runs(plan) {
        actions.onConnectPlan = { cloudPlanConnectTarget = plan }
      }
    } else if let openCloudCliDraft, let billingHold, billingHold.reason == .subscription, !billingHold.onKey,
              !personalChat, !isCrossProject || isOtherCheckoutChatOfOpenProject, !summaryContext.isSideChat,
              let chat = composerChatSummary, chat.provider == billingHold.provider,
              heldModelPick(for: sessionId)?.modelId == nil,
              let key = sessionCloudMachineKey, providerSignInHost?.providerAccountsConnected == true,
              let draft = WorkCloudCliDraft(
                provider: chat.provider, modelId: summaryContext.currentModelId, instanceId: chat.instanceId,
                sessionId: sessionId, machineKey: key, laneId: chat.laneId, sync: syncService
              ), draft.currentLane(sync: syncService, lanes: lanes) != nil {
      actions.onOpenCloudCliDraft = {
        guard cloudBillingHold == billingHold, sessionCloudMachineKey == key,
              composerChatSummary?.instanceId == draft.instanceId, composerChatSummary?.laneId == chat.laneId,
              composerChatSummary?.modelId == chat.modelId, composerChatSummary?.model == chat.model,
              providerSignInHost?.providerAccountsConnected == true, heldModelPick(for: sessionId)?.modelId == nil,
              draft.currentLane(sync: syncService, lanes: lanes) != nil else {
          errorMessage = "Chat changed. Check its computer and account."
          return
        }
        openCloudCliDraft(draft)
      }
    }
    actions.onReviewCloudKey = {
      guard let billingHold, billingHold.reason != .subscription else { return }
      let store = AccountCloudLaunchStore.shared
      if let user = AccountService.shared.identity?.userId {
        cloudKeyReview = (billingHold, user, store.launchKeyVersion(billingHold.provider),
                          store.keyConfirmations[billingHold.provider]?.id)
      }
      cloudKeySettingsOpen = true
    }
    var chatView = WorkChatSessionView(
      session: WorkChatSessionRenderContext(session),
      chatSummaryContext: summaryContext,
      thread: thread,
      artifacts: artifactsForView,
      cardExpansionSnapshot: cardExpansion,
      cardExpansionRenderSignature: workCardExpansionRenderSignature(cardExpansion),
      artifactContentRenderSignature: artifactContentRenderSignature,
      artifactDrawerPresentedSnapshot: artifactDrawerPresented,
      sendingSnapshot: sending,
      errorMessageSnapshot: errorMessage ?? openingDeliveryWarning,
      cardExpansion: $cardExpansion,
      artifactContent: $artifactContent,
      fullscreenImage: $fullscreenImage,
      artifactDrawerPresented: $artifactDrawerPresented,
      artifactRefreshInFlight: artifactRefreshInFlight,
      artifactRefreshError: artifactRefreshError,
      sending: $sending,
      errorMessage: $errorMessage,
      isLive: showsLiveChat,
      hostUnreachable: syncInputs.showsHostUnreachable,
      suppressDomainHydrationNotices: syncService.shouldSuppressDomainHydrationNotices,
      canComposeMessages: canComposeChatMessages,
      canSendMessages: canSendChatMessages,
      sendWillQueue: sendWillQueueChatMessage || shouldSteer,
      sendWillQueueIsReconnect: sendWillQueueForReconnect,
      activeSendModesAvailable: activeSendModesAvailable,
      queueAwareStopAvailable: queueAwareStopAvailable,
      transportHealth: syncInputs.transportHealth,
      composerDraftRestore: composerDraftRestore,
      inputLockMessage: inputLockMessage,
      actions: actions,
      actionsAvailabilityMask: actions.availabilityMask,
      citedProofArtifacts: citedProofArtifacts,
      missingProofErrors: missingProofErrors,
      proofRetryGeneration: proofRetryGeneration,
      proofOwnerKey: syncInputs.proofOwnerKey,
      resolvedSessionStatus: resolvedSessionStatus,
      lanes: lanes,
      lanesRenderSignature: lanesRenderSignature,
      subagentSnapshots: subagentSnapshots,
      subagentSnapshotsRenderSignature: subagentSnapshotsRenderSignature,
      scheduledWorkSnapshots: scheduledWorkSnapshots,
      scheduledWorkSnapshotsRenderSignature: scheduledWorkSnapshotsRenderSignature,
      chatInfoPill: chatInfoPillModel,
      prBadge: chatPrBadge,
      prWatch: prWatchModel,
      compactComposer: compactComposer,
      liveRedirectOnlySends: liveRedirectOnlySends,
      hostHasProviderProfiles: hostHasProviderProfiles,
      isPersonalChat: personalChat,
      attachmentsAvailable: personalChat
        ? syncService.supportsViewerRemoteAction("personalChats.saveTempAttachment")
        : syncService.botChatId(for: sessionId) != nil
          || syncService.supportsViewerRemoteAction("chat.saveTempAttachment"),
      personalModelCatalogAvailable: !personalChat
        || syncService.canInvokeChatRemoteAction("chat.modelCatalog", sessionId: sessionId),
      personalSessionUpdatesAvailable: !personalChat
        || syncService.canInvokeChatRemoteAction("chat.updateSession", sessionId: sessionId),
      personalMachineKey: personalChatMachineKey,
      transcriptLoadState: transcriptLoadState,
      providerSignInAllowed: providerSignInAllowed,
      providerSignInHost: providerSignInHost,
      providerSignInMachineName: providerSignInMachineName,
      providerSignInInstanceId: {
        // A held model pick can show another provider: this account is not one of its accounts.
        guard let summary = composerChatSummary, summary.provider == summaryContext.provider,
              let id = summary.instanceId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !id.isEmpty,
              !id.hasPrefix("claude-pass-") else { return nil }
        return id
      }(),
      threadComments: threadCommentsForView,
      threadCommentSaveStates: syncService.threadCommentSaveStates(sessionId: session.id),
      duoPane: duoPane,
      duoPaneOpen: duoPaneOpen,
      toolsRelay: toolsRelay
    )
    chatView.composerSync = syncInputs.composer
    chatView.providerSignInIsAdeCloud = providerSignInIsAdeCloud
    chatView.cloudChatUsesKey = summaryContext.provider == composerChatSummary?.provider
      && composerChatSummary?.credentialId == "default"
    chatView.providerSignInCloudInstanceId = providerSignInCloudInstanceId
    chatView.ctoLive = ctoLiveModel
    chatView.leadConfig = chatLead
    if chatView.leadConfig != nil {
      let now = Date()
      let canonical = workCanonicalSessionState(session: session, summary: composerChatSummary, now: now)
      let interrupted = session.lastTurnInterrupted == true || composerChatSummary?.lastTurnInterrupted == true
      let leadOwnFailed = canonical.phase == .failed && !interrupted
      // Child chats only, as on desktop: a native subagent's failure goes
      // straight back to the Lead's own turn.
      let settledAt = leadFailuresSettledAt
      let unresolvedFailedHelpers = subagentSnapshots.filter {
        $0.status == .failed && workChatInfoChildSessionId($0) != nil
          && !workSubagentFailureIsSettled($0, settledAt: settledAt)
      }
      chatView.leadStatusNote = session.statusNote
      chatView.leadWaitsLine = workSessionWaitsLine(session: session, summary: composerChatSummary, now: now)
      chatView.leadFailureLine = leadOwnFailed
        ? "Last turn failed"
        : unresolvedFailedHelpers.count == 1
          ? "\(workSubagentMeaningfulName(unresolvedFailedHelpers[0])) failed"
          : unresolvedFailedHelpers.count > 1
            ? "\(unresolvedFailedHelpers.count) helpers failed"
            : nil
      chatView.leadFailureShortTag = unresolvedFailedHelpers.count > 0
        ? "\(unresolvedFailedHelpers.count) failed"
        : leadOwnFailed
          ? "last turn failed"
          : nil
      chatView.leadComputerAway = syncService.chatSendsThroughCloudAccount(sessionId: sessionId)
    }
    chatView.leadPromotion = leadPromotion
    chatView.canPageOlderHistoryWhileOffline = syncService.chatSendsThroughCloudAccount(sessionId: sessionId)
    chatView.livePillStore = livePillStore
    // The stand-in for an unread row has no lane to ask about.
    chatView.workToolsEnabled = canUseWorkTools && canComposeChatMessages
    if let cardAnswerError, errorMessage == cardAnswerError.message {
      chatView.errorNoticeTitle = workCardAnswerErrorTitle
    }
    chatView.cloudHeld = cloudHeldThread(frame: thread.frame)
    chatView.sponsoredInstanceId = sponsoredInstanceId
    chatView.sponsoredFreeModels = sponsoredFreeModels
    chatView.adsOffModelId = WorkFreeModelsAdsOffCard.shows(
      stoppedOn: adsOffModelId, modelId: freeModelForOutgoingSend(useSteer: false), freeModels: syncInputs.account.freeModels
    ) ? adsOffModelId : nil
    chatView.sponsoredHoldsPhone = sponsoredHeldPhoneId != nil || CloudSponsoredStore.shared.recentPhoneId(chatId: sessionId) != nil
    chatView.sponsoredChatTitle = composerChatSummary?.title ?? session.title
    chatView.modelPickerCloudCatalog = restingCloudModelCatalog
    chatView.modelPickerTargetKey = sessionCloudMachineKey
    chatView.modelPickerCatalogProject = syncInputs.modelPickerCatalogProject
    chatView.modelPickerUsesPersonalScope = syncInputs.modelPickerUsesPersonalScope
    chatView.sendBlockedReason = cloudNewComputerBlockedReason ?? importedCopyBlockedReason ?? unreadCloudChatNotice
    if chatView.sendBlockedReason == nil, let billingHold {
      if billingHold.failureId == "held-model" {
        chatView.sendBlockedReason = restingCloudModelCatalog == nil
          ? "Choose a key for this model or undo the pick."
          : "Wake to choose a key or undo the pick."
      } else if actions.onOpenCloudCliDraft != nil {
        chatView.sendBlockedReason = "This plan needs CLI. History and draft stay here."
      } else if billingHold.reason == .subscription {
        chatView.sendBlockedReason = restingCloudModelCatalog == nil
          ? "This plan needs CLI. Switch models to keep chatting."
          : "Wake to check CLI access or switch models."
      } else {
        chatView.sendBlockedReason = billingHold.message
      }
      chatView.cloudBillingFailure = billingHold.reason
    }
    chatView.cloudPlans = syncInputs.account.cloudPlans
    chatView.cloudLaneState = sessionCloudLaneState
    chatView.scoutTextedAt = syncInputs.scoutTextedAt
    chatView.cloudComputerWords = sessionCloudComputerWords
    chatView.isStartingReplacementCloudComputer = sessionCloudReplacementInstance != nil
    chatView.cloudServerOffline = sessionCloudLaneState != nil && syncService.cloudServerLastReadFailed
    chatView.headerConnectionState = sessionHeaderConnectionState
    chatView.showsHeaderReconnectPill = sessionChromeMode != .embedded
    // A sleeping ADE Cloud computer kept the card: an answer wakes it first
    // (`SyncService.respondToChatInput`), so the card stays answerable.
    chatView.answersWakeCloudComputer = !personalChat && savedCloudCopyAccountKey != nil
    return chatView
  }

  /// Extracted from the `.onChange` modifier: the destination's modifier chain
  /// is long enough that an inline closure body pushes the type checker past
  /// its budget for the whole expression.
  @MainActor
  private func handleChatInfoPresentationChange(_ presented: Bool) {
    guard presented else { return }
    // Now, before the host answers: the child rows come from the Work list's
    // copy, which stops rebuilding while a chat covers it on a phone, and
    // `refreshSubagentSnapshots` reads each child's live summary cache first.
    refreshSubagentSnapshots()
    Task { await refreshRemoteSubagentSnapshots() }
  }

  private var sponsoredHeldPhoneTaskKey: String {
    let phoneId = syncInputs.account.livePhoneId ?? ""
    let active = normalizedWorkChatSessionStatus(session: session, summary: chatSummary) == "active"
    let appActive = CloudSponsoredStore.shared.appActive
    return "\(sessionId)|\(phoneId)|\(sponsoredTurnsEnded)|\(active)|\(appActive)"
  }

  @MainActor
  private func syncSponsoredHeldPhone() async {
    let found = await cloudHeldPhoneId(sessionId: sessionId)
    sponsoredHeldPhoneId = found
    guard found == nil,
          CloudSponsoredStore.shared.appActive,
          normalizedWorkChatSessionStatus(session: session, summary: chatSummary) == "active",
          accountCloud.account?.phoneOn == true else { return }
    try? await Task.sleep(for: .seconds(12))
    while !Task.isCancelled, sponsoredHeldPhoneId == nil, CloudSponsoredStore.shared.appActive {
      if let midTurn = await cloudHeldPhoneId(sessionId: sessionId) {
        sponsoredHeldPhoneId = midTurn
        return
      }
      try? await Task.sleep(for: .seconds(25))
    }
  }

  var pollingKey: String {
    let status = normalizedWorkChatSessionStatus(session: session, summary: chatSummary)
    // liveTurnActiveHint participates so a desktop-started turn (session row
    // still idle locally) restarts the poll task the moment the hint flips on.
    return "\(session?.id ?? sessionId)-\(status)-\(isLiveAndReachable)-\(liveTurnActiveHint.map(String.init) ?? "nil")"
  }

  /// What the empty timeline may claim (`workChatTranscriptLoadState`).
  var transcriptLoadState: WorkChatTranscriptLoadState {
    // A sleeping ADE Cloud computer's chat reads its saved copy from the
    // account, which answers with no live link: while that read is out the
    // thread is loading, not waiting for a reconnect.
    workChatTranscriptLoadState(
      frame: threadModel?.frame,
      awaitsMachine: showsLiveChat || savedCloudCopyAccountKey != nil || firstLinkAttemptRuns || waitsForChat
    )
  }

  /// The chat opened before its machine's link was up (a launch from a
  /// notification) and the dial is still out: its history is on the way. Only
  /// the first dial counts, so an unreachable machine does not swap the
  /// offline words for a skeleton at every retry.
  private var firstLinkAttemptRuns: Bool {
    syncInputs.hostIsConnecting && !refreshTimestamps.linkAttemptEnded
  }

  /// The account machine key this chat's saved copy is read under while its
  /// ADE Cloud computer has no live link (asleep, or deleted); nil otherwise.
  var savedCloudCopyAccountKey: String? {
    guard let key = syncService.chatThreadKey(for: sessionId) else { return nil }
    return syncService.savedCloudChatAccountKey(forThreadKey: key)
  }

  var sessionRowObservationKey: String {
    "\(sessionId)-work:\(syncService.workProjectionRevision)"
  }

  var trimmedInitialOpeningPrompt: String {
    initialOpeningPrompt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  }

  @MainActor
  func syncLanePresence() async {
    // Lane presence is an active-project concern; a cross-project quick look
    // must not announce itself into a foreign project's lane presence.
    guard !isRemoteOnlyChat else { return }
    guard showsLaneActions else { return }
    guard let laneId = session?.laneId ?? initialSession?.laneId else { return }
    guard announcedLaneId != laneId else { return }
    if let announcedLaneId {
      syncService.releaseLaneOpen(laneId: announcedLaneId)
    }
    announcedLaneId = laneId
    syncService.announceLaneOpen(laneId: laneId)
  }

  /// Session row, chat summary and proof artifacts. None of it gates the
  /// transcript: rows come from the thread engine, which was attached and
  /// subscribed before this runs. The summary and artifact loads run side by
  /// side instead of in series.
  @MainActor
  /// Reads a chat that has no session row yet once its computer is live and
  /// reachable, after any load still running ends.
  func loadMissingSessionWhenLive() async {
    // A cross-project quick look reads no session row.
    guard !isRemoteOnlyChat else { return }
    while openingLoadInFlight, !Task.isCancelled {
      try? await Task.sleep(for: .milliseconds(200))
    }
    guard !Task.isCancelled, session == nil, isLiveAndReachable else { return }
    await load()
  }

  /// The page opened with its computer away: what `load()` could not read
  /// then (the model, the access mode, proof, subagents) is read on connect.
  func loadDetailsMissedOffline() async {
    guard !refreshTimestamps.hostSummaryWasRead, savedCloudCopyAccountKey == nil else { return }
    await load()
    if !isRemoteOnlyChat { await refreshRemoteSubagentSnapshots() }
  }

  func load() async {
    guard !openingLoadInFlight else { return }
    openingLoadInFlight = true
    defer { openingLoadInFlight = false }

    async let summaryLoad: Void = refreshChatSummaryFromHost()
    do {
      // Deep links and programmatic navigation do not always carry the Work
      // list's ephemeral roster projection. Seed from the active-project
      // roster before hitting the slower project replica so the destination
      // can render and subscribe as soon as the machine roster announces it.
      if !isRemoteOnlyChat, session == nil {
        session = syncService.activeProjectRosterSession(sessionId: sessionId)
        openThreadSubscriptionIfNeeded()
      }
      if !isRemoteOnlyChat, let fetchedSession = try await syncService.fetchSession(id: sessionId) {
        if session != fetchedSession { session = fetchedSession }
      } else if !isRemoteOnlyChat, session == nil, initialSession == nil, isLive, hostReachable {
        // A chat opened straight from the hub — e.g. just created into a
        // project activated in place — may not have its local session row yet
        // (created on the host, still in flight over the changeset stream).
        // Hydrate it from the host instead of flashing "Session unavailable".
        if let hydrated = await syncService.ensureSessionRowHydrated(sessionId: sessionId) {
          session = hydrated
        } else {
          liveSessionLookupFoundNothing = true
        }
      }
      lastSessionRowRefreshAt = Date()
      openThreadSubscriptionIfNeeded()
      if errorMessage != nil { errorMessage = nil }
    } catch {
      errorMessage = error.localizedDescription
    }
    // Load proof after `session` is hydrated so deep-linked / notification
    // opens don't bail early on `session == nil` before proof citations render.
    async let artifactLoad: Void = refreshOpeningArtifacts()
    _ = await (summaryLoad, artifactLoad)
  }

  /// Lists the chat's proof from its owning machine (`refreshArtifacts`).
  /// Coalesces with `.task(id: proofRefreshKey)` so opening a chat sends at
  /// most one proof list RPC.
  @MainActor
  private func refreshOpeningArtifacts() async {
    await refreshArtifacts(force: false)
  }

  /// Fold a cache-side mode patch (applied by SyncService when a
  /// `session_meta_updated` event arrives from another client) into the live
  /// `chatSummary` so the composer's model/permission pill reflects the change
  /// without a refetch. Runs on the chat-event revision bump the meta event
  /// already triggers. `mergeModeFields` mirrors the cache's cursor fields
  /// here; the assignment is gated on a real change to avoid needless
  /// re-renders. When `chatSummary` is nil the composer already reads the
  /// patched cache via `composerChatSummary`, so nothing to do here.
  @MainActor
  func reconcileChatSummaryModeFromCacheIfNeeded() {
    guard var current = chatSummary else { return }
    // A model or effort changed on another client, with no turn to refetch
    // the summary. Each change applies once, so neither a stale cache nor an
    // old change can undo a newer fetch. A pick held for the next send is not
    // in the summary; it overlays it (`workSummaryShowingHeldPick`).
    if let change = syncService.chatLiveModelChanges[sessionId],
       change.stamp != appliedLiveModelChangeStamp {
      appliedLiveModelChangeStamp = change.stamp
      current.applyModelChange(change)
    }
    guard let cached = syncService.chatSummaryCache[sessionId],
          cached.sessionId == current.sessionId
    else {
      if current != chatSummary { chatSummary = current }
      return
    }
    current.mergeModeFields(from: cached)
    // The host renames Claude chats shortly after the first turn; that title
    // rides a `session_meta_updated` event that SyncService folds into the
    // cached summary. Mirror it onto the live summary here so the nav title
    // updates without a refetch. Only overwrite from a non-empty cached title so
    // a partial refresh that dropped the title can't blank the live one.
    if let cachedTitle = cached.title?.trimmingCharacters(in: .whitespacesAndNewlines),
       !cachedTitle.isEmpty,
       current.title != cached.title {
      current.title = cached.title
    }
    // A cross-machine move record folded from a live notice (or an action's
    // answer). Newer wins, so a fetched summary is never rolled back by an
    // older cache entry.
    // The brain's explicit clear drops the live record too; a merely absent
    // cached record (an older host) does not.
    // The machines this chat works on, folded from a live event: the cache is
    // the newer answer (a fetched summary also lands there).
    if let cachedRemoteWork = cached.remoteWork, current.remoteWork != cachedRemoteWork {
      current.remoteWork = cachedRemoteWork
    }
    if cached.crossMachineHandoff == nil, syncService.crossMachineHandoffClears[sessionId] != nil {
      current.crossMachineHandoff = nil
    } else {
      current.crossMachineHandoff = AgentChatCrossMachineHandoffRecord.pickNewer(
        current: current.crossMachineHandoff,
        incoming: cached.crossMachineHandoff
      )
    }
    if current != chatSummary {
      chatSummary = current
    }
  }

  /// A chat on another computer: no event reaches this screen when that
  /// computer names the chat after its first turn, or renames it. Its roster
  /// does carry the new title, so a new one reads the summary again.
  /// This chat's title in another computer's roster. A busy computer
  /// publishes its roster each second; only a new title reaches the view.
  private var remoteRosterTitlePublisher: AnyPublisher<String?, Never> {
    guard let fleet = syncService.machineFleet, let route = remoteRosterRoute else {
      return Just(nil).eraseToAnyPublisher()
    }
    let sessionId = sessionId
    return fleet.$machines
      .map { machines -> String? in
        machines.first { $0.machineKey == route.machineKey }
          .flatMap { workRemoteRosterRow(sessionId, on: $0, projectId: route.projectId) }?
          .chat.title?.trimmingCharacters(in: .whitespacesAndNewlines)
      }
      .removeDuplicates()
      .eraseToAnyPublisher()
  }

  /// Non-nil only for non-personal remote/foreign chats, and for a local Lead,
  /// whose crew may work on other computers, so every other chat skips
  /// fleet/roster Lead watching completely on every render.
  /// Includes fleet attachment so the watcher restarts if `machineFleet`
  /// attaches after the chat opens.
  private var remoteRosterLeadWatchKey: String? {
    guard !personalChat, isRemoteOnlyChat || (session ?? initialSession)?.lead != nil else { return nil }
    return "\(sessionId)|\(syncService.workspaceMachineKey ?? "")|\(syncService.machineFleet == nil)"
  }

  /// Evaluates this chat's Lead snapshot routed-first: checks the routed
  /// machine/foreign-project lookup before falling back to an unrouted fleet
  /// scan, so a stale copy on another machine can never replace the routed Lead.
  @MainActor
  private func resolvedRemoteRosterLeadSnapshot(
    fleetMachines: [MachineFleet.Machine]? = nil
  ) -> WorkRemoteRosterLeadSnapshot {
    if let lookup = syncService.remoteMachineRosterChatLookup(
      sessionId: sessionId,
      fleetMachines: fleetMachines
    ) {
      return workRemoteRosterLeadSnapshot(
        rosterLead: lookup.chat.lead,
        fromSavedCloudCopy: lookup.usesSavedProjects
      )
    }
    guard let machines = fleetMachines ?? syncService.machineFleet?.machines else {
      return .unlisted
    }
    return syncService.fleetLeadSnapshot(sessionId: sessionId, machines: machines)
  }

  @MainActor
  private func emitRemoteRosterLeadSnapshot(
    _ snapshot: WorkRemoteRosterLeadSnapshot,
    dedup: WorkLastValueBox<WorkRemoteRosterLeadSnapshot>
  ) {
    guard snapshot != dedup.value else { return }
    dedup.value = snapshot
    followRemoteRosterLead(snapshot)
  }

  /// Watches this chat's Lead config in its live remote or foreign-project
  /// roster via structured async sequences (avoiding Combine teardown/rebuild
  /// and full-fleet scans on every streaming frame or keystroke).
  /// Distinct `.unlisted` vs `.listed(nil)` ensures an explicit demote clears
  /// the open chat's Lead state without clobbering pre-roster opens or letting
  /// a sleeping DAEX Cloud computer's saved-copy roster (which omits `lead`)
  /// strip an open Lead's identity.
  @MainActor
  private func watchRemoteRosterLead() async {
    guard !personalChat else { return }
    let syncService = syncService
    let followsOwnRow = isRemoteOnlyChat
    let dedup = WorkLastValueBox<WorkRemoteRosterLeadSnapshot>()

    await withTaskGroup(of: Void.self) { group in
      group.addTask { @MainActor in
        for await _ in syncService.$rosterRevision.values {
          if followsOwnRow {
            emitRemoteRosterLeadSnapshot(resolvedRemoteRosterLeadSnapshot(), dedup: dedup)
            followRemoteRosterStatusNote()
          }
          refreshLiveLeadChildren()
        }
      }
      if let fleet = syncService.machineFleet {
        group.addTask { @MainActor in
          for await machines in fleet.$machines.values {
            if followsOwnRow {
              emitRemoteRosterLeadSnapshot(
                resolvedRemoteRosterLeadSnapshot(fleetMachines: machines),
                dedup: dedup
              )
              followRemoteRosterStatusNote(fleetMachines: machines)
            }
            refreshLiveLeadChildren(fleetMachines: machines)
          }
        }
      }
    }
  }

  /// The copy whose roster can name this chat's row: the route's, when it is
  /// not on the workspace owner. Nil for a chat on the workspace owner. A
  /// DAEX Cloud computer has one copy, and a chat can move between two of them,
  /// so its project is not asked for.
  private var remoteRosterRoute: (machineKey: String, projectId: String?)? {
    let registered = syncService.routedRemoteMachineChat(sessionId.trimmingCharacters(in: .whitespacesAndNewlines))
    let routedKey = (personalChat ? personalChatMachineKey : chatContext?.machineKey) ?? registered?.machineKey
    guard let routedKey, routedKey != syncService.workspaceMachineKey else { return nil }
    if personalChat || syncService.isCloudFleetKey(routedKey) { return (routedKey, nil) }
    return (routedKey, chatContext?.projectId ?? registered?.projectId)
  }

  /// A chat on another computer opened before any row named it (a link, a
  /// notification, a computer still coming up) takes its row from that
  /// computer's roster when it lists the chat, then opens its stream. Runs
  /// only while the chat has no row, and reads that one computer's roster.
  @MainActor
  private func adoptRemoteRosterRowWhenListed() async {
    guard session == nil, let route = remoteRosterRoute,
          let fleet = syncService.machineFleet else { return }
    let sessionId = sessionId
    for await machines in fleet.$machines.values {
      guard session == nil else { return }
      guard let machine = machines.first(where: { $0.machineKey == route.machineKey }),
            let listed = workRemoteRosterRow(sessionId, on: machine, projectId: route.projectId) else { continue }
      let laneName = listed.project.lanes.first { $0.id == listed.chat.laneId }?.name ?? "Lane"
      var row = listed.chat.asTerminalSessionSummary(laneName: laneName)
      row.laneId = syncService.laneId(
        workRemoteLaneId(machineKey: machine.machineKey, laneId: listed.chat.laneId), ofChat: sessionId
      )
      row.checkoutProjectId = listed.project.projectId
      session = row
      openThreadSubscriptionIfNeeded()
      return
    }
  }

  @MainActor
  private func followRemoteRosterTitle(_ rosterTitle: String?) {
    guard let rosterTitle, !rosterTitle.isEmpty, rosterTitle != remoteRosterTitleSeen else { return }
    remoteRosterTitleSeen = rosterTitle
    if isTerminalSession {
      if session?.title != rosterTitle { session?.title = rosterTitle }
      return
    }
    guard rosterTitle != chatSummary?.title else { return }
    Task { await refreshChatSummaryFromHost() }
  }

  @MainActor
  private func followRemoteRosterLead(_ snapshot: WorkRemoteRosterLeadSnapshot) {
    let resolved = workResolvedRemoteRosterLead(
      knownLead: (session ?? initialSession)?.lead,
      snapshot: snapshot
    )
    if var current = session {
      if current.lead != resolved {
        current.lead = resolved
        session = current
      }
    } else if var initial = initialSession, initial.lead != resolved {
      initial.lead = resolved
      session = initial
    }
  }

  /// The Lead's own status line, for its footer. A saved copy of a sleeping
  /// computer says nothing new, so only a live row counts.
  @MainActor
  private func followRemoteRosterStatusNote(fleetMachines: [MachineFleet.Machine]? = nil) {
    guard var row = session ?? initialSession, row.lead != nil,
          let lookup = syncService.remoteMachineRosterChatLookup(sessionId: sessionId, fleetMachines: fleetMachines),
          !lookup.usesSavedProjects, row.statusNote != lookup.chat.statusNote
    else { return }
    row.statusNote = lookup.chat.statusNote
    session = row
  }

  /// Reads a Lead's child chats again: the ones the list knows, and the ones
  /// its transcript started since the list last built.
  @MainActor
  func refreshLiveLeadChildren(fleetMachines: [MachineFleet.Machine]? = nil) {
    guard (session ?? initialSession)?.lead != nil else {
      // No longer a Lead: these rows would stay as they were and hide newer ones.
      guard !liveLeadChildren.isEmpty else { return }
      liveLeadChildren = [:]
      refreshSubagentSnapshots()
      return
    }
    let known = effectiveChatChildRoster.childrenById
    let ids = Set(known.keys).union(subagentSnapshots.compactMap(workChatInfoChildSessionId))
    var next: [String: TerminalSessionSummary] = [:]
    for id in ids {
      next[id] = liveChildRow(id: id, known: known[id], fleetMachines: fleetMachines)
    }
    guard next != liveLeadChildren else { return }
    liveLeadChildren = next
    refreshSubagentSnapshots()
  }

  /// A child chat's row on its own computer; nil when only a saved copy has it.
  @MainActor
  private func liveChildRow(
    id: String,
    known: TerminalSessionSummary?,
    fleetMachines: [MachineFleet.Machine]?
  ) -> TerminalSessionSummary? {
    // A folder copied with its `.ade` has chats with the same ids: a child on
    // another computer never reads this project's row.
    let isElsewhere = isRemoteOnlyChat || known.map { workParseRemoteLaneId($0.laneId) != nil } == true
    if !isElsewhere, let row = syncService.localSession(id: id) { return row }
    guard let lookup = syncService.remoteMachineRosterChatLookup(sessionId: id, fleetMachines: fleetMachines),
          !lookup.usesSavedProjects
    else { return nil }
    var row = lookup.chat.asTerminalSessionSummary(laneName: known?.laneName ?? "")
    if let known { row.laneId = known.laneId }
    return row
  }

  @MainActor
  func refreshChatSummaryFromHost() async {
    guard !isTerminalSession else { return }
    chatSummaryRefreshGeneration &+= 1
    let refreshGeneration = chatSummaryRefreshGeneration
    // A model change heard before this read is in its answer; one heard
    // while it ran is laid over the answer (`settlingLiveModelChange`).
    let liveModelChangeStampAtStart = syncService.chatLiveModelChanges[sessionId]?.stamp ?? 0
    if chatSummary == nil, let cached = syncService.chatSummaryCache[sessionId] {
      chatSummary = cached
    }

    // Cross-project quick look reads come from the chat_subscribe snapshot +
    // live tail, which the brain serves WITHOUT booting the foreign project.
    // The scoped chat.getSummary command routes through the project scope
    // registry and would spin up that project's runtime just to look.
    // A chat on another machine is the exception: the command goes to that
    // machine (where the chat is live), and without it the composer shows no
    // access mode, or a wrong one. So is a chat of this computer's other
    // checkout of the open project: its composer is live, not a quick look. A
    // Claude chat is the third one: only its summary says whether its cache
    // expired, so without it the Compact first chip never shows.
    // Resting DAEX Cloud chats read exclusively from the account's saved copy
    // and must never send live RPCs (which could wake or fail on a sleeping box).
    guard savedCloudCopyAccountKey == nil else { return }

    let onOtherMachine = isRemoteMachineChat || syncService.isRemoteMachineChat(sessionId: sessionId)
    guard !isReadOnlyQuickLook || onOtherMachine || subagentProvider == "claude" else { return }

    func applySummary(_ raw: AgentChatSessionSummary) {
      guard refreshGeneration == chatSummaryRefreshGeneration else { return }
      refreshTimestamps.hostSummaryWasRead = true
      // A fetch that started before the brain cleared the move still carries it.
      let fetchedSummary = settlingLiveModelChange(
        heardAfter: liveModelChangeStampAtStart,
        over: syncService.withCrossMachineHandoffClearApplied(raw)
      )
      if chatSummary != fetchedSummary {
        chatSummary = fetchedSummary
      }
      syncService.cacheChatSummary(fetchedSummary)
    }

    // On live connected/awake chats, prefer single-RTT `chat.openBundle` to
    // fetch summary + AI status + slash commands together; older brains fall
    // back cleanly to `chat.getSummary`.
    if !personalChat,
       let rawBundledSummary = await syncService.fetchChatOpenBundle(
         sessionId: sessionId,
         laneId: (session ?? initialSession)?.laneId,
         provider: (chatSummary ?? initialChatSummary)?.provider ?? (session ?? initialSession)?.toolType
       ) {
      applySummary(rawBundledSummary)
      return
    }

    if syncService.supportsChatRemoteAction("chat.getSummary", sessionId: sessionId),
       let rawSummary = try? await syncService.fetchChatSummary(sessionId: sessionId) {
      applySummary(rawSummary)
      return
    }

    // The lane listing below goes to the workspace owner; it cannot find a
    // chat that lives on another one.
    guard !personalChat,
          !onOtherMachine,
          !isCrossProject,
          let laneId = (session ?? initialSession)?.laneId,
          !laneId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          syncService.supportsRemoteAction("chat.listSessions"),
          let summaries = try? await syncService.listChatSessions(laneId: laneId),
          let rawFallback = summaries.first(where: { $0.sessionId == sessionId })
    else { return }
    applySummary(rawFallback)
  }

  /// A summary read's answer, with the model change heard while the read ran
  /// laid over it: that change is as new as the answer or newer, and the
  /// per-frame reconcile may have applied it to the summary this answer
  /// replaces. Every change heard up to now then counts as held.
  @MainActor
  func settlingLiveModelChange(
    heardAfter stampAtStart: Int,
    over answer: AgentChatSessionSummary
  ) -> AgentChatSessionSummary {
    var settled = answer
    let change = syncService.chatLiveModelChanges[sessionId]
    if let change, change.stamp > stampAtStart {
      settled.applyModelChange(change)
    }
    appliedLiveModelChangeStamp = max(appliedLiveModelChangeStamp, change?.stamp ?? 0)
    return settled
  }

  /// Re-read this session's row from the phone's local replicated DB. Cheap
  /// (no network) — keeps the @State row current with changeset-synced status
  /// transitions (idle → running → exited) while the view is open.
  @MainActor
  func sessionRowRefreshMinimumInterval() -> TimeInterval {
    let status = normalizedWorkChatSessionStatus(session: session ?? initialSession, summary: chatSummary ?? initialChatSummary)
    if liveTurnActiveHint == true || status == "active" || status == "awaiting-input" {
      return 0.75
    }
    return syncService.prefersReducedSyncLoad ? 8.0 : 4.0
  }

  @MainActor
  func shouldRefreshSessionRowFromLocalStore(now: Date = Date()) -> Bool {
    now.timeIntervalSince(lastSessionRowRefreshAt) >= sessionRowRefreshMinimumInterval()
  }

  @MainActor
  func refreshSessionRowFromLocalStore() async {
    lastSessionRowRefreshAt = Date()
    guard let refreshed = try? await syncService.fetchSession(id: sessionId) else { return }
    if refreshed != session {
      session = refreshed
      refreshLiveLeadChildren()
    }
  }

  /// A Lead's status line, look or role can change inside the idle wait
  /// between row reads, and nothing may change after it.
  @MainActor
  func refreshLeadFieldsFromLocalStore() {
    guard var row = session ?? initialSession, let stored = syncService.localSession(id: sessionId),
          row.lead != nil || stored.lead != nil,
          stored.lead != row.lead || stored.statusNote != row.statusNote
    else { return }
    let leadChanged = stored.lead != row.lead
    row.lead = stored.lead
    row.statusNote = stored.statusNote
    session = row
    if leadChanged { refreshLiveLeadChildren() }
  }

  /// After a chat action: summary, session row and proof artifacts. The
  /// transcript is not refetched — whatever the action changed arrives on the
  /// live stream into the thread engine.
  @MainActor
  func refreshChatStateAfterAction(forceRemote: Bool = true) async {
    if forceRemote, !syncService.prefersReducedSyncLoad {
      await refreshArtifacts(force: true)
    }
    await refreshChatSummaryFromHost()
    if isRemoteOnlyChat {
      if let lookup = syncService.remoteMachineRosterChatLookup(sessionId: sessionId) {
        let snapshot = workRemoteRosterLeadSnapshot(
          rosterLead: lookup.chat.lead,
          fromSavedCloudCopy: lookup.usesSavedProjects
        )
        followRemoteRosterLead(snapshot)
        followRemoteRosterStatusNote()
        refreshLiveLeadChildren()
      }
    } else if let refreshedSession = try? await syncService.fetchSession(id: sessionId), refreshedSession != session {
      session = refreshedSession
      refreshLiveLeadChildren()
    }
  }

  @MainActor
  func cleanupLoadedArtifactContent() {
    artifactLoadScope.end()
    artifactLoadScope = WorkArtifactLoadScope()
    artifactContent.values.forEach { workRemoveLoadedArtifactTempFile($0) }
    artifactContent.removeAll()
    artifactContentURIs.removeAll()
    refreshArtifactContentRenderSignature()
    artifactContentLoadTasks.values.forEach { $0.cancel() }
    artifactContentLoadTasks.removeAll()
  }

  /// Reads one of this chat's artifacts from the machine and project that hold
  /// it: a chat on another machine from that machine, a chat of another
  /// project on this one from that project.
  @MainActor
  func loadThisChatArtifact(_ artifact: ComputerUseArtifactSummary, _ intent: WorkArtifactLoadIntent) async {
    let ownsIt = ownsProofFile(artifact.id)
    if !ownsIt, let owner = syncService.proofOwnerElsewhere(sessionId: sessionId, artifactId: artifact.id) {
      await SyncFleetTaskRoute.$chat.withValue(owner.place) {
        await loadArtifactContent(artifact, intent)
      }
      if case .error = artifactContent[artifact.id],
         await syncService.proofWasDeleted(owner, sessionId: sessionId),
         syncService.proofOwnerElsewhere(sessionId: sessionId, artifactId: artifact.id) == owner {
        searchAgainForProof(artifact.id)
      }
    } else if !ownsIt, !readsProofFromScoutHome, citedProofArtifacts[artifact.id] != nil,
              syncService.chatProofRoute(for: sessionId) != nil,
              syncService.cachedOwnerProofArtifact(sessionId: sessionId, artifactId: artifact.id) == nil {
      // Its computer was removed from this phone. The chat's own computer never
      // had this file, so it is not asked for it.
      searchAgainForProof(artifact.id)
    } else if readsProofFromScoutHome {
      await SyncFleetTaskRoute.$botChat.withValue(sessionId) {
        await loadArtifactContent(artifact, intent)
      }
    } else if let remote = syncService.remoteMachineChat(sessionId: sessionId) {
      await SyncFleetTaskRoute.$chat.withValue(remote) {
        await loadArtifactContent(artifact, intent)
      }
    } else if let projectId = chatContext?.projectId ?? syncService.chatProofRoute(for: sessionId)?.plainProjectId {
      await SyncFleetTaskRoute.$project.withValue(projectId) {
        await loadArtifactContent(artifact, intent)
      }
    } else {
      await loadArtifactContent(artifact, intent)
    }
  }

  /// The chat's own list has this proof, and its computer has the file.
  private func ownsProofFile(_ artifactId: String) -> Bool {
    artifacts.contains { $0.id == artifactId && $0.fileIsGone != true }
  }

  /// Shows the copy of a proof that another computer has.
  @MainActor
  private func citeProofElsewhere(_ owner: WorkProofOwner) {
    let id = owner.artifact.id
    // The Proof sheet can have asked the chat's own computer, which has only
    // the record: that read, or its error, is not this copy's.
    if citedProofArtifacts[id] == nil {
      artifactContentLoadTasks.removeValue(forKey: id)?.cancel()
      if case .error = artifactContent[id] { removeArtifactContent(for: id) }
    }
    citedProofArtifacts[id] = owner.artifact
  }

  /// The computer that held a cited proof has it no more: its card starts over.
  @MainActor
  private func searchAgainForProof(_ artifactId: String) {
    WorkProofOwners.shared.forget(artifactId)
    citedProofArtifacts.removeValue(forKey: artifactId)
    workRemoveLoadedArtifactTempFile(artifactContent[artifactId])
    removeArtifactContent(for: artifactId)
    proofRetryGeneration &+= 1
  }

  /// A scout's chat: its proof is on the scout's home.
  var readsProofFromScoutHome: Bool { syncService.botChatId(for: sessionId) != nil }

  /// Handles ownership transitions (cloud computer handoff, project/machine
  /// re-routing, or initial owner resolution) so stale artifacts and media from
  /// a previous owner never bleed into the new owner.
  @MainActor
  func handleProofOwnerChange(from oldOwner: WorkChatProofOwnerKey?, to newOwner: WorkChatProofOwnerKey?) {
    guard oldOwner != newOwner else { return }
    cleanupLoadedArtifactContent()
    missingProofErrors.removeAll()
    refreshTimestamps.seenFrameProofIds.removeAll()
    refreshTimestamps.proofIdsNotFound.removeAll()
    lastArtifactRefreshAt = .distantPast
    artifactRefreshError = nil
    if let newOwner, let cached = WorkChatProofMetadataCache.shared.cachedEntry(for: newOwner) {
      artifacts = cached.artifacts
      citedProofArtifacts = cached.citedById
    } else {
      artifacts = []
      citedProofArtifacts = [:]
    }
    proofRetryGeneration &+= 1
  }

  /// Triggered on mount and whenever connectivity, proof list capability,
  /// cloud rest state, or chat ownership changes.
  @MainActor
  func handleProofRefreshTrigger() async {
    guard !personalChat else { return }
    let key = proofRefreshKey
    let isSubsequentChange = refreshTimestamps.lastProofRefreshKey != nil
      && refreshTimestamps.lastProofRefreshKey != key
    refreshTimestamps.lastProofRefreshKey = key

    if isSubsequentChange, isLiveAndReachable, syncInputs.supportsProofList {
      if !missingProofErrors.isEmpty {
        missingProofErrors.removeAll()
      }
      proofRetryGeneration &+= 1
    }

    await refreshArtifacts(force: isSubsequentChange)
  }

  /// Another computer connected: it may hold a cited proof that nobody had, or
  /// one whose file did not load while that computer was away.
  @MainActor
  func handleProofPeerConnected() {
    guard !personalChat else { return }
    let failed = artifactContent.filter { id, content in
      guard case .error = content else { return false }
      return syncService.proofOwnerElsewhere(sessionId: sessionId, artifactId: id) != nil
    }.map(\.key)
    guard !failed.isEmpty || !refreshTimestamps.proofIdsNotFound.isEmpty else { return }
    for id in failed { removeArtifactContent(for: id) }
    for id in refreshTimestamps.proofIdsNotFound { missingProofErrors.removeValue(forKey: id) }
    refreshTimestamps.proofIdsNotFound.removeAll()
    proofRetryGeneration &+= 1
  }

  /// Opening the Proof sheet refreshes if an earlier attempt failed or if the
  /// owner-scoped cache has no authoritative list yet (or is stale).
  @MainActor
  func handleProofDrawerPresented(_ presented: Bool) {
    guard presented, !personalChat else { return }
    let needsForced = artifactRefreshError != nil || (hasProofCitations && artifacts.isEmpty)
      || (currentProofOwnerKey.map { !WorkChatProofMetadataCache.shared.hasAuthoritativeList(for: $0) } ?? true)
    Task { await refreshArtifacts(force: needsForced) }
  }

  private func proofHostDisplayName() -> String {
    let trimmed = syncInputs.chatMachineName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return trimmed.isEmpty ? "this computer" : trimmed
  }

  private func proofUnavailableMessage() -> String {
    "Can’t reach \(proofHostDisplayName()) right now."
  }

  private func proofUnsupportedMessage() -> String {
    "Update \(Brand.name) on \(proofHostDisplayName()) to load proof."
  }

  /// A citation names proof this chat's list does not hold (for example,
  /// cross-chat proof in the same project, or proof older than the chat's list
  /// page). Resolves from the owner-scoped cross-chat cache first, then
  /// coalesces on the chat's authoritative list if needed, and finally asks
  /// the owning machine by id — never relying on the local SQLite replica.
  @MainActor
  func resolveMissingProof(_ artifactId: String) async {
    guard !personalChat else { return }
    let trimmedId = artifactId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty else { return }
    if ownsProofFile(trimmedId) || citedProofArtifacts[trimmedId] != nil {
      missingProofErrors.removeValue(forKey: trimmedId)
      return
    }
    guard let requestRoute = syncService.chatProofRoute(for: sessionId) else {
      if savedCloudCopyAccountKey == nil, !syncInputs.hostIsConnecting {
        missingProofErrors[trimmedId] = proofUnavailableMessage()
      }
      return
    }
    let requestOwnerKey = requestRoute.ownerKey

    // Fast path: another chat under the same (machine, ownerScope) already
    // loaded this artifact metadata — resolve with zero network RTT.
    if let cached = syncService.cachedOwnerProofArtifact(sessionId: sessionId, artifactId: trimmedId) {
      guard currentProofOwnerKey == requestOwnerKey else { return }
      missingProofErrors.removeValue(forKey: trimmedId)
      if !ownsProofFile(trimmedId) {
        WorkChatProofMetadataCache.shared.storeCitedArtifact(cached, for: requestOwnerKey)
        citedProofArtifacts[trimmedId] = cached
      }
      return
    }

    // Another computer is known to hold it: nobody is asked.
    if let owner = syncService.proofOwnerElsewhere(sessionId: sessionId, artifactId: trimmedId) {
      missingProofErrors.removeValue(forKey: trimmedId)
      citeProofElsewhere(owner)
      return
    }

    // Every visible citation awaits the shared request. Scrolling one row off
    // screen must not cancel delivery to a second row citing the same id.
    missingProofErrors.removeValue(forKey: trimmedId)

    let cache = WorkChatProofMetadataCache.shared
    if artifactRefreshError != nil || !cache.hasAuthoritativeList(for: requestOwnerKey)
      || cache.hasInFlightList(for: requestOwnerKey) {
      // A reader joins the current list. Only a later change or explicit
      // reload requires a second trip to the host.
      let join = cache.hasInFlightList(for: requestOwnerKey)
      await refreshArtifacts(force: !join)
      guard !Task.isCancelled, currentProofOwnerKey == requestOwnerKey else { return }
      // A change can queue a trailing read after this card joined the first
      // one. Give that read a chance to satisfy every newly cited id.
      if !ownsProofFile(trimmedId), cache.hasInFlightList(for: requestOwnerKey) {
        await refreshArtifacts(force: false)
        guard !Task.isCancelled, currentProofOwnerKey == requestOwnerKey else { return }
      }
      if ownsProofFile(trimmedId) {
        missingProofErrors.removeValue(forKey: trimmedId)
        return
      }
      // Avoid fanning out a timed-out list into one more timeout per image.
      if let artifactRefreshError {
        await findProofElsewhere(trimmedId, ownAnswer: .failed(artifactRefreshError), requestOwnerKey: requestOwnerKey)
        return
      }
      if let cached = syncService.cachedOwnerProofArtifact(sessionId: sessionId, artifactId: trimmedId) {
        missingProofErrors.removeValue(forKey: trimmedId)
        WorkChatProofMetadataCache.shared.storeCitedArtifact(cached, for: requestOwnerKey)
        citedProofArtifacts[trimmedId] = cached
        return
      }
    }

    do {
      let outcome = try await syncService.fetchChatProofArtifact(
        sessionId: sessionId,
        artifactId: trimmedId
      )
      guard currentProofOwnerKey == requestOwnerKey else {
        return
      }
      switch outcome {
      case .found(let found):
        missingProofErrors.removeValue(forKey: trimmedId)
        if !ownsProofFile(trimmedId) {
          citedProofArtifacts[trimmedId] = found
        }
      case .notFound:
        // Authoritatively absent on the owning machine: allow a future re-ask
        // if the citation reappears after new proof is filed, and do not flag
        // a transport retry error.
        missingProofErrors.removeValue(forKey: trimmedId)
        await findProofElsewhere(trimmedId, ownAnswer: .absent, requestOwnerKey: requestOwnerKey)
      case .unsupported:
        await findProofElsewhere(trimmedId, ownAnswer: .failed(proofUnsupportedMessage()), requestOwnerKey: requestOwnerKey)
      case .unavailable:
        let shows = savedCloudCopyAccountKey == nil && !syncInputs.hostIsConnecting
        await findProofElsewhere(
          trimmedId,
          ownAnswer: .failed(shows ? proofUnavailableMessage() : nil),
          requestOwnerKey: requestOwnerKey
        )
      }
    } catch is CancellationError {
      return
    } catch {
      guard currentProofOwnerKey == requestOwnerKey else { return }
      await findProofElsewhere(trimmedId, ownAnswer: .failed(error.localizedDescription), requestOwnerKey: requestOwnerKey)
    }
  }

  /// What the chat's own computer said of a cited proof.
  private enum OwnProofAnswer {
    case absent
    /// No answer, and what the card says of it.
    case failed(String?)
  }

  /// The chat's own computer did not give the proof: the other connected
  /// computers with a copy of the project are asked, its helpers' first.
  @MainActor
  private func findProofElsewhere(
    _ artifactId: String,
    ownAnswer: OwnProofAnswer,
    requestOwnerKey: WorkChatProofOwnerKey
  ) async {
    // A scout's proof is only on its home.
    if readsProofFromScoutHome {
      if case .failed(let message) = ownAnswer { missingProofErrors[artifactId] = message }
      return
    }
    var ownFailed = false
    if case .failed = ownAnswer { ownFailed = true }
    // Before the search: a computer that connects during it starts it again.
    refreshTimestamps.proofIdsNotFound.insert(artifactId)
    guard let answer = try? await syncService.findProofElsewhere(
      sessionId: sessionId,
      artifactId: artifactId,
      ownFailed: ownFailed
    ), !Task.isCancelled, currentProofOwnerKey == requestOwnerKey else { return }
    if let owner = answer.owner {
      missingProofErrors.removeValue(forKey: artifactId)
      refreshTimestamps.proofIdsNotFound.remove(artifactId)
      if !ownsProofFile(artifactId) { citeProofElsewhere(owner) }
      return
    }
    switch ownAnswer {
    case .absent:
      missingProofErrors[artifactId] = answer.message ?? "None of your connected computers has this proof."
    case .failed(let message):
      let sentences = [message, answer.message].compactMap { $0 }
      missingProofErrors[artifactId] = sentences.isEmpty ? nil : sentences.joined(separator: " ")
    }
  }

  @MainActor
  func refreshArtifacts(force: Bool, userInitiated: Bool = false) async {
    // Personal chats file no proof of their own.
    guard !personalChat else { return }
    if let currentSession = session ?? initialSession, !isChatSession(currentSession) {
      return
    }
    guard let requestRoute = syncService.chatProofRoute(for: sessionId) else {
      if userInitiated, savedCloudCopyAccountKey == nil {
        artifactRefreshError = proofUnavailableMessage()
      }
      return
    }
    let requestOwnerKey = requestRoute.ownerKey

    // Never wake a resting/deleted DAEX Cloud computer or flash a network
    // failure banner while reading its saved cloud copy.
    if !requestRoute.isBot, savedCloudCopyAccountKey != nil {
      if artifactRefreshError != nil { artifactRefreshError = nil }
      return
    }

    let now = Date()
    let minimumRefreshInterval: TimeInterval = syncService.prefersReducedSyncLoad ? 15.0 : 4.0
    let cache = WorkChatProofMetadataCache.shared
    if !force && !cache.hasInFlightList(for: requestOwnerKey) {
      if cache.isFresh(for: requestOwnerKey, maxAge: minimumRefreshInterval, now: now) {
        if let entry = cache.cachedEntry(for: requestOwnerKey) {
          applyLoadedArtifacts(entry.artifacts, ownerKey: requestOwnerKey, clearError: true)
        }
        return
      }
      if now.timeIntervalSince(lastArtifactRefreshAt) < minimumRefreshInterval {
        return
      }
    }

    refreshTimestamps.activeArtifactRefreshCount += 1
    refreshTimestamps.isReadingArtifacts = true
    lastArtifactRefreshAt = now
    let showsRead = Task { @MainActor in
      if userInitiated {
        artifactRefreshInFlight = true
      } else {
        try? await Task.sleep(for: .milliseconds(250))
        if !Task.isCancelled { artifactRefreshInFlight = true }
      }
    }
    defer {
      showsRead.cancel()
      refreshTimestamps.activeArtifactRefreshCount = max(0, refreshTimestamps.activeArtifactRefreshCount - 1)
      if refreshTimestamps.activeArtifactRefreshCount == 0 {
        refreshTimestamps.isReadingArtifacts = false
        if artifactRefreshInFlight { artifactRefreshInFlight = false }
      }
    }

    do {
      let outcome = try await syncService.fetchChatProofArtifacts(
        sessionId: sessionId,
        force: force,
        maxCacheAge: force ? 0 : minimumRefreshInterval
      )
      guard currentProofOwnerKey == requestOwnerKey else { return }
      switch outcome {
      case .loaded(let refreshed):
        applyLoadedArtifacts(refreshed, ownerKey: requestOwnerKey, clearError: true)
      case .unsupported:
        // Do not overwrite cached proof or mark an authoritative empty list.
        artifactRefreshError = proofUnsupportedMessage()
      case .unavailable:
        if userInitiated || (artifacts.isEmpty && !syncInputs.hostIsConnecting && savedCloudCopyAccountKey == nil) {
          artifactRefreshError = proofUnavailableMessage()
        }
      }
    } catch is CancellationError {
      return
    } catch {
      guard currentProofOwnerKey == requestOwnerKey else { return }
      // Preserve existing cached artifacts while surfacing the Retry card.
      artifactRefreshError = error.localizedDescription
    }
  }

  @MainActor
  private func applyLoadedArtifacts(
    _ refreshed: [ComputerUseArtifactSummary],
    ownerKey: WorkChatProofOwnerKey,
    clearError: Bool
  ) {
    let previous = Dictionary(artifacts.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    let previousCited = citedProofArtifacts
    let refreshedIds = Set(refreshed.map(\.id))

    // Sync cross-chat refs from the owner cache and promote any previously
    // cited proof that now appears in this chat's own authoritative list.
    var mergedCited = WorkChatProofMetadataCache.shared.cachedEntry(for: ownerKey)?.citedById ?? previousCited
    // Proof on another computer is not in the chat's own cache.
    for (id, artifact) in previousCited where mergedCited[id] == nil
      && syncService.proofOwnerElsewhere(sessionId: sessionId, artifactId: id)?.artifact == artifact {
      mergedCited[id] = artifact
    }
    for artifact in refreshed where artifact.fileIsGone != true {
      mergedCited.removeValue(forKey: artifact.id)
      missingProofErrors.removeValue(forKey: artifact.id)
    }
    if citedProofArtifacts != mergedCited {
      citedProofArtifacts = mergedCited
    }

    // Cited proof found outside the list keeps its loaded media too.
    let validArtifactIds = refreshedIds.union(citedProofArtifacts.keys)

    for (artifactId, content) in artifactContent where !validArtifactIds.contains(artifactId) {
      workRemoveLoadedArtifactTempFile(content)
    }
    if artifactContent.keys.contains(where: { !validArtifactIds.contains($0) }) {
      artifactContent = artifactContent.filter { validArtifactIds.contains($0.key) }
    }
    if artifactContentURIs.keys.contains(where: { !validArtifactIds.contains($0) }) {
      artifactContentURIs = artifactContentURIs.filter { validArtifactIds.contains($0.key) }
    }
    refreshArtifactContentRenderSignature()
    for (id, entry) in artifactContentLoadTasks where !validArtifactIds.contains(id) {
      entry.cancel()
      artifactContentLoadTasks.removeValue(forKey: id)
    }

    for artifact in refreshed + mergedCited.values {
      let prior = previous[artifact.id] ?? previousCited[artifact.id]
      let priorURI = prior?.uri
        ?? artifactContentURIs[artifact.id]
        ?? artifactContentLoadTasks[artifact.id]?.uri
      guard let priorURI, priorURI != artifact.uri || (prior != nil && prior?.createdAt != artifact.createdAt) else { continue }
      artifactContentLoadTasks.removeValue(forKey: artifact.id)?.cancel()
      workRemoveLoadedArtifactTempFile(artifactContent[artifact.id])
      removeArtifactContent(for: artifact.id)
    }

    if artifacts != refreshed {
      setArtifacts(refreshed)
    }
    if clearError, artifactRefreshError != nil {
      artifactRefreshError = nil
    }
  }

  @MainActor
  func sendInitialOpeningPromptIfNeeded() async {
    let prompt = trimmedInitialOpeningPrompt
    guard !prompt.isEmpty else { return }
    guard !sending else { return }
    let promptKey = "\(sessionId)|\(prompt)"
    guard handledOpeningPromptKey != promptKey else { return }
    if initialOpeningPromptDispatchHandled {
      handledOpeningPromptKey = promptKey
      return
    }
    if transcript.contains(where: { envelope in
      if case .userMessage(let text, _, _, _, _, _) = envelope.event {
        return text.trimmingCharacters(in: .whitespacesAndNewlines) == prompt
      }
      return false
    }) {
      handledOpeningPromptKey = promptKey
      return
    }
    copySubmittedWorkPromptToPasteboard(prompt)
    handledOpeningPromptKey = promptKey

    let echo: WorkLocalEchoMessage
    if let existingEcho = localEchoMessages.first(where: {
      $0.text.trimmingCharacters(in: .whitespacesAndNewlines) == prompt
    }) {
      echo = existingEcho
    } else {
      let useSteer = shouldSteerActiveTurn
      let nextEcho = WorkLocalEchoMessage(
        text: prompt,
        timestamp: workDateFormatter.string(from: Date()),
        deliveryState: (sendWillQueueChatMessage || useSteer) ? "queued" : "sending"
      )
      localEchoMessages.append(nextEcho)
      syncThreadOverlays()
      echo = nextEcho
    }
    let useSteer = shouldSteerActiveTurn
    updateLocalEchoDeliveryState(echoId: echo.id, deliveryState: (sendWillQueueChatMessage || useSteer) ? "queued" : "sending")
    do {
      let delivery: SyncChatMessageDelivery
      // No `dispatchMode` on either steer: a launch prompt has no composer
      // behind it, so there is no chosen active-turn mode to carry. Landing on
      // an already-busy session stages it, which is the conservative reading of
      // "run this next" and matches what the desktop launcher does.
      if useSteer {
        delivery = try await syncService.steerChatSession(sessionId: sessionId, text: prompt)
      } else {
        do {
          delivery = try await syncService.sendChatMessage(sessionId: sessionId, text: prompt, clientSendId: echo.id)
        } catch where workChatErrorIndicatesActiveTurn(error) {
          updateLocalEchoDeliveryState(echoId: echo.id, deliveryState: "queued")
          delivery = try await syncService.steerChatSession(sessionId: sessionId, text: prompt)
        }
      }
      switch delivery {
      case .queued(let steerId):
        updateLocalEchoDeliveryState(echoId: echo.id, deliveryState: "queued")
        if let steerId {
          upsertOptimisticPendingSteer(id: steerId, text: prompt, timestamp: echo.timestamp)
        }
      case .sent:
        updateLocalEchoDeliveryState(echoId: echo.id, deliveryState: nil)
        await refreshChatStateAfterAction(forceRemote: true)
        reconcileLocalEchoMessages()
      case .dropped:
        // Opening prompt steered into a full queue; the host dropped it. Remove
        // the optimistic echo and surface the queue-full notice instead of
        // leaving it as if delivered.
        ADEHaptics.error()
        localEchoMessages.removeAll { $0.id == echo.id }
        errorMessage = "Message not sent — the queue is full. Wait for the current turn to finish, then resend."
        return
      case .heldByServer:
        // ADE Cloud holds it: the thread draws the held message as the one copy.
        localEchoMessages.removeAll { $0.id == echo.id }
      }
      errorMessage = nil
      // The opener a person typed on the new-chat screen counts like a composer send.
      noteAdProofSent(echo.id)
    } catch {
      ADEHaptics.error()
      localEchoMessages.removeAll { $0.id == echo.id }
      composerDraftRestore = WorkChatComposerDraftRestore(text: prompt)
      errorMessage = error.localizedDescription
    }
  }

  @MainActor
  func stageInitialOpeningPromptEchoIfNeeded() {
    let prompt = trimmedInitialOpeningPrompt
    guard !prompt.isEmpty else { return }
    let promptKey = "\(sessionId)|\(prompt)"
    guard stagedOpeningPromptKey != promptKey else { return }
    stagedOpeningPromptKey = promptKey
    let useSteer = shouldSteerActiveTurn
    let deliveryState = initialOpeningPromptDispatchHandled
      ? initialOpeningDeliveryState
      : ((sendWillQueueChatMessage || useSteer) ? "queued" : "sending")
    localEchoMessages.append(WorkLocalEchoMessage(
      text: prompt,
      timestamp: workDateFormatter.string(from: Date()),
      deliveryState: deliveryState,
      attachments: initialOpeningAttachments.isEmpty ? nil : initialOpeningAttachments
    ))
    syncThreadOverlays()
  }

  @MainActor
  func upsertOptimisticPendingSteer(
    id: String,
    text: String,
    timestamp: String,
    attachments: [AgentChatFileRef]? = nil
  ) {
    let turnId = latestActiveTurnId(from: transcript)
    let model = WorkPendingSteerModel(id: id, text: text, attachments: attachments, turnId: turnId, timestamp: timestamp)
    if let index = optimisticPendingSteers.firstIndex(where: { $0.id == id }) {
      optimisticPendingSteers[index] = model
    } else {
      optimisticPendingSteers.append(model)
    }
    syncThreadOverlays()
  }

  @MainActor
  func reconcileOptimisticPendingSteers(with transcript: [WorkChatEnvelope]) {
    guard !optimisticPendingSteers.isEmpty else { return }
    // The engine already folded the canonical pending queue for this frame.
    let pendingIds = Set(
      (threadModel?.frame?.snapshot.pendingSteers ?? derivePendingWorkSteers(from: transcript)).map(\.id)
    )
    optimisticPendingSteers.removeAll { steer in
      transcriptContainsResolvedSteer(transcript, steer: steer) || pendingIds.contains(steer.id)
    }
  }

  /// Belt for the case where the host flushed queued steers at turn end
  /// (`deliverNextQueuedSteer`) but the graduation events never reached the
  /// phone, leaving optimistic steers stuck as "Sends after turn" forever.
  /// After an authoritative refresh from a reachable host, any optimistic steer
  /// the host no longer lists as pending has been delivered (or cancelled) — the
  /// steer id is the host-assigned id, so absence is definitive. We never drop
  /// while the host is unreachable or the refresh came back empty.
  ///
  /// The authoritative refresh is a fresh host snapshot into the engine: once
  /// a host-origin frame newer than the request lands, any optimistic steer the
  /// host no longer lists as pending has been delivered or cancelled.
  @MainActor
  func reconcileOptimisticSteersAfterTurnEnd() async {
    guard !optimisticPendingSteers.isEmpty, isLiveAndReachable, let threadModel else { return }
    let requestedAfterRevision = threadModel.frame?.revision ?? 0
    threadModel.retry()
    for _ in 0..<40 {
      try? await Task.sleep(nanoseconds: 200_000_000)
      guard !Task.isCancelled else { return }
      if let frame = threadModel.frame,
         frame.revision > requestedAfterRevision,
         frame.cacheOrigin == .host || frame.cacheOrigin == .mixed {
        break
      }
    }
    guard isLiveAndReachable, !transcript.isEmpty else { return }
    let canonicalPendingIds = Set(derivePendingWorkSteers(from: transcript).map(\.id))
    optimisticPendingSteers.removeAll { !canonicalPendingIds.contains($0.id) }
  }

  @MainActor
  func reconcileLocalEchoMessages() {
    let next = workLocalEchoesRetiredByTranscript(localEchoMessages, transcript: transcript)
    guard next.count != localEchoMessages.count else { return }
    localEchoMessages = next
  }

  @MainActor
  func refreshChatInfoSnapshots() {
    chatInfoTranscriptShape = workChatInfoTranscriptShape(transcript)
    refreshSubagentSnapshots()
    refreshScheduledWorkSnapshots()
  }

  @MainActor
  func refreshSubagentSnapshots() {
    let local = buildWorkSubagentSnapshots(from: transcript)
    let roster = effectiveChatChildRoster.withLiveRows(liveLeadChildren)
    let next = workChatInfoSubagentsWithChildChats(
      mergeWorkSubagentSnapshots(local: local, remote: remoteSubagentSnapshots),
      roster: roster,
      // The live summary cache first: the roster is the list's copy, and the
      // list stops rebuilding while a chat covers it on a phone.
      summary: { id in syncService.chatSummaryCache[id] ?? roster.summaries[id] },
      // A child on another computer has no summary here until it is opened.
      rosterModel: { id in syncService.remoteMachineRosterChatLookup(sessionId: id)?.chat.model }
    )
    .map(markingWaitingSubagents(workWaitingSubagentKeys(
      from: transcript,
      hostPendingInputItemId: hostPendingInputItemId
    )))
    if next != subagentSnapshots {
      subagentSnapshots = next
      subagentSnapshotsRenderSignature = workSubagentSnapshotsRenderSignature(next)
    }
  }

  /// An in-thread subagent with an open card in this chat reads "Needs you",
  /// like a waiting child chat.
  private func markingWaitingSubagents(_ keys: Set<String>) -> (WorkSubagentSnapshot) -> WorkSubagentSnapshot {
    { snapshot in
      guard !keys.isEmpty, keys.contains(snapshot.agentId ?? snapshot.taskId) || keys.contains(snapshot.taskId) else {
        return snapshot
      }
      var next = snapshot
      next.needsInput = true
      next.hasOpenCard = true
      return next
    }
  }

  /// Tracked terminals have no chat summary or transcript. Read the owning host on
  /// entry and when Chat Info opens, without polling or adding a terminal control.
  @MainActor
  private func refreshCliScheduledWork() async {
    guard (session ?? initialSession).map(terminalIsAgentCli) == true, hostReachable,
          syncService.canInvokeChatRemoteAction("chat.listScheduledWork", sessionId: sessionId) else { return }
    cliScheduleRevision += 1
    let revision = cliScheduleRevision
    do {
      let items = try await syncService.listScheduledWork(sessionId: sessionId)
      guard !Task.isCancelled, revision == cliScheduleRevision else { return }
      let next = mergeManagedWorkScheduledWorkSnapshots(local: [], managedWork: items)
      if next != scheduledWorkSnapshots { scheduledWorkSnapshots = next }
    } catch {
      if !Task.isCancelled, revision == cliScheduleRevision, chatInfoPresented || duoPaneOpen {
        errorMessage = error.localizedDescription
      }
    }
  }

  @MainActor
  func refreshScheduledWorkSnapshots() {
    guard !isTerminalSession else { return }
    let managedWork = chatSummary?.scheduledWork
      ?? lastKnownChatSummary?.scheduledWork
      ?? initialChatSummary?.scheduledWork
    let next = mergeManagedWorkScheduledWorkSnapshots(
      local: buildWorkScheduledWorkSnapshots(from: transcript),
      managedWork: managedWork
    )
    if next != scheduledWorkSnapshots {
      scheduledWorkSnapshots = next
      scheduledWorkSnapshotsRenderSignature = workScheduledWorkSnapshotsRenderSignature(next)
    }
  }

  @MainActor
  func applyScheduledWorkCancellationResult(_ result: AgentChatCancelScheduledWorkResult) {
    guard var summary = chatSummary ?? lastKnownChatSummary ?? initialChatSummary else { return }
    var managedWork = summary.scheduledWork ?? []
    if let index = managedWork.firstIndex(where: { $0.id == result.schedule.id }) {
      managedWork[index] = result.schedule
    } else {
      managedWork.append(result.schedule)
    }
    summary.scheduledWork = managedWork
    chatSummary = summary
    lastKnownChatSummary = summary
    refreshScheduledWorkSnapshots()
  }

  @MainActor
  func refreshRemoteSubagentSnapshots() async {
    guard subagentCapability.canList,
          !remoteSubagentRefreshInFlight
    else { return }
    remoteSubagentRefreshInFlight = true
    defer { remoteSubagentRefreshInFlight = false }
    do {
      let remote = try await syncService.fetchSubagents(sessionId: sessionId)
      let snapshots = remote.map(workSubagentSnapshot(from:))
      if snapshots != remoteSubagentSnapshots {
        remoteSubagentSnapshots = snapshots
        refreshSubagentSnapshots()
      }
    } catch {
      // Drawer hydration is opportunistic; the local transcript-derived roster
      // stays usable when an older desktop build lacks chat.listSubagents.
    }
  }

  /// Present the unified Chat Info sheet (subagents, background, schedule),
  /// derived from the engine's current transcript plus the host's roster.
  @MainActor
  func prepareChatInfoPresentation() async {
    refreshChatInfoSnapshots()
    chatInfoPresented = true
    await refreshRemoteSubagentSnapshots()
  }



  /// Tapping an in-thread subagent expands its card, and nothing more.
  ///
  /// A subagent that runs INSIDE a main thread (a Claude/Codex native Task) is
  /// not a chat: it has no composer, no lane and no life of its own, and its
  /// transcript is the parent's work seen from one level down. Opening it on a
  /// phone replaced the thread the user was reading with a read-only copy they
  /// had to back out of, while the card beside it already carried the label,
  /// model, status, latest summary and final result — everything a phone can
  /// act on. So the card is all there is now, and the drill-in and its
  /// per-second transcript polling are gone.
  ///
  /// A spawned child CHAT (`chat:<id>`) is different: it is a full chat, and
  /// a nested one is listed nowhere but here. Tapping it opens it.
  @MainActor
  func handleSubagentSelection(_ snapshot: WorkSubagentSnapshot) async {
    if openChildChat(of: snapshot) { return }
    toggleExpandedSubagentDetail(snapshot.taskId)
  }

  /// Opens the thread a Lead's footer names, or Chat Info on it when there is
  /// no lane to route by.
  @MainActor
  func openLeadThread(_ snapshot: WorkSubagentSnapshot) {
    if openChildChat(of: snapshot) { return }
    Task { await openSubagentDetail(snapshot) }
  }

  /// Opens the child chat a snapshot stands for; false when it is not a chat
  /// or there is no lane to route by.
  @MainActor
  private func openChildChat(of snapshot: WorkSubagentSnapshot) -> Bool {
    guard let childId = workChatInfoRosterChildId(snapshot, roster: effectiveChatChildRoster)
      ?? workChatInfoChildSessionId(snapshot)
    else { return false }
    return openChildChat(childId)
  }

  @MainActor
  private func openWaitingSession(_ childId: String) {
    if !openChildChat(childId) {
      errorMessage = "This session isn’t listed on this phone yet. Try again in a moment."
    }
  }

  /// Opens a child chat the way `openParentSession()` opens the parent: one
  /// navigation request the Work root resolves. The lane id comes from the
  /// child's own Work row, so a child on another machine carries that
  /// machine's namespaced lane id and the root opens it through that machine.
  /// Without a row, a child opens when both chats are on this machine, or when
  /// the CTO tab's chat is on another machine whose roster lists the child.
  /// Otherwise there is no lane to route by, and false is returned so the row
  /// just expands rather than opening on the wrong machine.
  @MainActor
  func openChildChat(_ childId: String) -> Bool {
    let laneId: String?
    if let rowLaneId = effectiveChatChildRoster.childrenById[childId]?.laneId {
      laneId = rowLaneId
    } else if let location = syncService.relatedChatLocation(childId, of: sessionId) {
      laneId = syncService.navigationLaneId(of: location)
    } else if !isRemoteMachineChat,
              syncService.remoteMachineChat(sessionId: sessionId) == nil,
              syncService.remoteMachineChat(sessionId: childId) == nil {
      laneId = nil
    } else {
      return false
    }
    requestWorkNavigation(WorkSessionNavigationRequest(sessionId: childId, laneId: laneId))
    return true
  }

  /// Opens a chat the CTO started on another machine or ADE Cloud (its
  /// "Started a new task … on <machine>" row). A chat the Work list holds for
  /// another machine opens through that machine's namespaced lane id. When
  /// this chat is itself on another machine, the child may be on the one the
  /// phone is workspace on, so its plain lane id goes to the Work root, which
  /// says so if the chat is not there. Otherwise the phone cannot tell where
  /// the chat runs: nothing opens rather than the wrong machine, and the chat
  /// says the child is not listed yet.
  @MainActor
  func openRemoteSpawnedChat(_ spawn: CtoRemoteSpawn) {
    guard let childId = spawn.sessionId else { return }
    let laneId: String?
    if let remote = syncService.remoteMachineChat(sessionId: childId) {
      // An ADE Cloud launch result names no lane; the machine's roster does.
      // Without a namespaced lane the Work tab opens the chat on the workspace
      // machine, so a chat whose lane is still unknown does not open.
      guard let lane = spawn.laneId ?? syncService.remoteMachineRosterChat(sessionId: childId)?.laneId else {
        errorMessage = remoteSpawnNotListedMessage(spawn)
        return
      }
      laneId = syncService.laneId(workRemoteLaneId(machineKey: remote.machineKey, laneId: lane), ofChat: childId)
    } else if isRemoteMachineChat || registeredRemoteMachineKey != nil {
      laneId = spawn.laneId
    } else {
      errorMessage = remoteSpawnNotListedMessage(spawn)
      return
    }
    requestWorkNavigation(WorkSessionNavigationRequest(sessionId: childId, laneId: laneId))
  }

  /// Chat Info, opened on one subagent with its detail (result, last activity) expanded.
  @MainActor
  func openSubagentDetail(_ snapshot: WorkSubagentSnapshot) async {
    expandedSubagentDetailIds.insert(snapshot.taskId)
    await prepareChatInfoPresentation()
  }

  /// A child chat's current title: its Work row, else another machine's roster.
  @MainActor
  func childChatTitle(_ childId: String) -> String? {
    let title = effectiveChatChildRoster.childrenById[childId]?.title
      ?? syncService.remoteMachineRosterChat(sessionId: childId)?.title
    let trimmed = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return trimmed.isEmpty ? nil : trimmed
  }

  private func remoteSpawnNotListedMessage(_ spawn: CtoRemoteSpawn) -> String {
    "The chat on \(spawn.machineName) is not in this phone's list yet. Try again in a moment."
  }

  @MainActor
  private func requestWorkNavigation(_ request: WorkSessionNavigationRequest) {
    if chatInfoPresented {
      // The sheet goes first: the request replaces this chat, and a sheet
      // still up over it would be torn down mid-presentation.
      closeChatInfoThen { syncService.requestedWorkSessionNavigation = request }
    } else {
      syncService.requestedWorkSessionNavigation = request
    }
  }

  /// Dismisses Chat Info, then runs `action` once the sheet's dismissal has
  /// finished: presenting or navigating while it is still animating out tears
  /// it down mid-transition.
  @MainActor
  func closeChatInfoThen(_ action: @escaping @MainActor () -> Void) {
    chatInfoPresented = false
    Task { @MainActor in
      try? await Task.sleep(for: .milliseconds(350))
      action()
    }
  }

  @MainActor
  func toggleExpandedSubagentDetail(_ taskId: String) {
    if expandedSubagentDetailIds.contains(taskId) {
      expandedSubagentDetailIds.remove(taskId)
    } else {
      expandedSubagentDetailIds.insert(taskId)
    }
  }

  @MainActor
  func updateLocalEchoDeliveryState(echoId: String, deliveryState: String?) {
    guard let index = localEchoMessages.firstIndex(where: { $0.id == echoId }) else { return }
    localEchoMessages[index].deliveryState = deliveryState
  }

  @MainActor
  func updateLocalEchoAttachments(echoId: String, attachments: [AgentChatFileRef]?) {
    guard let index = localEchoMessages.firstIndex(where: { $0.id == echoId }) else { return }
    guard localEchoMessages[index].attachments != attachments else { return }
    localEchoMessages[index].attachments = attachments
  }

  @MainActor
  func pollIfNeeded() async {
    guard isLiveAndReachable,
          let session,
          isChatSession(session)
    else { return }
    // liveTurnActiveHint keeps the loop eligible when a desktop-started turn
    // is streaming but the synced session row hasn't flipped to running yet —
    // the row catches up via refreshSessionRowFromLocalStore / the loop's own
    // summary refresh below.
    let initialStatus = normalizedWorkChatSessionStatus(session: session, summary: chatSummary)
    guard liveTurnActiveHint != false,
          initialStatus == "active" || initialStatus == "awaiting-input" || liveTurnActiveHint == true
    else { return }
    while !Task.isCancelled, isLiveAndReachable,
      {
        guard self.liveTurnActiveHint != false else { return false }
        let status = normalizedWorkChatSessionStatus(session: self.session, summary: self.chatSummary)
        return status == "active" || status == "awaiting-input" || self.liveTurnActiveHint == true
      }() {
      // Transcript updates stream into the thread engine on their own; this
      // loop only keeps the summary, the session row and proof current.
      let now = Date()
      let sessionRefreshInterval = syncService.prefersReducedSyncLoad ? 10.0 : 5.0
      if now.timeIntervalSince(lastSessionRowRefreshAt) >= sessionRefreshInterval {
        lastSessionRowRefreshAt = now
        await refreshChatSummaryFromHost()
        if let refreshedSession = try? await syncService.fetchSession(id: sessionId), refreshedSession != self.session {
          self.session = refreshedSession
        }
      }
      let artifactRefreshInterval = syncService.prefersReducedSyncLoad ? 30.0 : 12.0
      if now.timeIntervalSince(lastArtifactRefreshAt) >= artifactRefreshInterval {
        await refreshArtifacts(force: false)
      }
      try? await Task.sleep(nanoseconds: syncService.prefersReducedSyncLoad ? 3_000_000_000 : 1_700_000_000)
    }
  }
}

// MARK: - Empty-thread probe

/// Why a chat that is working shows nothing, or nil when it is fine. Field
/// reports showed chats on another machine streaming live activity under
/// "No chat messages yet" until the user sent a message.
func workChatEmptyThreadAnomaly(
  shownTimelineCount: Int,
  isStreamingTurn: Bool,
  sessionDeleted: Bool,
  loadState: WorkChatTranscriptLoadState,
  diagnostics: ChatThreadIngestDiagnostics,
  isLiveAndReachable: Bool
) -> String? {
  // Only the idle empty state claims "No chat messages yet"; loading shows a
  // skeleton and a failure shows Retry, which are different reports.
  guard isLiveAndReachable, !sessionDeleted, shownTimelineCount == 0, loadState == .idle else { return nil }
  guard isStreamingTurn || diagnostics.liveEventCount > 0 else { return nil }
  if diagnostics.awaitingBoundaryPage { return "held_for_boundary_page" }
  if diagnostics.snapshotCount == 0 { return "no_snapshot" }
  if diagnostics.lastSnapshotEventCount == 0 { return "empty_snapshot" }
  return "snapshot_not_rendered"
}

extension WorkSessionDestinationContent {
  /// While the chat is open, look every 10 s for the empty-thread state or an
  /// unanswered transcript request, and report it to Sentry once per
  /// appearance with the stream trace that says where the history went.
  /// Reading a frame costs nothing; the report is rare.
  @MainActor
  func runEmptyThreadProbe() async {
    let openedAt = Date()
    while !Task.isCancelled {
      try? await Task.sleep(nanoseconds: 10_000_000_000)
      guard !Task.isCancelled, let threadModel else { continue }
      let shown = threadModel.frame
      let latest = await threadModel.engine.currentFrame
      guard !Task.isCancelled, let reference = latest ?? shown else { continue }
      // The link is up but the machine never answered the transcript request:
      // the pane shows "Couldn't load the transcript". Nothing else reports it.
      if isLiveAndReachable, !reference.sessionDeleted, case .failed(let message) = reference.loadState {
        reportChatStreamAnomaly(
          domain: "ADE.ChatTranscriptUnanswered",
          area: "chat.transcript_unanswered",
          kind: "transcript_unanswered",
          description: "Chat transcript request went unanswered on a live link",
          shown: shown,
          latest: latest,
          openedAt: openedAt,
          extra: ["loadFailure": String(message.prefix(160))]
        )
        return
      }
      guard let kind = workChatEmptyThreadAnomaly(
        shownTimelineCount: shown?.presentation.timelineCount ?? 0,
        isStreamingTurn: shown?.isStreamingTurn ?? reference.isStreamingTurn,
        sessionDeleted: reference.sessionDeleted,
        loadState: reference.loadState,
        diagnostics: reference.ingestDiagnostics,
        isLiveAndReachable: isLiveAndReachable
      ) else { continue }
      reportChatStreamAnomaly(
        domain: "ADE.ChatEmptyThread",
        area: "chat.empty_thread.\(kind)",
        kind: kind,
        description: "Working chat shows no messages (\(kind))",
        shown: shown,
        latest: latest,
        openedAt: openedAt
      )
      return
    }
  }

  @MainActor
  private func reportChatStreamAnomaly(
    domain: String,
    area: String,
    kind: String,
    description: String,
    shown: ChatThreadFrame?,
    latest: ChatThreadFrame?,
    openedAt: Date,
    extra: [String: String] = [:]
  ) {
    let ingest = (latest ?? shown)?.ingestDiagnostics ?? ChatThreadIngestDiagnostics()
    var context = syncService.chatStreamDiagnostics(sessionId: sessionId)
    context.merge(extra) { _, new in new }
    context["area"] = area
    context["kind"] = kind
    context["sessionId"] = sessionId
    context["machineKey"] = threadKey?.machineKey ?? "nil"
    // The scope kind only: a cross-project key carries the project's root path.
    context["threadScope"] = threadKey.map {
      switch $0.scope {
      case .project: return "project"
      case .personal: return "personal"
      case .crossProject: return "crossProject"
      }
    } ?? "nil"
    context["isRemoteMachineChat"] = String(isRemoteMachineChat)
    context["isCrossProject"] = String(isCrossProject)
    context["personalChat"] = String(personalChat)
    context["provider"] = composerChatSummary?.provider ?? "nil"
    context["secondsOpen"] = String(Int(Date().timeIntervalSince(openedAt)))
    context["shownRevision"] = shown.map { String($0.revision) } ?? "nil"
    context["engineRevision"] = latest.map { String($0.revision) } ?? "nil"
    context["shownTimeline"] = shown.map { String($0.presentation.timelineCount) } ?? "nil"
    context["engineTimeline"] = latest.map { String($0.presentation.timelineCount) } ?? "nil"
    context["engineTranscript"] = latest.map { String($0.transcript.count) } ?? "nil"
    context["loadState"] = (latest ?? shown).map { String(describing: $0.loadState).prefix(40).description } ?? "nil"
    context["cacheOrigin"] = (latest ?? shown).map { String(describing: $0.cacheOrigin) } ?? "nil"
    context["engineSnapshots"] = String(ingest.snapshotCount)
    context["engineLastSnapshotEvents"] = String(ingest.lastSnapshotEventCount)
    context["engineLastSnapshotResumed"] = String(ingest.lastSnapshotResumed)
    context["engineLastSnapshotResumeKind"] = ingest.lastSnapshotResumeKind ?? "nil"
    context["engineLastSnapshotGap"] = String(ingest.lastSnapshotGap)
    context["engineLastSnapshotTruncated"] = String(ingest.lastSnapshotTruncated)
    context["engineLastSnapshotChatLogV2"] = String(ingest.lastSnapshotHostSupportsChatLogV2)
    context["engineLiveEvents"] = String(ingest.liveEventCount)
    context["engineLiveSinceSnapshot"] = String(ingest.liveEventsSinceSnapshot)
    context["engineDiskRows"] = String(ingest.hasDiskRows)
    context["engineAwaitingBoundaryPage"] = String(ingest.awaitingBoundaryPage)
    CrashReporting.capture(
      NSError(
        domain: domain,
        code: 1,
        userInfo: [NSLocalizedDescriptionKey: description]
      ),
      context: context
    )
  }
}

/// Register the chat-command routing a destination needs before anything
/// reads or sends for it. Idempotent; shared by `init` (so the engine key is
/// right for the first render) and `onAppear`.
@MainActor
func workRegisterChatCommandScope(
  _ syncService: SyncService,
  sessionId: String,
  personalChat: Bool,
  personalChatMachineKey: String? = nil,
  crossProjectContext: WorkChatCrossProjectContext?
) {
  if personalChat {
    syncService.setPersonalChatScope(sessionId: sessionId, machineKey: personalChatMachineKey)
    return
  }
  if let crossProjectContext,
     let machineKey = crossProjectContext.machineKey,
     machineKey != syncService.workspaceMachineKey {
    syncService.setRemoteMachineChatScope(
      sessionId: sessionId,
      machineKey: machineKey,
      projectId: crossProjectContext.projectId,
      projectRootPath: crossProjectContext.projectRootPath
    )
    return
  }
  guard let crossProjectContext,
        hubChatIsForeignProject(
          context: crossProjectContext,
          ownerIsActive: syncService.isActiveProject(
            id: crossProjectContext.projectId,
            rootPath: crossProjectContext.projectRootPath
          )
        )
  else { return }
  syncService.setCrossProjectChatScope(
    sessionId: sessionId,
    projectId: crossProjectContext.projectId,
    projectRootPath: crossProjectContext.projectRootPath
  )
}

/// What the empty timeline may claim for a thread frame (edge case 21). The
/// engine reports `.loading` only while it has neither disk rows nor a host
/// snapshot. With no link to wait for (`awaitsMachine`), that wait ends when
/// the saved copy was read and held nothing: the idle "reconnect" state. Never
/// before, since the chat's history may be on the phone. A frame with cached
/// rows is `.idle` and shows them, offline or not.
func workChatTranscriptLoadState(
  frame: ChatThreadFrame?,
  awaitsMachine: Bool
) -> WorkChatTranscriptLoadState {
  guard let frame else { return .loading }
  if frame.sessionDeleted {
    return .failed("This chat was deleted on the machine.")
  }
  if case .loading = frame.loadState, frame.diskLoadFinished, !awaitsMachine {
    return .idle
  }
  return frame.loadState
}

/// Envelope count + newest id: changes when an envelope is added, not when a
/// streaming delta grows the last one. Gates the Chat Info roster scans.
func workChatInfoTranscriptShape(_ transcript: [WorkChatEnvelope]) -> String {
  "\(transcript.count)|\(transcript.last.map(workChatEnvelopeMergeKey) ?? "")"
}

/// Everything the destination feeds the thread engine as overlays. Equatable
/// so a single `onChange` pushes a new value only when one of them moved.
struct WorkChatThreadOverlayInputs: Equatable {
  var localEchoMessages: [WorkLocalEchoMessage]
  var optimisticPendingSteers: [WorkPendingSteerModel]
  var artifacts: [ComputerUseArtifactSummary]
  var cardExpansionSignature: Int
  var expandedTurnIds: Set<String>
  var summary: ChatThreadSummaryContext
  var sessionStatus: String
}

extension WorkSessionDestinationContent {
  /// The card the host still holds open: the chat summary's, else the session row's.
  var hostPendingInputItemId: String? {
    let summaryPendingId = composerChatSummary?.pendingInputItemId?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return summaryPendingId.isEmpty ? (session ?? initialSession)?.pendingInputItemId : summaryPendingId
  }

  var threadOverlayInputs: WorkChatThreadOverlayInputs {
    let summary = composerChatSummary
    let currentSession = session ?? initialSession
    let usageLimitResume = summary.flatMap { workUsageLimitResumeModel(for: $0) }
    return WorkChatThreadOverlayInputs(
      localEchoMessages: localEchoMessages,
      optimisticPendingSteers: optimisticPendingSteers,
      // Proof artifacts render in the thread; a quick look has none.
      artifacts: artifacts,
      cardExpansionSignature: workCardExpansionRenderSignature(cardExpansion),
      expandedTurnIds: workExpandedTurnFoldIds(cardExpansion),
      summary: ChatThreadSummaryContext(
        provider: summary?.provider ?? "",
        providerFallback: workChatProviderFamilyFromToolType(currentSession?.toolType),
        model: summary?.model ?? "",
        modelId: summary?.modelId,
        usageLimitTurnId: usageLimitResume?.isWaiting == true ? usageLimitResume?.turnId : nil,
        hasUsageLimitResume: usageLimitResume != nil,
        isLead: chatLead != nil && !leadSteps.isShown(sessionId),
        pendingInputItemId: hostPendingInputItemId,
        claudeGoal: summary?.claudeGoal,
        chatGoal: summary?.chatGoal,
        orchestrationParentSessionId: summary?.orchestrationParentSessionId,
        rowEndedAtCandidates: [
          summary?.idleSinceAt,
          summary?.endedAt,
          currentSession?.chatIdleSinceAt,
          currentSession?.endedAt,
        ].compactMap { $0 },
        isLive: showsLiveChat
      ),
      sessionStatus: normalizedWorkChatSessionStatus(session: currentSession, summary: chatSummary)
    )
  }

  /// Push the destination-owned overlays into the engine. Synchronous up to
  /// the engine hop: a send handler calls it right after appending its echo,
  /// before any `await`, so the bubble is in the next frame.
  @MainActor
  func syncThreadOverlays() {
    guard let threadModel else { return }
    let inputs = threadOverlayInputs
    threadModel.updateOverlays { overlays in
      overlays.localEchoMessages = inputs.localEchoMessages
      overlays.optimisticPendingSteers = inputs.optimisticPendingSteers
      overlays.artifacts = inputs.artifacts
      overlays.cardExpansionSignature = inputs.cardExpansionSignature
      overlays.expandedTurnIds = inputs.expandedTurnIds
      overlays.summary = inputs.summary
      overlays.sessionStatus = inputs.sessionStatus
    }
  }

  /// Hold this chat's engine while the view is on screen.
  @MainActor
  func attachThreadModel() {
    guard !threadAttached, let key = syncService.chatThreadKey(for: sessionId) else { return }
    let model = syncService.chatThreadRegistry.attach(key)
    threadAttached = true
    if threadKey != key || threadModel !== model {
      threadKey = key
      threadModel = model
    }
  }

  @MainActor
  func detachThreadModel() {
    guard threadAttached, let threadKey else { return }
    threadAttached = false
    syncService.chatThreadRegistry.detach(threadKey)
  }

  /// The chat's routing scope changed (Hub activation or its rollback): move
  /// the attach to the engine SyncService now routes this chat's frames to.
  @MainActor
  func rebindThreadModelIfNeeded() {
    guard let key = syncService.chatThreadKey(for: sessionId), key != threadKey else { return }
    detachThreadModel()
    threadKey = key
    threadModel = syncService.chatThreadRegistry.model(for: key)
    attachThreadModel()
    syncThreadOverlays()
  }

  /// Open the chat's live stream once per appearance, in the same run-loop
  /// turn as the engine attach.
  ///
  /// - Warm engine on a `chatLogV2` host: resume from the engine's durable
  ///   sequence (the subscribe payload carries it); nothing is re-sent when the
  ///   stream never closed.
  /// - Anything else: a full snapshot. Cached rows are already on screen from
  ///   disk; the snapshot is authoritative for its range and extends them.
  @MainActor
  func openThreadSubscriptionIfNeeded() {
    guard !threadSubscriptionOpened,
          let currentSession = session ?? initialSession,
          isChatSession(currentSession)
    else { return }
    threadSubscriptionOpened = true
    let engineWarm = threadKey.flatMap { syncService.chatThreadRegistry.resumePoint(for: $0) } != nil
    let streamLive = syncService.chatSubscriptionIsLive(sessionId: sessionId)
    let requestSnapshot = !engineWarm || (!syncService.chatSupportsLogV2(sessionId: sessionId) && !streamLive)
    syncService.subscribeToChatEventsNow(sessionId: sessionId, requestSnapshot: requestSnapshot)
  }

  /// A held message the transcript now shows is the chat's own message:
  /// the thread stops drawing the held copy, for good. Cheap when nothing
  /// is held (no account key, or no held message).
  @MainActor
  func retireCloudHeldShownInTranscript(_ transcript: [WorkChatEnvelope]) {
    guard let accountKey = cloudQueueAccountKey else { return }
    let held = accountCloud.threadMessages(machineKey: accountKey, chatId: sessionId)
    guard !held.isEmpty else { return }
    accountCloud.retireFromThread(cloudHeldMessagesShown(held, in: transcript, textMatchedRows: accountCloud.textMatchedTranscriptRows))
  }

  /// Per-frame bookkeeping that needs the transcript: echo and steer
  /// reconciliation (cheap, and guarded on having any), the summary-mode
  /// patch from `session_meta_updated`, and the Chat Info roster (only when an
  /// envelope was added).
  @MainActor
  func handleThreadFrameApplied() {
    reconcileChatSummaryModeFromCacheIfNeeded()
    let transcript = self.transcript
    if let stale = cardAnswerError, !cardIsOpen(stale.itemId) {
      cardAnswerError = nil
      if errorMessage == stale.message { errorMessage = nil }
    }
    if !optimisticPendingSteers.isEmpty {
      reconcileOptimisticPendingSteers(with: transcript)
    }
    if !localEchoMessages.isEmpty {
      reconcileLocalEchoMessages()
    }
    retireCloudHeldShownInTranscript(transcript)
    if workChatInfoTranscriptShape(transcript) != chatInfoTranscriptShape {
      refreshChatInfoSnapshots()
    }
    // The transcript card is durable; its projected summary is the action
    // surface. When an approval card appears or settles (here or on another
    // client), refresh the summary so an idle caller chat shows or clears the
    // banner without turn polling. Only the tail is scanned, so a long chat
    // pays a constant cost per frame.
    let cards = workCrossMachineBatchApprovalCardsSignature(transcript)
    if cards.signature != crossMachineBatchApprovalCardsSignature {
      let hadCards = !crossMachineBatchApprovalCardsSignature.isEmpty
      crossMachineBatchApprovalCardsSignature = cards.signature
      // A first look at settled cards needs nothing; a live card or a change does.
      if hadCards || cards.hasLiveCard {
        Task { await refreshChatSummaryFromHost() }
      }
    }
    // A citation is enough to offer the drawer, but it is not evidence of
    // how many artifacts the host filed in this chat.
    let hasReferences = threadModel?.frame?.rowProofIds.isEmpty == false
    if hasProofCitations != hasReferences { hasProofCitations = hasReferences }
    // When a brand-new proof id appears in the live transcript (e.g. a tool
    // result or answer citing newly filed proof), pull the chat's authoritative
    // proof list once without relying on the local SQLite replica.
    if !personalChat,
       isLiveAndReachable,
       syncInputs.supportsProofList,
       let rowProofIds = threadModel?.frame?.rowProofIds,
       !rowProofIds.isEmpty {
      var hasNewUnknownProof = false
      for ids in rowProofIds.values {
        for id in ids where refreshTimestamps.seenFrameProofIds.insert(id).inserted {
          if !artifacts.contains(where: { $0.id == id }),
             citedProofArtifacts[id] == nil,
             syncService.cachedOwnerProofArtifact(sessionId: sessionId, artifactId: id) == nil,
             syncService.proofOwnerElsewhere(sessionId: sessionId, artifactId: id) == nil {
            hasNewUnknownProof = true
          }
        }
      }
      if hasNewUnknownProof {
        // New citations invalidate even a fresh empty list. On cold open,
        // join the first request instead of queueing another for each cell.
        let force = currentProofOwnerKey.map { WorkChatProofMetadataCache.shared.hasAuthoritativeList(for: $0) } ?? false
        Task { await refreshArtifacts(force: force) }
      }
    }
  }
}

/// Id and terminal state of the batch-move approval cards in the last 24
/// transcript entries, and whether any of them is still live.
func workCrossMachineBatchApprovalCardsSignature(
  _ transcript: [WorkChatEnvelope]
) -> (signature: String, hasLiveCard: Bool) {
  var parts: [String] = []
  var hasLiveCard = false
  for envelope in transcript.suffix(24) {
    guard case .adeCard(let card) = envelope.event,
          card.variant == "cross_machine_batch_move_approval"
    else { continue }
    if !card.isTerminal { hasLiveCard = true }
    parts.append("\(card.id):\(card.isTerminal ? 1 : 0)")
  }
  return (parts.joined(separator: ","), hasLiveCard)
}

/// Names this session's messages that may not have arrived. It reads the queue
/// itself, so a change there draws neither the thread nor the terminal again.
private struct WorkUnconfirmedSendsNotice: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var account = AccountService.shared
  let sessionId: String
  let personalChat: Bool
  let openedMachineKey: String?
  let openedProjectId: String?
  let onDiscard: (SyncUnconfirmedSend) -> Void
  @State private var reviewing = false
  @State private var copiedId: String?

  private var visibleSends: [SyncUnconfirmedSend] {
    syncPublishes.service.unconfirmedSends(
      sessionId: sessionId, personalChat: personalChat,
      openedMachineKey: openedMachineKey, openedProjectId: openedProjectId
    )
  }

  var body: some View {
    let sends = visibleSends
    VStack(spacing: 0) {
      if !sends.isEmpty {
        HStack(spacing: 10) {
          Label(
            sends.count == 1 ? "Delivery unconfirmed" : "\(sends.count) deliveries unconfirmed",
            systemImage: "questionmark.circle"
          )
          .font(.subheadline.weight(.medium))
          .foregroundStyle(ADEColor.textPrimary)
          Spacer(minLength: 0)
          Button("Review") { reviewing = true }
            .buttonStyle(ADEKitButtonStyle(adaptive: true))
        }
        .adeKitCard()
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .frame(maxWidth: workChatBodyWidth)
        .accessibilityIdentifier("Work.UnconfirmedSends")
      }
    }
    .frame(maxWidth: .infinity)
    .sheet(isPresented: $reviewing) { review(sends) }
    .onChange(of: sends.first?.place) { _, _ in
      reviewing = false
      copiedId = nil
    }
  }

  private func review(_ sends: [SyncUnconfirmedSend]) -> some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          Text("Check this session before you send again. Discard only removes the copy on this phone.")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
          ForEach(sends) { send in
            VStack(alignment: .leading, spacing: 10) {
              if !send.text.isEmpty {
                Text(send.text)
                  .foregroundStyle(ADEColor.textPrimary)
              }
              if send.hasAttachments {
                Text("Attachments aren’t included when you copy the text.")
                  .font(.caption)
                  .foregroundStyle(ADEColor.textSecondary)
              }
              HStack(spacing: 10) {
                Button(copiedId == send.id ? "Copied" : "Copy text") {
                  guard visibleSends.contains(send) else { reviewing = false; return }
                  UIPasteboard.general.setItems([[UTType.utf8PlainText.identifier: send.text]], options: [.localOnly: true])
                  copiedId = send.id
                }
                .buttonStyle(ADEKitButtonStyle(adaptive: true))
                .disabled(send.text.isEmpty)
                Button("Discard", role: .destructive) {
                  guard visibleSends.contains(send) else { reviewing = false; return }
                  if syncPublishes.service.discardUnconfirmedSend(send) { onDiscard(send) }
                }
                .buttonStyle(ADEKitButtonStyle(tone: .crit, adaptive: true))
              }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .adeKitCard()
          }
        }
        .padding(16)
      }
      .adeReplayMasked()
      .adeScreenBackground()
      .navigationTitle("Delivery unconfirmed")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Done") { reviewing = false }
        }
      }
    }
    .presentationDetents([.medium, .large])
  }
}

/// The transcript, composer and empty states, built in their own view update.
/// See `WorkSessionDestinationContent.body`.
private struct WorkChatColumnRootPart: View {
  let column: () -> WorkSessionDestinationContent
  var body: some View { column().sessionDestinationRoot }
}

/// Concrete view boundaries breaking up `chatColumnPresentations` so Swift
/// never decodes a single deep generic `ModifiedContent<...>` type on chat open.
private struct WorkChatColumnChromePart: View {
  let column: WorkHeapBoxed<WorkSessionDestinationContent>
  var body: some View { column.wrappedValue.chatColumnChrome(box: column) }
}

private struct WorkChatColumnPrimarySheetsPart: View {
  let column: WorkHeapBoxed<WorkSessionDestinationContent>
  var body: some View { column.wrappedValue.chatColumnPrimarySheets(box: column) }
}

private struct WorkChatColumnToolsAndPrSheetsPart: View {
  let column: WorkHeapBoxed<WorkSessionDestinationContent>
  var body: some View { column.wrappedValue.chatColumnToolsAndPrSheets(box: column) }
}

/// The header, sheets and alerts around the root part, built in concrete
/// view stages. See `WorkSessionDestinationContent.body`.
private struct WorkChatColumnPresentationsPart: View {
  let column: WorkHeapBoxed<WorkSessionDestinationContent>
  var body: some View { column.wrappedValue.chatColumnAlerts(box: column) }
}

extension WorkSessionDestinationContent: Equatable {
  static func == (lhs: WorkSessionDestinationContent, rhs: WorkSessionDestinationContent) -> Bool {
    lhs.syncService === rhs.syncService
      && lhs.syncInputs == rhs.syncInputs
      && lhs.followedCloudChatSnapshot == rhs.followedCloudChatSnapshot
      && lhs.observedLaneIdSnapshot == rhs.observedLaneIdSnapshot
      && lhs.sessionId == rhs.sessionId
      && lhs.initialOpeningPrompt == rhs.initialOpeningPrompt
      && lhs.initialOpeningPromptDispatchHandled == rhs.initialOpeningPromptDispatchHandled
      && lhs.initialOpeningDeliveryState == rhs.initialOpeningDeliveryState
      && lhs.initialOpeningAttachments == rhs.initialOpeningAttachments
      && lhs.initialSession == rhs.initialSession
      && lhs.initialChatSummary == rhs.initialChatSummary
      && lhs.isLive == rhs.isLive
      && lhs.navigationChrome == rhs.navigationChrome
      && lhs.duoPane === rhs.duoPane
      && lhs.duoPaneOpen == rhs.duoPaneOpen
      && lhs.duoShowsSidebar == rhs.duoShowsSidebar
      && (lhs.onDuoToggleSidebar == nil) == (rhs.onDuoToggleSidebar == nil)
      && (lhs.onDuoBack == nil) == (rhs.onDuoBack == nil)
      && lhs.showsLaneActions == rhs.showsLaneActions
      && lhs.compactComposer == rhs.compactComposer
      && lhs.navigationTitleOverride == rhs.navigationTitleOverride
      && lhs.lanesRenderSignature == rhs.lanesRenderSignature
      && lhs.crossProjectContext == rhs.crossProjectContext
      && lhs.personalChat == rhs.personalChat
      && lhs.personalChatMachineKey == rhs.personalChatMachineKey
      && lhs.liveRedirectOnlySends == rhs.liveRedirectOnlySends
      && lhs.sideChatParentSessionId == rhs.sideChatParentSessionId
  }
}

private struct WorkSessionDestinationCloudAndStateModifier: ViewModifier {
  let fleetKey: String?
  let sessionId: String
  let restingStateInHeader: Bool
  let cloudMovedMachineKey: String?
  let cloudDeletedMachineKey: String?
  let chatDestinationVisible: Bool
  let sending: Bool
  let savedCloudCopyAccountKey: String?
  let isLiveAndReachable: Bool
  let hostIsConnecting: Bool
  let onLinkAttemptEnded: () -> Void
  let onAwake: () async -> Void
  let onFollowMovedCloudChat: () -> Void
  let onSavedCloudCopyReachable: (String?) -> Void
  let onLiveAndReachable: (Bool) -> Void
  @State private var lastAccountMachineKeys: [String]? = nil

  func body(content: Content) -> some View {
    content
      .showsCloudLaneState(
        fleetKey: fleetKey,
        restingStateInHeader: restingStateInHeader,
        onAwake: onAwake
      )
      .followsCloudQueue(fleetKey: fleetKey, sessionId: sessionId)
      .watchesMachineMemory(fleetKey: fleetKey)
      .onChange(of: cloudMovedMachineKey, initial: true) { _, _ in
        onFollowMovedCloudChat()
      }
      .onChange(of: cloudDeletedMachineKey) { _, _ in
        onFollowMovedCloudChat()
      }
      .onChange(of: chatDestinationVisible) { _, _ in
        onFollowMovedCloudChat()
      }
      .onChange(of: sending) { _, _ in
        onFollowMovedCloudChat()
      }
      .onReceive(AccountService.shared.$machines) { machines in
        let keys = machines.map(\.machineKey)
        if let previous = lastAccountMachineKeys {
          guard previous != keys else { return }
          lastAccountMachineKeys = keys
          onFollowMovedCloudChat()
        } else {
          lastAccountMachineKeys = keys
        }
      }
      .onChange(of: savedCloudCopyAccountKey) { _, accountKey in
        onSavedCloudCopyReachable(accountKey)
      }
      .onChange(of: isLiveAndReachable) { _, live in
        onLiveAndReachable(live)
      }
      .onChange(of: hostIsConnecting) { _, connecting in
        if !connecting { onLinkAttemptEnded() }
      }
  }
}

enum WorkRemoteRosterLeadSnapshot: Equatable {
  case unlisted
  case listed(SessionLeadConfig?)
}

/// Converts a roster lookup into a Lead snapshot without letting a sleeping
/// DAEX Cloud computer's saved-copy roster (which has no `lead` when its
/// computer or the server is older) look like an explicit demotion.
func workRemoteRosterLeadSnapshot(
  rosterLead: SessionLeadConfig?,
  fromSavedCloudCopy: Bool
) -> WorkRemoteRosterLeadSnapshot {
  if rosterLead == nil && fromSavedCloudCopy {
    return .unlisted
  }
  return .listed(rosterLead)
}

/// Maps a fleet snapshot to one remote chat's Lead snapshot, skipping
/// `workspaceMachineKey`, preferring live machines (`!usesSavedProjects`) before
/// saved-copy Cloud rows, and treating `usesSavedProjects` rows with `lead == nil`
/// as `.unlisted` so sleeping Cloud computers preserve an open Lead's identity.
/// A chat whose `copy` is known is read from that copy only: a folder copied
/// with its `.ade` has chats with the same ids.
func workFleetRemoteRosterLeadSnapshot(
  sessionId: String,
  workspaceMachineKey: String?,
  machines: [MachineFleet.Machine],
  copy: SyncRemoteMachineChat? = nil
) -> WorkRemoteRosterLeadSnapshot {
  for readsSavedCopies in [false, true] {
    for machine in machines
    where machine.machineKey != workspaceMachineKey && machine.usesSavedProjects == readsSavedCopies {
      if let copy, copy.machineKey != machine.machineKey { continue }
      for project in machine.projects {
        if let copy, copy.projectId != project.projectId { continue }
        if let chat = project.chats.first(where: { $0.id == sessionId }) {
          return workRemoteRosterLeadSnapshot(rosterLead: chat.lead, fromSavedCloudCopy: readsSavedCopies)
        }
      }
    }
  }
  return .unlisted
}

@MainActor
private final class WorkLastValueBox<Value: Equatable> {
  var value: Value?
}

/// Applies a remote roster Lead snapshot over an open chat's known Lead config.
func workResolvedRemoteRosterLead(
  knownLead: SessionLeadConfig?,
  snapshot: WorkRemoteRosterLeadSnapshot
) -> SessionLeadConfig? {
  switch snapshot {
  case .unlisted: return knownLead
  case .listed(let rosterLead): return rosterLead
  }
}

private struct WorkSessionDestinationLifecycleModifier: ViewModifier {
  let syncService: SyncService
  let sessionId: String
  let isCrossProject: Bool
  let threadFrameRevision: Int?
  let threadOverlayInputs: WorkChatThreadOverlayInputs
  let effectiveTranscriptStatus: String
  let activeLaneId: String
  let chatLaneShareLaneId: String?
  let sponsoredHeldPhoneTaskKey: String
  let headerMenuPrLookupKey: String
  let pollingKey: String
  let proofRefreshKey: String
  let proofPeerLinks: Set<String>
  let proofOwnerKey: WorkChatProofOwnerKey?
  let artifactDrawerPresented: Bool
  let threadCommentsRefreshKey: String
  let chatSummary: AgentChatSessionSummary?
  let hostPendingInputItemId: String?
  let chatInfoPresented: Bool
  let chatChildRoster: WorkChatChildRoster
  let hydratedLaneSubagentSessions: [TerminalSessionSummary]
  let settledHydrationKey: String
  let remoteRosterTitlePublisher: AnyPublisher<String?, Never>
  let remoteRosterLeadWatchKey: String?
  let remoteRosterRowWait: RemoteRosterRowWait

  let onAppear: () -> Void
  let onCrossProjectChange: (Bool, Bool) -> Void
  let onInitialTask: () async -> Void
  let onThreadFrameApplied: () -> Void
  let onSyncThreadOverlays: () -> Void
  let onTurnStatusChanged: (String, String) -> Void
  let onWorkProjectionTick: @MainActor () -> Void
  let onProofRefresh: () async -> Void
  let onProofPeerConnected: () -> Void
  let onProofInvalidation: (WorkChatProofOwnerKey) async -> Void
  let onProofOwnerChanged: (WorkChatProofOwnerKey?, WorkChatProofOwnerKey?) -> Void
  let onProofDrawerPresented: (Bool) -> Void
  let onLaneIdChanged: (String) -> Void
  let onSyncLanePresence: () async -> Void
  let onSyncSponsoredHeldPhone: () async -> Void
  let onHeaderMenuPrLookup: () async -> Void
  let onLaneGithubPrItemsChanged: ([GitHubPrListItem]) -> Void
  let onPollIfNeeded: () async -> Void
  let onRunEmptyThreadProbe: () async -> Void
  let onRefreshThreadComments: () async -> Void
  let onChatSummaryChanged: (AgentChatSessionSummary?) -> Void
  let onPendingInputChanged: () -> Void
  let onChatInfoPresentationChanged: (Bool) -> Void
  let onChildRosterChanged: () -> Void
  let onSettledSubagentsTask: () async -> Void
  let onRemoteRosterTitle: (String?) -> Void
  let onWatchRemoteRosterLead: () async -> Void
  let onLiveModelChangeHeard: () -> Void
  let onAdoptRemoteRosterRow: () async -> Void
  let onDisappear: () -> Void
  @State private var lastProofRevision: Int?
  @State private var proofHintTask: Task<Void, Never>?
  @State private var lastProofHintRead = Date.distantPast
  @State private var lastWorkProjectionRevision: Int? = nil
  @State private var workProjectionDebounceTask: Task<Void, Never>? = nil
  @State private var lastLaneGithubPrItems: [GitHubPrListItem]? = nil
  @State private var laneGithubPrMenuHoldTask: Task<Void, Never>? = nil

  @MainActor
  private static func waitUntilNoMenuPresented(initialHeld: ObjectIdentifier? = nil) async {
    var previousHeld: ObjectIdentifier? = nil
    if let initialHeld {
      previousHeld = initialHeld
      await SyncMenuSafePublisher.menuClosed(holding: initialHeld)
    }
    while !Task.isCancelled, let held = SyncMenuSafePublisher.presentedMenu() {
      // If `menuClosed` returned because `maxHold` elapsed while the same
      // container lingered, stop waiting so a lingering container never freezes.
      if held == previousHeld { break }
      previousHeld = held
      await SyncMenuSafePublisher.menuClosed(holding: held)
    }
  }

  func body(content: Content) -> some View {
    content
      .onAppear { onAppear() }
      .onChange(of: isCrossProject) { old, new in onCrossProjectChange(old, new) }
      .task { await onInitialTask() }
      .onChange(of: threadFrameRevision) { _, _ in onThreadFrameApplied() }
      .onChange(of: threadOverlayInputs) { _, _ in onSyncThreadOverlays() }
      .onChange(of: effectiveTranscriptStatus) { old, new in onTurnStatusChanged(old, new) }
      // Observe value-stable `Published.Publisher` instances directly and
      // debounce via `@State` Tasks instead of constructing Combine operator
      // chains inline inside `body` (which would re-subscribe and drop ticks
      // whenever streaming updates re-evaluate this modifier).
      .onReceive(syncService.$workProjectionRevision) { revision in
        // Schedule the guarded local-store refresh on the first emission too so
        // a chat whose initial local fetch failed still recovers, while the
        // watermark check in `onWorkProjectionTick` skips redundant reads.
        if let previous = lastWorkProjectionRevision, previous == revision { return }
        lastWorkProjectionRevision = revision
        workProjectionDebounceTask?.cancel()
        let tick = onWorkProjectionTick
        workProjectionDebounceTask = Task { @MainActor in
          try? await Task.sleep(nanoseconds: 320_000_000)
          guard !Task.isCancelled else { return }
          await Self.waitUntilNoMenuPresented()
          guard !Task.isCancelled else { return }
          tick()
        }
      }
      .onReceive(syncService.$proofArtifactsProjectionRevision) { revision in
        let previous = lastProofRevision
        guard previous != revision else { return }
        lastProofRevision = revision
        // A project-wide hint carries no chat ID. Coalesce bursts for this
        // visible checkout without starving the last update of an idle chat.
        guard previous != nil, proofHintTask == nil, let owner = proofOwnerKey,
              owner.machineKey == syncService.workspaceMachineKey,
              let project = syncService.activeProjectId,
              owner.ownerScope == "project:\(project)" else { return }
        let interval: TimeInterval = syncService.prefersReducedSyncLoad ? 15 : 4
        let delay = max(0.35, min(interval, interval - Date().timeIntervalSince(lastProofHintRead)))
        proofHintTask = Task { @MainActor in
          try? await Task.sleep(for: .seconds(delay))
          guard !Task.isCancelled else { return }
          proofHintTask = nil
          lastProofHintRead = Date()
          await onProofInvalidation(owner)
        }
      }
      .onChange(of: proofOwnerKey) { old, new in
        proofHintTask?.cancel()
        proofHintTask = nil
        lastProofHintRead = .distantPast
        onProofOwnerChanged(old, new)
      }
      .task(id: proofRefreshKey) { await onProofRefresh() }
      .onChange(of: proofPeerLinks) { old, new in
        if !new.isSubset(of: old) { onProofPeerConnected() }
      }
      .onChange(of: artifactDrawerPresented) { _, presented in
        onProofDrawerPresented(presented)
      }
      .onChange(of: activeLaneId) { _, newLaneId in
        onLaneIdChanged(newLaneId)
      }
      .task(id: activeLaneId) { await onSyncLanePresence() }
      .laneShareStatusRefresh(laneId: chatLaneShareLaneId, sync: syncService)
      .task(id: sponsoredHeldPhoneTaskKey) { await onSyncSponsoredHeldPhone() }
      .task(id: headerMenuPrLookupKey) { await onHeaderMenuPrLookup() }
      .onReceive(syncService.$laneGithubPrItems) { newItems in
        if let previous = lastLaneGithubPrItems {
          guard previous != newItems else { return }
          lastLaneGithubPrItems = newItems
          laneGithubPrMenuHoldTask?.cancel()
          laneGithubPrMenuHoldTask = nil
          if let held = SyncMenuSafePublisher.presentedMenu() {
            let callback = onLaneGithubPrItemsChanged
            laneGithubPrMenuHoldTask = Task { @MainActor in
              await Self.waitUntilNoMenuPresented(initialHeld: held)
              guard !Task.isCancelled else { return }
              callback(newItems)
            }
          } else {
            onLaneGithubPrItemsChanged(newItems)
          }
        } else {
          lastLaneGithubPrItems = newItems
        }
      }
      .task(id: pollingKey) { await onPollIfNeeded() }
      .task(id: sessionId) { await onRunEmptyThreadProbe() }
      .task(id: threadCommentsRefreshKey) { await onRefreshThreadComments() }
      .onChange(of: chatSummary) { _, newValue in onChatSummaryChanged(newValue) }
      .onChange(of: hostPendingInputItemId) { _, _ in onPendingInputChanged() }
      .onChange(of: chatInfoPresented) { _, presented in onChatInfoPresentationChanged(presented) }
      .onChange(of: chatChildRoster) { _, _ in onChildRosterChanged() }
      .onChange(of: hydratedLaneSubagentSessions) { _, _ in onChildRosterChanged() }
      .task(id: settledHydrationKey) { await onSettledSubagentsTask() }
      .onReceive(remoteRosterTitlePublisher) { title in onRemoteRosterTitle(title) }
      .task(id: remoteRosterLeadWatchKey) {
        guard remoteRosterLeadWatchKey != nil else { return }
        await onWatchRemoteRosterLead()
      }
      .onReceive(syncService.chatLiveModelChangeHeard) { changedSessionId in
        guard changedSessionId == sessionId else { return }
        onLiveModelChangeHeard()
      }
      .task(id: remoteRosterRowWait) { await onAdoptRemoteRosterRow() }
      .onDisappear {
        workProjectionDebounceTask?.cancel()
        workProjectionDebounceTask = nil
        proofHintTask?.cancel()
        proofHintTask = nil
        laneGithubPrMenuHoldTask?.cancel()
        laneGithubPrMenuHoldTask = nil
        onDisappear()
      }
  }
}

extension WorkSessionDestinationView: Equatable {
  static func == (lhs: WorkSessionDestinationView, rhs: WorkSessionDestinationView) -> Bool {
    lhs.sessionId == rhs.sessionId
      && lhs.initialOpeningPrompt == rhs.initialOpeningPrompt
      && lhs.initialOpeningPromptDispatchHandled == rhs.initialOpeningPromptDispatchHandled
      && lhs.initialOpeningDeliveryState == rhs.initialOpeningDeliveryState
      && lhs.initialOpeningAttachments == rhs.initialOpeningAttachments
      && lhs.initialSession == rhs.initialSession
      && lhs.initialChatSummary == rhs.initialChatSummary
      && lhs.isLive == rhs.isLive
      && lhs.navigationChrome == rhs.navigationChrome
      && lhs.duoPaneOpen == rhs.duoPaneOpen
      && lhs.duoShowsSidebar == rhs.duoShowsSidebar
      && (lhs.onDuoToggleSidebar == nil) == (rhs.onDuoToggleSidebar == nil)
      && (lhs.onDuoBack == nil) == (rhs.onDuoBack == nil)
      && lhs.showsLaneActions == rhs.showsLaneActions
      // `compactComposer` is passed down to the composer like the other two
      // surface flags, so leaving it out let the render gate swallow a change
      // to it.
      && lhs.compactComposer == rhs.compactComposer
      && lhs.navigationTitleOverride == rhs.navigationTitleOverride
      && lhs.lanesRenderSignature == rhs.lanesRenderSignature
      && lhs.crossProjectContext == rhs.crossProjectContext
      && lhs.personalChat == rhs.personalChat
      && lhs.personalChatMachineKey == rhs.personalChatMachineKey
      && lhs.liveRedirectOnlySends == rhs.liveRedirectOnlySends
      && lhs.sideChatParentSessionId == rhs.sideChatParentSessionId
  }
}

private struct WorkSessionNavigationChromeModifier<TrailingControls: View>: ViewModifier {
  @Environment(\.dismiss) private var dismiss
  @Environment(\.duoLayout) private var duoLayout

  let mode: WorkSessionNavigationChrome
  let title: String
  let subtitle: String?
  let terminalHeader: TerminalHeaderState?
  let leadAvatar: LeadAvatarView?
  let onTapLeadAvatar: (() -> Void)?
  let connectionState: WorkChatHeaderConnectionState
  /// Overrides Back for `.column` and any other mode that supplies one. Nil
  /// keeps the pushed-detail dismiss.
  let onBack: (() -> Void)?
  /// Symbol, spoken label and accessibility id for `.column`'s leading control.
  /// The pushed detail always keeps the back chevron.
  let leadingSymbol: String
  let leadingLabel: String
  let leadingIdentifier: String
  /// The header's trailing controls as separate buttons for the edge rail's
  /// top, used where the display has one (the Duo's outer display, upright).
  let railControls: (() -> AnyView)?
  let trailingControls: () -> TrailingControls

  /// The trailing controls live on the rail, not in the header: the Duo's outer
  /// display has one along its trailing edge, upright and sideways.
  private var controlsOnRail: Bool { duoLayout.hasSideRail && railControls != nil }

  @ViewBuilder
  func body(content: Content) -> some View {
    switch mode {
    case .pushedDetail:
      content
        // Floats over the thread rather than sitting on an opaque bar: the
        // transcript extends under this inset (it ignores the top safe area and
        // reads the inset back as its own content inset), so the prose scrolls
        // behind the glass controls.
        .safeAreaInset(edge: .top, spacing: 0) {
          WorkChatGlassHeader(
            title: title,
            subtitle: subtitle,
            terminalHeader: terminalHeader,
            leadAvatar: leadAvatar,
            onTapLeadAvatar: onTapLeadAvatar,
            connectionState: connectionState,
            onBack: {
              if let onBack {
                onBack()
              } else {
                dismiss()
              }
            },
            trailingControls: { Group { if !controlsOnRail { trailingControls() } } }
          )
        }
        .navigationTitle("")
        .navigationBarBackButtonHidden(true)
        // A chat opened from the Hub is the root of its cover.
        .adeInteractiveSwipeBack(closeCover: { dismiss() })
        // With a rail, the bar's trailing items are the rail's top (the
        // header keeps back and the title); without one the bar stays hidden.
        .toolbar {
          if controlsOnRail, let railControls {
            ToolbarItemGroup(placement: .topBarTrailing) { railControls() }
          }
        }
        // Upright, the outer display carries the tabs on that rail. Hiding the
        // tab bar does not hide the rail there; it left an empty glass capsule
        // floating under the composer.
        .toolbar(duoLayout.hasEdgeRail ? .automatic : .hidden, for: .tabBar)
        .toolbar(controlsOnRail ? .automatic : .hidden, for: .navigationBar)
        // The root applies the tab bar the native `TabView` honors, so it must
        // hear the same edge-rail exemption the line above makes.
        .adeRootTabBarHidden(!duoLayout.hasEdgeRail)
    case .column:
      content
        // Floats over the thread exactly as the pushed header does; only the
        // leading control and the tab bar differ. A split has no stack to pop,
        // so the leading control is the sidebar toggle, never a chevron.
        .safeAreaInset(edge: .top, spacing: 0) {
          WorkChatGlassHeader(
            title: title,
            subtitle: subtitle,
            terminalHeader: terminalHeader,
            leadAvatar: leadAvatar,
            onTapLeadAvatar: onTapLeadAvatar,
            connectionState: connectionState,
            onBack: { onBack?() },
            trailingControls: trailingControls,
            leadingSymbol: leadingSymbol,
            leadingLabel: leadingLabel,
            leadingIdentifier: leadingIdentifier
          )
        }
        .navigationTitle("")
        .toolbar(.hidden, for: .navigationBar)
    case .embedded:
      content
    }
  }

}

extension View {
  func workSessionNavigationChrome<TrailingControls: View>(
    mode: WorkSessionNavigationChrome,
    title: String,
    subtitle: String? = nil,
    terminalHeader: TerminalHeaderState? = nil,
    leadAvatar: LeadAvatarView? = nil,
    onTapLeadAvatar: (() -> Void)? = nil,
    connectionState: WorkChatHeaderConnectionState = .connected,
    leadingSymbol: String = "chevron.left",
    leadingLabel: String = "Back",
    leadingIdentifier: String = "Work.Chat.Header.Back",
    onBack: (() -> Void)? = nil,
    railControls: (() -> AnyView)? = nil,
    @ViewBuilder trailingControls: @escaping () -> TrailingControls
  ) -> some View {
    modifier(
      WorkSessionNavigationChromeModifier(
        mode: mode,
        title: title,
        subtitle: subtitle,
        terminalHeader: terminalHeader,
        leadAvatar: leadAvatar,
        onTapLeadAvatar: onTapLeadAvatar,
        connectionState: connectionState,
        onBack: onBack,
        leadingSymbol: leadingSymbol,
        leadingLabel: leadingLabel,
        leadingIdentifier: leadingIdentifier,
        railControls: railControls,
        trailingControls: trailingControls
      )
    )
  }
}

/// Live connection state shown flush inside the chat's top navigation pill and
/// mirrored onto the right-side cloud status dot.
enum WorkChatHeaderConnectionState: Equatable {
  case connected
  case reconnecting
  case offline
}

/// Compact pulsing status dot whose layout footprint stays strictly `size × size`
/// so the breathing halo never shifts adjacent caption text or inflates pill height.
struct WorkPulsingStatusDot: View {
  let color: Color
  var size: CGFloat = 6
  var pulsing: Bool = true
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase

  var body: some View {
    ZStack {
      if pulsing && ADEMotion.allowsAnimation(reduceMotion: reduceMotion, scenePhase: scenePhase) {
        Circle()
          .fill(color.opacity(0.42))
          .frame(width: size * 1.9, height: size * 1.9)
          .phaseAnimator([false, true]) { mark, expanded in
            mark
              .scaleEffect(expanded ? 1.15 : 0.65)
              .opacity(expanded ? 0.08 : 0.72)
          } animation: { _ in
            .easeInOut(duration: 1.15)
          }
      }
      Circle()
        .fill(color)
        .frame(width: size, height: size)
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

/// The header's secondary line: the machine name, or nothing when unknown.
func workChatHeaderSubtitle(machineName: String?) -> String? {
  guard let machine = machineName?.trimmingCharacters(in: .whitespacesAndNewlines),
        !machine.isEmpty else { return nil }
  return machine
}

/// The chat thread's header: an independent round glass back button, the
/// title (one line) over the machine name (or flush `Reconnecting…` / `Offline`
/// status) in a glass capsule that takes the width between the back button and
/// the trailing actions. No bar and no scrim behind it — the thread runs edge
/// to edge, up under the status bar, and only the controls themselves are glass.
struct WorkChatGlassHeader<TrailingControls: View>: View {
  let title: String
  let subtitle: String?
  var terminalHeader: TerminalHeaderState? = nil
  /// A Lead's face before its title; nil for any other chat.
  var leadAvatar: LeadAvatarView? = nil
  /// Opens the Lead's avatar editor; nil where its computer can't change it.
  var onTapLeadAvatar: (() -> Void)? = nil
  var connectionState: WorkChatHeaderConnectionState = .connected
  let onBack: () -> Void
  let trailingControls: () -> TrailingControls
  /// The leading control. A pushed chat is a back chevron; a split column swaps
  /// in the sidebar toggle, because there is nothing to go back to.
  var leadingSymbol = "chevron.left"
  var leadingLabel = "Back"
  var leadingIdentifier = "Work.Chat.Header.Back"

  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    HStack(alignment: .center, spacing: 8) {
      Button(action: onBack) {
        WorkChatGlassCircleLabel(systemName: leadingSymbol, glyphSize: 18)
      }
      .buttonStyle(.plain)
      .accessibilityLabel(leadingLabel)
      .accessibilityIdentifier(leadingIdentifier)

      titleCapsule
        .layoutPriority(1)

      trailingControls()
    }
    .padding(.horizontal, 12)
    .padding(.top, 2)
    .padding(.bottom, 6)
  }

  private var trimmedSubtitle: String? {
    guard let subtitle = subtitle?.trimmingCharacters(in: .whitespacesAndNewlines),
          !subtitle.isEmpty else { return nil }
    return subtitle
  }

  private var showsSubtitleSlot: Bool {
    connectionState != .connected || trimmedSubtitle != nil
  }

  private var titleCapsule: some View {
    HStack(spacing: 8) {
      if let terminalHeader { TerminalStatusDot(header: terminalHeader) }
      if let leadAvatar {
        if let onTapLeadAvatar {
          Button(action: onTapLeadAvatar) {
            leadAvatar
              .frame(minWidth: 40, minHeight: 44)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Customize Lead")
          .accessibilityIdentifier("Work.Chat.Header.LeadAvatar")
        } else {
          leadAvatar
        }
      }
      VStack(alignment: .leading, spacing: 0) {
        Text(title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
          .truncationMode(.tail)
        if showsSubtitleSlot {
          headerSubtitleSlot
        }
      }
      .accessibilityElement(children: .combine)
      .accessibilityAddTraits(.isHeader)
      .accessibilityIdentifier("Work.Chat.Header.TitleCapsule")
    }
    .padding(.leading, leadAvatar == nil ? 16 : onTapLeadAvatar == nil ? 8 : 4)
    .padding(.trailing, 16)
    // The avatar's button is already a finger tall.
    .padding(.vertical, onTapLeadAvatar == nil ? 4 : 0)
    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
    // Stops growing where the pills and the prompt box stop, so the largest
    // text sizes keep a title that fits beside the back button.
    .dynamicTypeSize(...workComposerMaxDynamicType)
    .workChatGlass(in: Capsule(style: .continuous))
    .animation(reduceMotion ? nil : .easeInOut(duration: 0.25), value: connectionState)
  }

  @ViewBuilder
  private var headerSubtitleSlot: some View {
    ZStack(alignment: .leading) {
      if connectionState == .connected, let trimmedSubtitle {
        Text(trimmedSubtitle)
          .font(.caption2.weight(.medium))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
          .truncationMode(.middle)
          .contentTransition(.opacity)
          .transition(.opacity)
          .accessibilityIdentifier("Work.Chat.Header.Subtitle")
      } else if connectionState != .connected {
        let isReconnecting = connectionState == .reconnecting
        HStack(spacing: 5) {
          WorkPulsingStatusDot(
            color: ADEColor.warning,
            size: 6,
            pulsing: isReconnecting
          )
          Text(isReconnecting ? "Reconnecting…" : "Not connected")
            .font(.caption2.weight(.medium))
            .foregroundStyle(isReconnecting ? ADEColor.warningText : ADEColor.textSecondary)
            .lineLimit(1)
            .truncationMode(.tail)
        }
        .contentTransition(.opacity)
        .transition(.opacity)
        .accessibilityIdentifier("Work.Chat.Header.ConnectionStatus")
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

/// What the roster wait of a chat with no row is keyed on: a new chat, a new
/// computer, or a row that arrived restarts or ends it.
private struct RemoteRosterRowWait: Equatable {
  let sessionId: String
  let machineKey: String?
  let waiting: Bool
}
