import Foundation
import os

let laneShareGuestStoreLog = Logger(subsystem: "com.ade.ios", category: "laneShareGuestStore")

/// Central `@Observable` store for all directory-backed lane sharing lists and
/// the active live guest lane session on iOS.
///
/// Mirrors `apps/desktop/src/renderer/components/laneShare/guest/laneShareGuestStore.ts`,
/// `laneShareGuestAgentChatApi.ts`, `laneShareMoveRunner.ts`, and `LaneShareGuestExtras.tsx`.
///
/// Isolation guarantees:
/// - Scoped strictly to the currently signed-in account; sign-out or account
///   switch immediately closes any active guest connection and clears all state.
/// - Active guest connections never touch local CRR SQLite or `SyncService` pairing.
@Observable
@MainActor
final class LaneShareGuestStore {
  static let shared = LaneShareGuestStore()

  // MARK: - Directory Lists & Hub Action State

  private(set) var given: [LaneShareGivenDirectoryEntry] = []
  private(set) var received: [LaneShareReceivedEntry] = []
  private(set) var incomingRequests: [LaneShareRequest] = []
  private(set) var outgoingRequests: [LaneShareOutgoingRequest] = []
  private(set) var defaultRights: LaneShareDefaults?
  private(set) var pendingInvitesUnavailable = false

  private(set) var isLoading = false
  private(set) var lastRefreshedAt: Date?
  private(set) var problem: LaneShareGuestProblem?

  /// Surfaced when one of the user's outgoing pending knock requests turns into an active grant.
  private(set) var approvedBanner: LaneShareGuestApprovalBanner?

  /// Incoming invites waiting for this account to accept (excluding expired).
  var pendingInvites: [LaneShareReceivedEntry] {
    received.filter { $0.state == "pending" && !$0.inviteExpired() }
  }

  /// Accepted, active shares this account can open right now.
  var activeShares: [LaneShareReceivedEntry] {
    received.filter { $0.state == "active" }
  }

  /// Incoming owner-side requests still awaiting a decision.
  var pendingIncomingRequests: [LaneShareRequest] {
    incomingRequests.filter { $0.state == "pending" }
  }

  /// Outgoing guest requests still waiting on the owner.
  var pendingOutgoingRequests: [LaneShareOutgoingRequest] {
    outgoingRequests.filter { $0.state == "pending" }
  }

  /// Total items requiring THIS user's action (never includes outgoing requests).
  var actionNeededCount: Int {
    pendingInvites.count + pendingIncomingRequests.count
  }

  // MARK: - Active Guest Lane Session State

  private(set) var activeGrantId: String?
  private(set) var activeEntry: LaneShareReceivedEntry?
  private(set) var connectionState: LaneShareGuestConnectionState = .idle
  private(set) var guestState: LaneShareGuestState?
  var activeNotice: LaneShareGuestProblem?
  private(set) var sessions: [LaneShareGuestSession] = []

  // Active Chat state (mutated by `LaneShareGuestStore+Chat.swift`)
  var activeChatSessionId: String?
  var chatSummariesBySession: [String: AgentChatSessionSummary] = [:]
  private(set) var chatEventsBySession: [String: [AgentChatEventEnvelope]] = [:]
  private(set) var chatTurnActiveBySession: [String: Bool] = [:]
  private(set) var chatTruncatedBySession: [String: Bool] = [:]
  /// What the comment sheet shows: the host's list with this phone's unanswered writes on top.
  private(set) var commentsBySession: [String: [ChatThreadComment]] = [:]
  private var hostCommentsBySession: [String: [ChatThreadComment]] = [:]
  private var pendingCommentWrites: [String: [LaneShareGuestCommentWrite]] = [:]
  var drafts: [DraftEntry] = []
  var pendingInputsBySession: [String: [LaneShareGuestPendingInput]] = [:]

  // Active Git, PR & Files state (mutated by `LaneShareGuestStore+Tools.swift`)
  var gitChanges: DiffChanges?
  var branchChanges: BranchDiffChanges?
  var recentCommits: [GitCommitSummary] = []
  var lanePr: PrSummary?
  var fileTree: [FileTreeNode] = []

  // Active Terminal state (mutated by `LaneShareGuestStore+Tools.swift`)
  var activeTerminalSessionId: String?
  private(set) var terminalTranscriptBySession: [String: String] = [:]
  private(set) var terminalExitCodeBySession: [String: Int] = [:]

  // Active Move-Chat state (mutated by `LaneShareGuestStore+Move.swift`)
  var moveProgress: LaneShareGuestMoveProgress?
  var moveOutcomeMessage: String?
  var moveWarningMessage: String?
  var moveErrorMessage: String?

  // Active Wake state
  private(set) var wakeResponse: LaneShareWakeResponse?

  // MARK: - Computed Active Session Properties

  var rights: LaneShareRights? { guestState?.rights }

  var role: LaneShareRole? {
    if let rights { return LaneShareRole(preset: rights.matchingPreset?.rawValue) }
    return activeEntry?.role
  }

  var connectionPhase: LaneShareGuestConnectionPhase {
    if guestState?.state == "paused" { return .paused }
    switch connectionState {
    case .idle:
      return .idle
    case .connecting, .retrying:
      return .connecting
    case .connected:
      return .live
    case .hostOffline:
      return .hostAsleep
    case .stopped(let reason, let message):
      switch reason {
      case .paused: return .paused
      case .ended, .notForAccount, .refused, .closed: return .revoked
      case .signedOut, .oldHost, .accessChanged, .untrustedRelay: return .error(message)
      }
    }
  }

  var remainingMessagesToday: Int? { guestState?.limits.messagesLeftToday }
  var remainingMessagesTotal: Int? { guestState?.limits.messagesLeftTotal }
  var dailyResetAt: Double? { guestState?.limits.dailyResetAt }
  var ownerPresence: Bool { guestState?.ownerPresent == true }
  var presentPeople: [LaneShareGuestPresence] { guestState?.present ?? [] }
  var allowedModels: [String] {
    if let models = guestState?.models, !models.isEmpty { return models }
    return guestState?.rights.run.models ?? []
  }
  var allowedReasoningLevels: [String] { guestState?.rights.run.reasoningLevels ?? [] }
  var allowedPermissionModes: [String] { guestState?.rights.run.permissionModes ?? [] }
  var cliTyping: LaneShareCliTyping {
    guestState?.effectiveCliTyping ?? LaneShareCliTyping(available: true, reason: nil)
  }
  var activeLaneName: String {
    let raw = guestState?.lane?.name ?? activeEntry?.laneDisplayName ?? "Shared lane"
    return laneShareDisplayLaneName(raw)
  }
  var activeLaneBranch: String? { guestState?.lane?.branch }
  var activeOwnerName: String { activeEntry?.ownerDisplayName ?? "The owner" }
  var activeMove: LaneShareMoveView? { guestState?.move }

  var chatSessions: [LaneShareGuestSession] {
    sessions.filter { $0.kind == .chat || $0.kind == .subagent }
  }
  var cliSessions: [LaneShareGuestSession] {
    sessions.filter { $0.kind == .cli }
  }
  var shellSessions: [LaneShareGuestSession] {
    sessions.filter { $0.kind == .shell }
  }

  var activeChatSummary: AgentChatSessionSummary? {
    activeChatSessionId.flatMap { chatSummariesBySession[$0] }
  }

  var pendingUpgradeRequest: LaneShareOutgoingRequest? {
    guard let grantId = activeGrantId else { return nil }
    return outgoingRequests.first { $0.grantId == grantId && $0.kind == "upgrade" && $0.state == "pending" }
  }

  // MARK: - Internal & Private Machinery

  @ObservationIgnored private let directory: LaneShareGuestDirectoryClient
  @ObservationIgnored var activeConnection: LaneShareGuestConnection?
  @ObservationIgnored var moveTask: Task<Void, Never>?
  @ObservationIgnored private var refreshTask: Task<Void, Never>?
  @ObservationIgnored private var pendingForceRefresh = false
  @ObservationIgnored private var boundUserId: String?
  @ObservationIgnored var accountEpoch: UInt64 = 0
  @ObservationIgnored private var defaultRightsVersion = 0
  @ObservationIgnored var pendingLandedConfirmationsByGrant: [String: PendingMoveLandedConfirmation] = [:]
  @ObservationIgnored var retryingPendingLandedGrants: Set<String> = []
  @ObservationIgnored var unresolvedPackMoveIdsByGrant: [String: String] = [:]
  @ObservationIgnored private var hostEndedGrants: Set<String> = []
  @ObservationIgnored private var seenOutgoingPendingJoinRequests: [String: LaneShareOutgoingRequest] = [:]
  @ObservationIgnored private var carriedApprovedJoinRequestIds: Set<String> = []
  @ObservationIgnored private var knownActiveGrantIds: Set<String> = []
  @ObservationIgnored private var hasLoadedOnce = false
  @ObservationIgnored private var lastTerminalAppendCapBytes = 512 * 1024

  private static let refreshTTLSeconds: TimeInterval = 300

  init(directory: LaneShareGuestDirectoryClient = .shared) {
    self.directory = directory
  }

  // MARK: - Account Boundary

  /// Synchronizes store state with `AccountService.shared`. Call on sign-in/sign-out or foreground.
  @discardableResult
  func syncAccountBoundary() -> String? {
    let account = AccountService.shared
    let current = account.isSignedIn ? account.identity?.userId : nil
    if current != boundUserId {
      let hadSignedInUser = boundUserId != nil
      clearAllForAccountChange()
      boundUserId = current
      if hadSignedInUser {
        LaneShareGuestPresenter.shared.cancelForAccountChange()
      }
    }
    return current
  }

  func clearAllForAccountChange() {
    accountEpoch &+= 1
    defaultRightsVersion &+= 1
    pendingLandedConfirmationsByGrant.removeAll()
    retryingPendingLandedGrants.removeAll()
    unresolvedPackMoveIdsByGrant.removeAll()
    refreshTask?.cancel()
    refreshTask = nil
    pendingForceRefresh = false
    closeGuestLane()
    given = []
    received = []
    incomingRequests = []
    outgoingRequests = []
    defaultRights = nil
    pendingInvitesUnavailable = false
    isLoading = false
    lastRefreshedAt = nil
    problem = nil
    approvedBanner = nil
    hostEndedGrants.removeAll()
    seenOutgoingPendingJoinRequests.removeAll()
    carriedApprovedJoinRequestIds.removeAll()
    knownActiveGrantIds.removeAll()
    hasLoadedOnce = false
  }

  func dismissApprovedBanner() {
    approvedBanner = nil
  }

  func dismissActiveNotice() {
    activeNotice = nil
  }

  // MARK: - Directory Refresh & Actions

  /// Fetches all directory lists (received, given, incoming requests, outgoing requests)
  /// and default rights concurrently. Also detects when an outgoing pending knock request
  /// transitions to an active grant.
  func refreshAll(force: Bool = false) async {
    guard syncAccountBoundary() != nil else { return }
    if !force,
       let lastRefreshedAt,
       Date().timeIntervalSince(lastRefreshedAt) < Self.refreshTTLSeconds,
       problem == nil {
      return
    }
    if let existing = refreshTask {
      if force { pendingForceRefresh = true }
      await existing.value
      guard force, syncAccountBoundary() != nil else { return }
      if pendingForceRefresh {
        pendingForceRefresh = false
        await refreshAll(force: true)
      } else if let followUp = refreshTask {
        await followUp.value
      }
      return
    }
    let epoch = accountEpoch
    let task = Task { @MainActor [weak self] in
      guard let self else { return }
      self.isLoading = true
      defer {
        if self.accountEpoch == epoch {
          self.isLoading = false
          self.refreshTask = nil
        }
      }

      let previousPendingJoinRequests = self.seenOutgoingPendingJoinRequests
      let previousActiveGrantIds = self.knownActiveGrantIds
      let hadLoadedBefore = self.hasLoadedOnce
      let defaultsVersionAtStart = self.defaultRightsVersion

      async let receivedRes = self.captureResult { try await self.directory.listReceived() }
      async let givenRes = self.captureResult { try await self.directory.listGiven() }
      async let incomingRes = self.captureResult { try await self.directory.listIncomingRequests() }
      async let outgoingRes = self.captureResult { try await self.directory.listOutgoingRequests() }
      async let defaultsRes = self.captureResult { try await self.directory.getDefaultRights() }

      let (rReceived, rGiven, rIncoming, rOutgoing, rDefaults) = await (
        receivedRes, givenRes, incomingRes, outgoingRes, defaultsRes
      )
      guard self.accountEpoch == epoch else { return }

      var firstProblem: LaneShareGuestProblem?

      switch rReceived {
      case .success(let value):
        let adjusted = self.applyingHostEnded(value.shares, fromDirectory: true)
        self.received = adjusted
        self.pendingInvitesUnavailable = value.pendingInvitesUnavailable
        if let activeId = self.activeGrantId,
           let updated = adjusted.first(where: { $0.grantId == activeId }) {
          self.activeEntry = updated
        }
      case .failure(let error):
        firstProblem = firstProblem ?? laneShareGuestProblemFromError(error)
        laneShareGuestStoreLog.warning("refreshAll listReceived failed: \(error.localizedDescription, privacy: .public)")
      }

      switch rGiven {
      case .success(let value):
        self.given = value
      case .failure(let error):
        firstProblem = firstProblem ?? laneShareGuestProblemFromError(error)
        laneShareGuestStoreLog.warning("refreshAll listGiven failed: \(error.localizedDescription, privacy: .public)")
      }

      switch rIncoming {
      case .success(let value):
        self.incomingRequests = value.sorted { ($0.createdAt ?? 0) > ($1.createdAt ?? 0) }
      case .failure(let error):
        firstProblem = firstProblem ?? laneShareGuestProblemFromError(error)
        laneShareGuestStoreLog.warning("refreshAll listIncomingRequests failed: \(error.localizedDescription, privacy: .public)")
      }

      switch rOutgoing {
      case .success(let value):
        self.outgoingRequests = value.sorted { ($0.createdAt ?? 0) > ($1.createdAt ?? 0) }
      case .failure(let error):
        firstProblem = firstProblem ?? laneShareGuestProblemFromError(error)
        laneShareGuestStoreLog.warning("refreshAll listOutgoingRequests failed: \(error.localizedDescription, privacy: .public)")
      }

      switch rDefaults {
      case .success(let value):
        if self.defaultRightsVersion == defaultsVersionAtStart {
          self.defaultRights = value
        }
      case .failure(let error):
        laneShareGuestStoreLog.warning("refreshAll getDefaultRights failed: \(error.localizedDescription, privacy: .public)")
      }

      self.problem = firstProblem
      if firstProblem == nil {
        self.lastRefreshedAt = Date()
      }

      var currentActiveIds = Set(self.activeShares.map(\.grantId))
      var nextPendingJoins = Dictionary(
        uniqueKeysWithValues: self.pendingOutgoingRequests
          .filter { $0.kind == "join" }
          .map { ($0.id, $0) }
      )

      if hadLoadedBefore {
        var matchedRequestId = self.detectApprovedRequestBanner(
          previousPendingJoinRequests: previousPendingJoinRequests,
          previousActiveGrantIds: previousActiveGrantIds,
          currentActiveIds: currentActiveIds
        )
        var unmatchedApproved = self.unmatchedApprovedJoinRequests(
          previousPendingJoinRequests: previousPendingJoinRequests,
          currentActiveIds: currentActiveIds,
          matchedRequestId: matchedRequestId
        )
        // If an outgoing join request transitioned to `approved` between the concurrent
        // `listReceived` and `listOutgoingRequests` reads, its grant may not be in
        // `received` yet. Re-fetch `received` once immediately and keep any still-unseen
        // approved request tracked across one more refresh so the banner still fires.
        if matchedRequestId == nil, !unmatchedApproved.isEmpty {
          if case .success(let freshReceived) = await self.captureResult({ try await self.directory.listReceived() }),
             self.accountEpoch == epoch {
            let adjusted = self.applyingHostEnded(freshReceived.shares, fromDirectory: true)
            self.received = adjusted
            self.pendingInvitesUnavailable = freshReceived.pendingInvitesUnavailable
            if let activeId = self.activeGrantId,
               let updated = adjusted.first(where: { $0.grantId == activeId }) {
              self.activeEntry = updated
            }
            currentActiveIds = Set(self.activeShares.map(\.grantId))
            matchedRequestId = self.detectApprovedRequestBanner(
              previousPendingJoinRequests: previousPendingJoinRequests,
              previousActiveGrantIds: previousActiveGrantIds,
              currentActiveIds: currentActiveIds
            )
            unmatchedApproved = self.unmatchedApprovedJoinRequests(
              previousPendingJoinRequests: previousPendingJoinRequests,
              currentActiveIds: currentActiveIds,
              matchedRequestId: matchedRequestId
            )
          }
          guard self.accountEpoch == epoch else { return }
        }
        var keptCarriedIds: Set<String> = []
        for req in unmatchedApproved {
          if self.carriedApprovedJoinRequestIds.insert(req.id).inserted {
            nextPendingJoins[req.id] = req
            keptCarriedIds.insert(req.id)
          }
        }
        self.carriedApprovedJoinRequestIds = keptCarriedIds
      }

      self.seenOutgoingPendingJoinRequests = nextPendingJoins
      self.knownActiveGrantIds = currentActiveIds
      self.hasLoadedOnce = true
    }
    refreshTask = task
    await task.value
  }

  /// Refreshes only the received list.
  func refreshReceived(force: Bool = true) async {
    guard syncAccountBoundary() != nil else { return }
    let epoch = accountEpoch
    do {
      let result = try await directory.listReceived()
      guard accountEpoch == epoch else { return }
      received = applyingHostEnded(result.shares, fromDirectory: true)
      pendingInvitesUnavailable = result.pendingInvitesUnavailable
      if let activeId = activeGrantId, let updated = received.first(where: { $0.grantId == activeId }) {
        activeEntry = updated
      }
      if hasLoadedOnce, !carriedApprovedJoinRequestIds.isEmpty {
        let carriedRequests = seenOutgoingPendingJoinRequests.filter { carriedApprovedJoinRequestIds.contains($0.key) }
        if let matchedId = detectApprovedRequestBanner(
          previousPendingJoinRequests: carriedRequests,
          previousActiveGrantIds: knownActiveGrantIds,
          currentActiveIds: Set(activeShares.map(\.grantId))
        ) {
          seenOutgoingPendingJoinRequests.removeValue(forKey: matchedId)
          carriedApprovedJoinRequestIds.remove(matchedId)
        }
      }
      if force { lastRefreshedAt = Date() }
      problem = nil
    } catch {
      guard accountEpoch == epoch else { return }
      problem = laneShareGuestProblemFromError(error)
    }
  }

  /// Loads this account's default rights (`laneShare.defaultRights`).
  @discardableResult
  func loadDefaultRights() async -> LaneShareDefaults {
    guard syncAccountBoundary() != nil else { return .fallback }
    let epoch = accountEpoch
    let versionAtStart = defaultRightsVersion
    do {
      let loaded = try await directory.getDefaultRights()
      guard accountEpoch == epoch else { return .fallback }
      if defaultRightsVersion == versionAtStart {
        defaultRights = loaded
        return loaded
      }
      return defaultRights ?? loaded
    } catch {
      laneShareGuestStoreLog.warning("loadDefaultRights failed: \(error.localizedDescription, privacy: .public)")
      return defaultRights ?? .fallback
    }
  }

  /// Saves this account's default rights (`laneShare.defaultRights`).
  func saveDefaultRights(_ defaults: LaneShareDefaults) async throws {
    guard syncAccountBoundary() != nil else {
      throw LaneShareGuestDirectoryError(code: "signed_out", message: "Sign in to change default sharing access.")
    }
    let epoch = accountEpoch
    defaultRightsVersion &+= 1
    let writeVersion = defaultRightsVersion
    try await directory.setDefaultRights(defaults)
    guard accountEpoch == epoch, defaultRightsVersion == writeVersion else { return }
    defaultRightsVersion &+= 1
    defaultRights = defaults
  }

  /// Accepts a pending invite and refreshes the received list.
  @discardableResult
  func acceptInvite(grantId: String) async throws -> LaneShareReceivedEntry {
    guard syncAccountBoundary() != nil else {
      throw LaneShareGuestDirectoryError(code: "signed_out", message: "Sign in to accept this invite.")
    }
    let grant = try await directory.accept(grantId: grantId)
    await refreshAll(force: true)
    return grant
  }

  /// Leaves a shared lane, closes any active connection for it, and refreshes lists.
  func leaveShare(grantId: String) async throws {
    guard syncAccountBoundary() != nil else {
      throw LaneShareGuestDirectoryError(code: "signed_out", message: "Sign in to leave this share.")
    }
    _ = try await directory.leave(grantId: grantId)
    if activeGrantId == grantId {
      closeGuestLane()
    }
    await refreshAll(force: true)
  }

  /// Revokes a given share directly at the account directory (used when the host machine is offline).
  func revokeGivenFromDirectory(grantId: String) async throws {
    guard syncAccountBoundary() != nil else {
      throw LaneShareGuestDirectoryError(code: "signed_out", message: "Sign in to stop sharing.")
    }
    _ = try await directory.revokeGiven(grantId: grantId)
    given.removeAll { $0.grantId == grantId }
    await refreshAll(force: true)
  }

  /// Denies an incoming request directly at the account directory (used when the host machine is offline).
  func denyRequestFromDirectory(requestId: String) async throws {
    guard syncAccountBoundary() != nil else {
      throw LaneShareGuestDirectoryError(code: "signed_out", message: "Sign in to deny this request.")
    }
    try await directory.denyRequest(requestId: requestId)
    incomingRequests.removeAll { $0.id == requestId }
    await refreshAll(force: true)
  }

  func visitLink(token: String) async throws -> LaneShareLinkVisit {
    guard syncAccountBoundary() != nil else {
      throw LaneShareGuestDirectoryError(code: "signed_out", message: "Sign in to open this share link.")
    }
    return try await directory.visitLink(token: token)
  }

  func joinLink(token: String, note: String? = nil) async throws -> LaneShareJoinLinkResult {
    guard syncAccountBoundary() != nil else {
      throw LaneShareGuestDirectoryError(code: "signed_out", message: "Sign in to join this shared lane.")
    }
    let result = try await directory.joinLink(token: token, note: note)
    await refreshAll(force: true)
    return result
  }

  func withdrawRequest(requestId: String) async throws {
    guard syncAccountBoundary() != nil else {
      throw LaneShareGuestDirectoryError(code: "signed_out", message: "Sign in to withdraw this request.")
    }
    _ = try await directory.withdrawRequest(requestId: requestId)
    outgoingRequests.removeAll { $0.id == requestId }
    seenOutgoingPendingJoinRequests.removeValue(forKey: requestId)
    await refreshAll(force: true)
  }

  // MARK: - Active Guest Lane Lifecycle

  /// Opens and connects to a shared lane for `grantId`.
  func openGuestLane(grantId rawGrantId: String) async {
    guard syncAccountBoundary() != nil else {
      connectionState = .stopped(reason: .signedOut, message: "Sign in to your \(Brand.name) account to open shared lanes.")
      return
    }
    let grantId = rawGrantId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard LaneShareValidation.isValidGrantId(grantId) else {
      connectionState = .stopped(reason: .refused, message: "That lane share link is not valid.")
      return
    }
    if activeGrantId == grantId, activeConnection != nil {
      activeConnection?.start()
      return
    }

    closeGuestLane()
    activeGrantId = grantId
    connectionState = .connecting(attempt: 1)

    let epoch = accountEpoch
    var entry = received.first { $0.grantId == grantId }
    if entry == nil {
      do {
        let opened = try await directory.openGrant(grantId: grantId)
        guard accountEpoch == epoch, activeGrantId == grantId else { return }
        switch opened.role {
        case .giver:
          connectionState = .stopped(reason: .refused, message: "This is your own share. Open it from Shared by me.")
          return
        case .none:
          connectionState = .stopped(reason: .notForAccount, message: "This share is not for this account.")
          return
        case .invitee, .receiver:
          entry = opened.grant
        }
      } catch {
        guard accountEpoch == epoch, activeGrantId == grantId else { return }
        let p = laneShareGuestProblemFromError(error)
        connectionState = .stopped(reason: p.code == "signed_out" ? .signedOut : .refused, message: p.message)
        return
      }
    }

    guard let resolved = entry, !resolved.laneId.isEmpty else {
      connectionState = .stopped(reason: .notForAccount, message: "This share is not for this account.")
      return
    }
    activeEntry = resolved
    if resolved.state == "pending" {
      // Wait for user to accept the pending invite before dialing.
      connectionState = .idle
      return
    }
    if resolved.state != "active" {
      connectionState = .stopped(reason: .ended, message: "This share has ended.")
      return
    }

    connectToEntry(resolved)
  }

  /// Disconnects and clears all per-lane active session state.
  func closeGuestLane() {
    moveTask?.cancel()
    moveTask = nil
    activeConnection?.stop()
    activeConnection = nil
    activeGrantId = nil
    activeEntry = nil
    connectionState = .idle
    guestState = nil
    activeNotice = nil
    sessions = []
    activeChatSessionId = nil
    chatSummariesBySession = [:]
    chatEventsBySession = [:]
    chatTurnActiveBySession = [:]
    chatTruncatedBySession = [:]
    commentsBySession = [:]
    hostCommentsBySession = [:]
    pendingCommentWrites = [:]
    drafts = []
    pendingInputsBySession = [:]
    gitChanges = nil
    branchChanges = nil
    recentCommits = []
    lanePr = nil
    fileTree = []
    activeTerminalSessionId = nil
    terminalTranscriptBySession = [:]
    terminalExitCodeBySession = [:]
    moveProgress = nil
    moveOutcomeMessage = nil
    moveWarningMessage = nil
    moveErrorMessage = nil
    wakeResponse = nil
  }

  /// Forces an immediate reconnect of the active guest lane.
  func reconnectActiveLane() {
    if let activeConnection {
      activeConnection.reconnect()
    } else if let grantId = activeGrantId {
      Task { await openGuestLane(grantId: grantId) }
    }
  }

  /// Leaves the currently open shared lane.
  func leaveActiveShare() async throws {
    guard let grantId = activeGrantId else { return }
    try await leaveShare(grantId: grantId)
  }

  private func connectToEntry(_ entry: LaneShareReceivedEntry) {
    let conn = LaneShareGuestConnection(grantId: entry.grantId, laneId: entry.laneId, directory: directory)
    conn.onStateChange = { [weak self, weak conn] nextState in
      guard let self, let conn, self.activeConnection === conn else { return }
      let wasConnected = self.connectionState.isConnected
      self.connectionState = nextState
      if nextState.isConnected {
        Task {
          await self.retryPendingMoveLandedIfNeeded()
          await self.refreshGuestState()
        }
        if !wasConnected {
          if let chatId = self.activeChatSessionId { conn.subscribeChat(sessionId: chatId) }
          if let termId = self.activeTerminalSessionId { conn.subscribeTerminal(sessionId: termId) }
        }
      }
      if case .stopped(let reason, _) = nextState {
        if reason == .ended {
          self.hostEndedGrants.insert(entry.grantId)
          self.received = self.applyingHostEnded(self.received, fromDirectory: false)
        }
        if reason != .paused {
          Task { await self.refreshReceived(force: true) }
        }
      }
    }
    conn.onSessionsChange = { [weak self, weak conn] nextSessions in
      guard let self, let conn, self.activeConnection === conn else { return }
      self.sessions = nextSessions
      // Re-subscribe active chat/terminal if still present after reconnect, or clear stale selection.
      if let chatId = self.activeChatSessionId {
        if nextSessions.contains(where: { $0.sessionId == chatId }) {
          conn.subscribeChat(sessionId: chatId)
        } else {
          self.activeChatSessionId = nil
        }
      }
      if let termId = self.activeTerminalSessionId {
        if nextSessions.contains(where: { $0.sessionId == termId }) {
          conn.subscribeTerminal(sessionId: termId)
        } else {
          self.activeTerminalSessionId = nil
        }
      }
    }
    conn.onChatSnapshot = { [weak self, weak conn] snapshot in
      guard let self, let conn, self.activeConnection === conn else { return }
      self.chatEventsBySession[snapshot.sessionId] = snapshot.events
      if let turnActive = snapshot.turnActive {
        self.chatTurnActiveBySession[snapshot.sessionId] = turnActive
      }
      self.chatTruncatedBySession[snapshot.sessionId] = snapshot.truncated
      if let comments = snapshot.threadComments {
        self.setHostComments(comments, sessionId: snapshot.sessionId)
      }
    }
    conn.onThreadComments = { [weak self, weak conn] sessionId, comments in
      guard let self, let conn, self.activeConnection === conn else { return }
      self.setHostComments(comments, sessionId: sessionId)
    }
    conn.onChatEvent = { [weak self, weak conn] envelope in
      guard let self, let conn, self.activeConnection === conn else { return }
      var events = self.chatEventsBySession[envelope.sessionId] ?? []
      if !events.contains(where: { $0.id == envelope.id }) {
        events.append(envelope)
        self.chatEventsBySession[envelope.sessionId] = events
      }
      switch envelope.event {
      case .status(let turnStatus, _, _):
        self.chatTurnActiveBySession[envelope.sessionId] = (turnStatus == .started)
        if turnStatus != .started {
          Task { await self.refreshPendingInputs(sessionId: envelope.sessionId) }
        }
      case .done:
        self.chatTurnActiveBySession[envelope.sessionId] = false
        Task {
          await self.refreshGuestState()
          await self.refreshPendingInputs(sessionId: envelope.sessionId)
        }
      case .approvalRequest, .pendingInputResolved, .structuredQuestion:
        Task { await self.refreshPendingInputs(sessionId: envelope.sessionId) }
      default:
        break
      }
    }
    conn.onTerminalEvent = { [weak self, weak conn] event in
      guard let self, let conn, self.activeConnection === conn else { return }
      switch event {
      case .snapshot(let sessionId, let transcript, let delta):
        if delta, let existing = self.terminalTranscriptBySession[sessionId] {
          self.terminalTranscriptBySession[sessionId] = Self.boundedTerminalText(existing + transcript, cap: self.lastTerminalAppendCapBytes)
        } else {
          self.terminalTranscriptBySession[sessionId] = Self.boundedTerminalText(transcript, cap: self.lastTerminalAppendCapBytes)
        }
      case .data(let sessionId, let data):
        let existing = self.terminalTranscriptBySession[sessionId] ?? ""
        self.terminalTranscriptBySession[sessionId] = Self.boundedTerminalText(existing + data, cap: self.lastTerminalAppendCapBytes)
      case .exit(let sessionId, let exitCode):
        if let exitCode {
          self.terminalExitCodeBySession[sessionId] = exitCode
        }
      }
    }
    conn.onAccessChanged = { [weak self, weak conn] in
      guard let self, let conn, self.activeConnection === conn else { return }
      let before = self.guestState
      Task {
        await self.refreshGuestState(withSessions: true)
        guard self.activeConnection === conn else { return }
        if let notice = Self.accessChangeNotice(before: before, after: self.guestState, ownerLabel: self.activeOwnerName) {
          self.activeNotice = LaneShareGuestProblem(code: "lane_share_rights_changed", message: notice)
        }
      }
    }
    conn.onGuestStateChanged = { [weak self, weak conn] in
      guard let self, let conn, self.activeConnection === conn else { return }
      Task { await self.refreshGuestState(withSessions: true) }
    }

    if let pending = pendingLandedConfirmationsByGrant[entry.grantId] {
      moveWarningMessage = "Saved on \(pending.destinationName), waiting for owner confirmation."
    }
    activeConnection = conn
    conn.start()
  }

  /// Refreshes `laneShare.getGuestState` (and optionally `work.listSessions`).
  func refreshGuestState(withSessions: Bool = false) async {
    guard let conn = activeConnection, conn.state.isConnected else { return }
    do {
      let next = try await conn.getGuestState()
      guard activeConnection === conn else { return }
      guestState = next
      if withSessions {
        do {
          _ = try await conn.refreshSessions()
        } catch {
          laneShareGuestStoreLog.warning("refreshGuestState refreshSessions failed: \(error.localizedDescription, privacy: .public)")
        }
      }
    } catch {
      laneShareGuestStoreLog.warning("refreshGuestState failed: \(error.localizedDescription, privacy: .public)")
    }
  }

  @discardableResult
  func refreshSessions() async throws -> [LaneShareGuestSession] {
    let conn = try requireActiveConnection()
    return try await conn.refreshSessions()
  }

  // MARK: - Wake & Upgrade

  /// Requests to wake the sleeping host / cloud lane (`POST /lane-shares/:grantId/wake`).
  @discardableResult
  func requestWake() async throws -> LaneShareWakeResponse {
    guard let grantId = activeGrantId else {
      throw LaneShareGuestDirectoryError(code: "invalid_args", message: "No shared lane is open.")
    }
    let epoch = accountEpoch
    let response = try await directory.wake(grantId: grantId)
    guard activeGrantId == grantId, accountEpoch == epoch else { return response }
    wakeResponse = response
    if response.outcome == .woken || response.outcome == .awake {
      reconnectActiveLane()
    } else if response.outcome == .asked {
      await refreshAll(force: true)
    }
    return response
  }

  /// Asks the owner for a higher role on the active share (`POST /lane-shares/:grantId/knock`).
  @discardableResult
  func requestUpgrade(role: LaneShareRole, note: String? = nil) async throws -> LaneShareOutgoingRequest {
    guard let grantId = activeGrantId else {
      throw LaneShareGuestDirectoryError(code: "invalid_args", message: "No shared lane is open.")
    }
    let made = try await directory.requestUpgrade(grantId: grantId, wantedPreset: role.preset.rawValue, note: note)
    await refreshAll(force: true)
    return made
  }

  // MARK: - Internal & Private Helpers

  func requireActiveConnection() throws -> LaneShareGuestConnection {
    guard let conn = activeConnection, conn.state.isConnected else {
      throw LaneShareGuestDirectoryError(
        code: "lane_share_not_connected",
        message: "Not sent: the owner's computer is not connected."
      )
    }
    return conn
  }

  private func captureResult<T>(_ work: () async throws -> T) async -> Result<T, Error> {
    do {
      return .success(try await work())
    } catch {
      return .failure(error)
    }
  }

  private func applyingHostEnded(_ shares: [LaneShareReceivedEntry], fromDirectory: Bool) -> [LaneShareReceivedEntry] {
    guard !hostEndedGrants.isEmpty else { return shares }
    return shares.map { row in
      guard hostEndedGrants.contains(row.grantId) else { return row }
      if row.state != "active" {
        if fromDirectory { hostEndedGrants.remove(row.grantId) }
        return row
      }
      var copy = row
      copy.state = "ended"
      return copy
    }
  }

  @discardableResult
  private func detectApprovedRequestBanner(
    previousPendingJoinRequests: [String: LaneShareOutgoingRequest],
    previousActiveGrantIds: Set<String>,
    currentActiveIds: Set<String>
  ) -> String? {
    guard !previousPendingJoinRequests.isEmpty else { return nil }
    // Case 1: An outgoing join request explicitly transitioned to `approved` with `resultGrantId`.
    if let approved = outgoingRequests.first(where: {
      $0.kind == "join"
        && previousPendingJoinRequests[$0.id] != nil
        && $0.state == "approved"
        && ($0.resultGrantId.map { currentActiveIds.contains($0) } ?? false)
    }), let grantId = approved.resultGrantId {
      approvedBanner = LaneShareGuestApprovalBanner(
        grantId: grantId,
        laneLabel: approved.laneDisplayName,
        giverLabel: approved.ownerDisplayName,
        requestId: approved.id
      )
      return approved.id
    }
    // Case 2: A previously pending join request disappeared (not denied/withdrawn/expired)
    // AND a newly active share appeared matching that join request's lane.
    let newlyActiveIds = currentActiveIds.subtracting(previousActiveGrantIds)
    guard !newlyActiveIds.isEmpty else { return nil }
    let outgoingById = Dictionary(uniqueKeysWithValues: outgoingRequests.map { ($0.id, $0) })
    let vanishedJoins = previousPendingJoinRequests.values.filter { prev in
      guard let current = outgoingById[prev.id] else { return true }
      return current.state == "approved"
    }
    guard !vanishedJoins.isEmpty else { return nil }
    for newId in newlyActiveIds {
      guard let entry = activeShares.first(where: { $0.grantId == newId }) else { continue }
      if let matched = vanishedJoins.first(where: { req in
        if let resultId = req.resultGrantId { return resultId == entry.grantId }
        if !req.laneId.isEmpty { return req.laneId == entry.laneId }
        return req.laneDisplayName == entry.laneDisplayName && req.ownerDisplayName == entry.ownerDisplayName
      }) {
        approvedBanner = LaneShareGuestApprovalBanner(
          grantId: entry.grantId,
          laneLabel: entry.laneDisplayName,
          giverLabel: entry.ownerDisplayName,
          requestId: matched.id
        )
        return matched.id
      }
    }
    return nil
  }

  private func unmatchedApprovedJoinRequests(
    previousPendingJoinRequests: [String: LaneShareOutgoingRequest],
    currentActiveIds: Set<String>,
    matchedRequestId: String?
  ) -> [LaneShareOutgoingRequest] {
    guard !previousPendingJoinRequests.isEmpty else { return [] }
    return outgoingRequests.filter { req in
      req.kind == "join"
        && previousPendingJoinRequests[req.id] != nil
        && req.state == "approved"
        && req.id != matchedRequestId
        && !(req.resultGrantId.map { currentActiveIds.contains($0) } ?? false)
    }
  }

  private static func accessChangeNotice(
    before: LaneShareGuestState?,
    after: LaneShareGuestState?,
    ownerLabel: String
  ) -> String? {
    guard let before, let after else { return nil }
    if before.state != after.state {
      return after.state == "paused" ? "\(ownerLabel) paused this lane." : "\(ownerLabel) opened this lane again."
    }
    if before.rights.sameRights(after.rights) { return nil }
    let level = after.rights.matchingPreset.map { "\($0.title) access" } ?? "custom access"
    return "\(ownerLabel) changed your access. You now have \(level)."
  }

  // MARK: - Comments

  func setHostComments(_ comments: [ChatThreadComment], sessionId: String) {
    hostCommentsBySession[sessionId] = comments
    showComments(sessionId: sessionId)
  }

  /// Shows a comment write at once and sends it. The host's list can change
  /// while it is out: the write stays on top of it, and a failed write leaves
  /// nothing but the host's list.
  func writeComment(
    _ change: LaneShareGuestCommentWrite.Change,
    sessionId: String,
    action: String,
    args: [String: Any]
  ) async throws {
    let conn = try requireActiveConnection()
    let grantId = activeGrantId
    let epoch = accountEpoch
    let write = LaneShareGuestCommentWrite(change: change)
    pendingCommentWrites[sessionId, default: []].append(write)
    showComments(sessionId: sessionId)
    defer {
      pendingCommentWrites[sessionId]?.removeAll { $0.id == write.id }
      showComments(sessionId: sessionId)
    }
    let raw = try await conn.sendCommand(action: action, args: args)
    guard activeGrantId == grantId, accountEpoch == epoch, activeConnection === conn else { return }
    var host = hostCommentsBySession[sessionId] ?? []
    if case .delete(let id) = change {
      host.removeAll { $0.id == id }
    } else {
      let saved = try LaneShareGuestConnection.decode(raw, as: ChatThreadComment.self)
      if let index = host.firstIndex(where: { $0.id == saved.id }) {
        host[index] = saved
      } else if case .create = change {
        host.append(saved)
      }
    }
    hostCommentsBySession[sessionId] = host
  }

  private func showComments(sessionId: String) {
    let writes = pendingCommentWrites[sessionId] ?? []
    guard hostCommentsBySession[sessionId] != nil || !writes.isEmpty || commentsBySession[sessionId] != nil else { return }
    commentsBySession[sessionId] = writes.reduce(into: hostCommentsBySession[sessionId] ?? []) { list, write in
      switch write.change {
      case .create(let comment):
        if !list.contains(where: { $0.clientId == comment.clientId }) { list.append(comment) }
      case .edit(let id, let body):
        if let index = list.firstIndex(where: { $0.id == id }) { list[index].body = body }
      case .delete(let id):
        list.removeAll { $0.id == id }
      }
    }
  }

  private static func boundedTerminalText(_ text: String, cap: Int) -> String {
    guard text.utf8.count > cap else { return text }
    return String(text.suffix(cap / 2))
  }
}

/// One comment write of this phone the host has not answered.
struct LaneShareGuestCommentWrite {
  enum Change {
    case create(ChatThreadComment)
    case edit(id: String, body: String)
    case delete(id: String)
  }

  let id = UUID()
  let change: Change
}
