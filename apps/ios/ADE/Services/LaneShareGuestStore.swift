import Foundation
import os
import Security

private let laneShareGuestStoreLog = Logger(subsystem: "com.ade.ios", category: "laneShareGuestStore")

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

  /// Concise Hub banner summary ONLY when incoming invites or incoming knock requests need action.
  /// Always `nil` when only outgoing requests exist. An invite is never called a request:
  /// "2 invites", "2 join requests", "1 invite · 1 request".
  var hubActionSummary: String? {
    let invites = pendingInvites.count
    let incoming = pendingIncomingRequests
    let requests = incoming.count
    guard invites + requests > 0 else { return nil }
    func plural(_ count: Int, _ noun: String) -> String { "\(count) \(noun)\(count == 1 ? "" : "s")" }
    if requests == 0 { return invites == 1 ? "1 invite to review" : plural(invites, "invite") }
    if invites == 0 {
      return plural(requests, incoming.allSatisfy { $0.kind == "join" } ? "join request" : "sharing request")
    }
    return "\(plural(invites, "invite")) · \(plural(requests, "request"))"
  }

  // MARK: - Active Guest Lane Session State

  private(set) var activeGrantId: String?
  private(set) var activeEntry: LaneShareReceivedEntry?
  private(set) var connectionState: LaneShareGuestConnectionState = .idle
  private(set) var guestState: LaneShareGuestState?
  private(set) var activeNotice: LaneShareGuestProblem?
  private(set) var sessions: [LaneShareGuestSession] = []

  // Active Chat state
  private(set) var activeChatSessionId: String?
  private(set) var chatSummariesBySession: [String: AgentChatSessionSummary] = [:]
  private(set) var chatEventsBySession: [String: [AgentChatEventEnvelope]] = [:]
  private(set) var chatTurnActiveBySession: [String: Bool] = [:]
  private(set) var chatTruncatedBySession: [String: Bool] = [:]
  private(set) var commentsBySession: [String: [ChatThreadComment]] = [:]
  private(set) var drafts: [DraftEntry] = []
  private(set) var pendingInputsBySession: [String: [LaneShareGuestPendingInput]] = [:]

  // Active Git, PR & Files state
  private(set) var gitChanges: DiffChanges?
  private(set) var branchChanges: BranchDiffChanges?
  private(set) var recentCommits: [GitCommitSummary] = []
  private(set) var lanePr: PrSummary?
  private(set) var fileTree: [FileTreeNode] = []

  // Active Terminal state
  private(set) var activeTerminalSessionId: String?
  private(set) var terminalTranscriptBySession: [String: String] = [:]
  private(set) var terminalExitCodeBySession: [String: Int] = [:]

  // Active Move-Chat state
  private(set) var moveProgress: LaneShareGuestMoveProgress?
  private(set) var moveOutcomeMessage: String?
  private(set) var moveErrorMessage: String?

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
    guestState?.lane?.name ?? activeEntry?.laneDisplayName ?? "Shared lane"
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

  // MARK: - Private Machinery

  @ObservationIgnored private let directory: LaneShareGuestDirectoryClient
  @ObservationIgnored private var activeConnection: LaneShareGuestConnection?
  @ObservationIgnored private var moveTask: Task<Void, Never>?
  @ObservationIgnored private var refreshTask: Task<Void, Never>?
  @ObservationIgnored private var boundUserId: String?
  @ObservationIgnored private var accountEpoch: UInt64 = 0
  @ObservationIgnored private var hostEndedGrants: Set<String> = []
  @ObservationIgnored private var seenOutgoingPendingIds: Set<String> = []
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
      clearAllForAccountChange()
      boundUserId = current
    }
    return current
  }

  func clearAllForAccountChange() {
    accountEpoch &+= 1
    refreshTask?.cancel()
    refreshTask = nil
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
    seenOutgoingPendingIds.removeAll()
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
  /// concurrently. Also detects when an outgoing pending knock request transitions to an active grant.
  func refreshAll(force: Bool = false) async {
    guard syncAccountBoundary() != nil else { return }
    if !force,
       let lastRefreshedAt,
       Date().timeIntervalSince(lastRefreshedAt) < Self.refreshTTLSeconds,
       problem == nil {
      return
    }
    if let existing = refreshTask {
      await existing.value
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

      let previousPendingRequestIds = self.seenOutgoingPendingIds
      let previousActiveGrantIds = self.knownActiveGrantIds
      let hadLoadedBefore = self.hasLoadedOnce

      async let receivedRes = self.captureResult { try await self.directory.listReceived() }
      async let givenRes = self.captureResult { try await self.directory.listGiven() }
      async let incomingRes = self.captureResult { try await self.directory.listIncomingRequests() }
      async let outgoingRes = self.captureResult { try await self.directory.listOutgoingRequests() }

      let (rReceived, rGiven, rIncoming, rOutgoing) = await (receivedRes, givenRes, incomingRes, outgoingRes)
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

      self.problem = firstProblem
      if firstProblem == nil {
        self.lastRefreshedAt = Date()
      }

      let currentActiveIds = Set(self.activeShares.map(\.grantId))
      let currentPendingIds = Set(self.pendingOutgoingRequests.map(\.id))

      if hadLoadedBefore {
        self.detectApprovedRequestBanner(
          previousPendingRequestIds: previousPendingRequestIds,
          previousActiveGrantIds: previousActiveGrantIds,
          currentActiveIds: currentActiveIds
        )
      }

      self.seenOutgoingPendingIds = currentPendingIds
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
    do {
      let loaded = try await directory.getDefaultRights()
      guard accountEpoch == epoch else { return .fallback }
      defaultRights = loaded
      return loaded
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
    try await directory.setDefaultRights(defaults)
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
    seenOutgoingPendingIds.remove(requestId)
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
        Task { await self.refreshGuestState() }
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
      // Re-subscribe active chat/terminal if still present after reconnect.
      if let chatId = self.activeChatSessionId,
         nextSessions.contains(where: { $0.sessionId == chatId }) {
        conn.subscribeChat(sessionId: chatId)
      }
      if let termId = self.activeTerminalSessionId,
         nextSessions.contains(where: { $0.sessionId == termId }) {
        conn.subscribeTerminal(sessionId: termId)
      }
    }
    conn.onChatSnapshot = { [weak self, weak conn] snapshot in
      guard let self, let conn, self.activeConnection === conn else { return }
      self.chatEventsBySession[snapshot.sessionId] = snapshot.events
      if let turnActive = snapshot.turnActive {
        self.chatTurnActiveBySession[snapshot.sessionId] = turnActive
      }
      self.chatTruncatedBySession[snapshot.sessionId] = snapshot.truncated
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
      case .done:
        self.chatTurnActiveBySession[envelope.sessionId] = false
        Task { await self.refreshGuestState() }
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
        _ = try? await conn.refreshSessions()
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

  // MARK: - Chats (Subscriptions, Feedback, Collaborate, Decide)

  func selectChatSession(_ sessionId: String?) {
    if let previous = activeChatSessionId, previous != sessionId {
      activeConnection?.unsubscribeChat(sessionId: previous)
    }
    activeChatSessionId = sessionId
    guard let sessionId, let conn = activeConnection else { return }
    conn.subscribeChat(sessionId: sessionId)
    Task {
      await loadChatSummary(sessionId: sessionId)
      await refreshComments(sessionId: sessionId)
      await refreshPendingInputs(sessionId: sessionId)
      if rights?.speak.drafts == true {
        await refreshDrafts()
      }
    }
  }

  @discardableResult
  func loadChatSummary(sessionId: String) async -> AgentChatSessionSummary? {
    guard let conn = activeConnection, conn.state.isConnected else { return nil }
    guard let summary = try? await conn.sendDecodableCommand(
      action: "chat.getSummary",
      args: ["sessionId": sessionId],
      as: AgentChatSessionSummary.self
    ) else { return nil }
    chatSummariesBySession[sessionId] = summary
    return summary
  }

  func loadChatHistory(sessionId: String) {
    activeConnection?.requestChatHistory(sessionId: sessionId)
  }

  func refreshComments(sessionId: String) async {
    guard let conn = activeConnection, conn.state.isConnected else { return }
    guard let raw = try? await conn.sendCommand(action: "chat.listThreadComments", args: ["sessionId": sessionId]),
          let list = raw as? [Any] else { return }
    let decoded = list.compactMap { try? LaneShareGuestConnection.decode($0, as: ChatThreadComment.self) }
    commentsBySession[sessionId] = decoded
  }

  func createComment(
    sessionId: String,
    messageKey: String,
    messageExcerpt: String,
    quote: String,
    prefix: String = "",
    suffix: String = "",
    body: String
  ) async throws {
    let conn = try requireActiveConnection()
    _ = try await conn.sendCommand(
      action: "chat.createThreadComment",
      args: [
        "sessionId": sessionId,
        "messageKey": messageKey,
        "messageExcerpt": messageExcerpt,
        "anchor": ["kind": "text", "quote": quote, "prefix": prefix, "suffix": suffix],
        "body": body,
      ]
    )
    await refreshComments(sessionId: sessionId)
  }

  func updateComment(sessionId: String, commentId: String, body: String) async throws {
    let conn = try requireActiveConnection()
    _ = try await conn.sendCommand(
      action: "chat.updateThreadComment",
      args: ["sessionId": sessionId, "commentId": commentId, "body": body]
    )
    await refreshComments(sessionId: sessionId)
  }

  func deleteComment(sessionId: String, commentId: String) async throws {
    let conn = try requireActiveConnection()
    _ = try await conn.sendCommand(
      action: "chat.deleteThreadComment",
      args: ["sessionId": sessionId, "commentId": commentId]
    )
    commentsBySession[sessionId]?.removeAll { $0.id == commentId }
    await refreshComments(sessionId: sessionId)
  }

  func refreshDrafts() async {
    guard let conn = activeConnection, conn.state.isConnected, rights?.speak.drafts == true else { return }
    guard let raw = try? await conn.sendCommand(action: "chat.listDrafts") else { return }
    let rows: [Any]
    if let arr = raw as? [Any] {
      rows = arr
    } else if let dict = raw as? [String: Any], let arr = dict["drafts"] as? [Any] {
      rows = arr
    } else {
      rows = []
    }
    drafts = rows.compactMap { try? LaneShareGuestConnection.decode($0, as: DraftEntry.self) }
  }

  func createDraft(originSessionId: String, text: String) async throws {
    let conn = try requireActiveConnection()
    _ = try await conn.sendCommand(
      action: "chat.createDraft",
      args: ["originSessionId": originSessionId, "text": text]
    )
    await refreshDrafts()
  }

  func updateDraft(draftId: String, text: String) async throws {
    let conn = try requireActiveConnection()
    _ = try await conn.sendCommand(
      action: "chat.updateDraft",
      args: ["id": draftId, "text": text]
    )
    await refreshDrafts()
  }

  func deleteDraft(draftId: String) async throws {
    let conn = try requireActiveConnection()
    _ = try await conn.sendCommand(
      action: "chat.deleteDraft",
      args: ["id": draftId]
    )
    drafts.removeAll { $0.id == draftId }
    await refreshDrafts()
  }

  /// Sends a message to a shared chat.
  /// Mirrors `laneShareGuestAgentChatApi.ts`:
  /// - If `speak.send` is off and `speak.drafts` is on, saves a draft instead and returns `true`.
  /// - If the host refuses with a model/mode lock and `speak.drafts` is on, falls back to saving
  ///   a draft so the guest's text is never lost, and returns `true`.
  /// - Returns `false` when sent as a live turn.
  @discardableResult
  func sendMessage(sessionId: String, text: String) async throws -> Bool {
    let conn = try requireActiveConnection()
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }

    if let rights, !rights.speak.send, rights.speak.drafts {
      try await createDraft(originSessionId: sessionId, text: trimmed)
      return true
    }

    let sendId = "lsg-\(Int64(Date().timeIntervalSince1970 * 1000))-\(UUID().uuidString.prefix(8))"
    do {
      _ = try await conn.sendCommand(
        action: "chat.send",
        args: ["sessionId": sessionId, "text": trimmed, "clientSendId": sendId]
      )
      await refreshGuestState()
      return false
    } catch {
      let code = (error as NSError).userInfo["ADEErrorCode"] as? String
      if (code == "lane_share_model_locked" || code == "lane_share_permission_locked"),
         rights?.speak.drafts == true {
        try await createDraft(originSessionId: sessionId, text: trimmed)
        activeNotice = LaneShareGuestProblem(
          code: code,
          message: "Saved as a draft for \(activeOwnerName) because this chat's model or mode is locked."
        )
        return true
      }
      throw error
    }
  }

  /// Steers a running turn (or saves a draft when only drafts are allowed).
  @discardableResult
  func steerMessage(sessionId: String, text: String, dispatchMode: String? = nil) async throws -> Bool {
    let conn = try requireActiveConnection()
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }

    if let rights, !rights.speak.send, !rights.speak.steer, rights.speak.drafts {
      try await createDraft(originSessionId: sessionId, text: trimmed)
      return true
    }

    var args: [String: Any] = ["sessionId": sessionId, "text": trimmed]
    if let dispatchMode { args["dispatchMode"] = dispatchMode }
    do {
      _ = try await conn.sendCommand(action: "chat.steer", args: args)
      await refreshGuestState()
      return false
    } catch {
      let code = (error as NSError).userInfo["ADEErrorCode"] as? String
      if (code == "lane_share_model_locked" || code == "lane_share_permission_locked"),
         rights?.speak.drafts == true {
        try await createDraft(originSessionId: sessionId, text: trimmed)
        return true
      }
      throw error
    }
  }

  func interruptTurn(sessionId: String) async throws {
    let conn = try requireActiveConnection()
    _ = try await conn.sendCommand(action: "chat.interrupt", args: ["sessionId": sessionId])
  }

  func cancelSteer(sessionId: String, steerId: String) async throws {
    let conn = try requireActiveConnection()
    _ = try await conn.sendCommand(action: "chat.cancelSteer", args: ["sessionId": sessionId, "steerId": steerId])
  }

  /// Starts a new chat in the shared lane using an owner-allowed model/reasoning/mode (`chat.create`).
  @discardableResult
  func startNewChat(
    provider: String? = nil,
    modelId: String? = nil,
    reasoningEffort: String? = nil,
    permissionMode: String? = nil
  ) async throws -> LaneShareGuestSession {
    let conn = try requireActiveConnection()
    var args: [String: Any] = [:]
    if let provider, !provider.isEmpty { args["provider"] = provider }
    if let modelId, !modelId.isEmpty { args["modelId"] = modelId }
    if let reasoningEffort, !reasoningEffort.isEmpty { args["reasoningEffort"] = reasoningEffort }
    if let permissionMode, !permissionMode.isEmpty { args["permissionMode"] = permissionMode }

    let raw = try await conn.sendCommand(action: "chat.create", args: args)
    let dict = raw as? [String: Any]
    let sessionId = (dict?["sessionId"] as? String) ?? (dict?["id"] as? String)
    let refreshed = try await conn.refreshSessions()
    guard let sessionId, !sessionId.isEmpty else {
      throw LaneShareGuestDirectoryError(code: "command_failed", message: "The owner's computer did not start the chat.")
    }
    if let found = refreshed.first(where: { $0.sessionId == sessionId }) {
      selectChatSession(found.sessionId)
      return found
    }
    let fallback = LaneShareGuestSession(
      sessionId: sessionId,
      laneId: conn.laneId,
      kind: .chat,
      title: (dict?["title"] as? String) ?? "New chat",
      status: "idle",
      active: false,
      toolType: "agent_chat",
      parentSessionId: nil,
      startedAt: nil,
      modelId: modelId,
      permissionMode: permissionMode
    )
    selectChatSession(fallback.sessionId)
    return fallback
  }

  func updateChatSettings(
    sessionId: String,
    modelId: String? = nil,
    reasoningEffort: String? = nil,
    permissionMode: String? = nil
  ) async throws {
    let conn = try requireActiveConnection()
    var args: [String: Any] = ["sessionId": sessionId]
    if let modelId, !(rights?.run.models.isEmpty ?? true) { args["modelId"] = modelId }
    if let reasoningEffort, !(rights?.run.reasoningLevels.isEmpty ?? true) { args["reasoningEffort"] = reasoningEffort }
    if let permissionMode, !(rights?.run.permissionModes.isEmpty ?? true) { args["permissionMode"] = permissionMode }
    guard args.count > 1 else { return }
    _ = try await conn.sendCommand(action: "chat.updateSession", args: args)
    await loadChatSummary(sessionId: sessionId)
  }

  func refreshPendingInputs(sessionId: String) async {
    guard let conn = activeConnection, conn.state.isConnected else { return }
    guard let raw = try? await conn.sendCommand(action: "chat.listPendingInputs", args: ["sessionId": sessionId]) else { return }
    let items: [Any]
    if let arr = raw as? [Any] {
      items = arr
    } else if let dict = raw as? [String: Any], let arr = dict["items"] as? [Any] {
      items = arr
    } else {
      items = []
    }
    pendingInputsBySession[sessionId] = items.compactMap {
      try? LaneShareGuestConnection.decode($0, as: LaneShareGuestPendingInput.self)
    }
  }

  func approvePendingInput(sessionId: String, itemId: String, decision: String, responseText: String? = nil) async throws {
    let conn = try requireActiveConnection()
    var args: [String: Any] = ["sessionId": sessionId, "itemId": itemId, "decision": decision]
    if let responseText, !responseText.isEmpty { args["responseText"] = responseText }
    _ = try await conn.sendCommand(action: "chat.approve", args: args)
    await refreshPendingInputs(sessionId: sessionId)
  }

  func respondToPendingInput(
    sessionId: String,
    itemId: String,
    decision: String? = nil,
    answers: [String: Any]? = nil,
    responseText: String? = nil,
    planAction: String? = nil
  ) async throws {
    let conn = try requireActiveConnection()
    var args: [String: Any] = ["sessionId": sessionId, "itemId": itemId]
    if let decision { args["decision"] = decision }
    if let answers { args["answers"] = answers }
    if let responseText { args["responseText"] = responseText }
    if let planAction { args["planAction"] = planAction }
    _ = try await conn.sendCommand(action: "chat.respondToInput", args: args)
    await refreshPendingInputs(sessionId: sessionId)
  }

  func dismissPendingInput(sessionId: String, itemId: String) async throws {
    let conn = try requireActiveConnection()
    _ = try await conn.sendCommand(action: "chat.dismissPendingInput", args: ["sessionId": sessionId, "itemId": itemId])
    await refreshPendingInputs(sessionId: sessionId)
  }

  func getTurnFileDiff(sessionId: String, beforeSha: String, afterSha: String, filePath: String) async throws -> FileDiff {
    let conn = try requireActiveConnection()
    return try await conn.sendDecodableCommand(
      action: "chat.getTurnFileDiff",
      args: ["sessionId": sessionId, "beforeSha": beforeSha, "afterSha": afterSha, "filePath": filePath],
      as: FileDiff.self
    )
  }

  func getImageDataUrl(sessionId: String, path: String) async throws -> String? {
    let conn = try requireActiveConnection()
    let raw = try await conn.sendCommand(action: "chat.getImageDataUrl", args: ["sessionId": sessionId, "path": path])
    return (raw as? [String: Any])?["dataUrl"] as? String
  }

  // MARK: - Git, Diffs & PR Summary

  @discardableResult
  func loadGitChanges() async throws -> DiffChanges {
    let conn = try requireActiveConnection()
    let result = try await conn.sendDecodableCommand(action: "git.getChanges", as: DiffChanges.self)
    gitChanges = result
    return result
  }

  @discardableResult
  func loadBranchChanges() async throws -> BranchDiffChanges {
    let conn = try requireActiveConnection()
    let result = try await conn.sendDecodableCommand(action: "git.getBranchChanges", as: BranchDiffChanges.self)
    branchChanges = result
    return result
  }

  /// Reads one changed file's diff (`mode`: `"unstaged"`, `"staged"`, or `"branch"`).
  func loadFileDiff(path: String, mode: String) async throws -> FileDiff {
    let conn = try requireActiveConnection()
    return try await conn.sendDecodableCommand(
      action: "git.getFile",
      args: ["path": path, "mode": mode],
      as: FileDiff.self
    )
  }

  /// Reads one changed file's unified patch (`mode`: `"unstaged"`, `"staged"`, or `"branch"`).
  func loadFilePatch(path: String, mode: String) async throws -> String {
    let conn = try requireActiveConnection()
    let raw = try await conn.sendCommand(action: "git.getFilePatch", args: ["path": path, "mode": mode])
    if let text = raw as? String { return text }
    if let dict = raw as? [String: Any], let patch = dict["patch"] as? String { return patch }
    return ""
  }

  @discardableResult
  func loadRecentCommits(limit: Int = 30, skip: Int = 0) async throws -> [GitCommitSummary] {
    let conn = try requireActiveConnection()
    let raw = try await conn.sendCommand(action: "git.listRecentCommits", args: ["limit": limit, "skip": skip])
    let items: [Any]
    if let arr = raw as? [Any] {
      items = arr
    } else if let dict = raw as? [String: Any], let arr = dict["commits"] as? [Any] {
      items = arr
    } else {
      items = []
    }
    let decoded = items.compactMap { try? LaneShareGuestConnection.decode($0, as: GitCommitSummary.self) }
    if skip == 0 {
      recentCommits = decoded
    }
    return decoded
  }

  func loadCommitFiles(commitSha: String) async throws -> [FileChange] {
    let conn = try requireActiveConnection()
    let raw = try await conn.sendCommand(action: "git.listCommitFiles", args: ["commitSha": commitSha])
    let items = (raw as? [Any]) ?? ((raw as? [String: Any])?["files"] as? [Any]) ?? []
    return items.compactMap { try? LaneShareGuestConnection.decode($0, as: FileChange.self) }
  }

  func loadCommitMessage(commitSha: String) async throws -> String {
    let conn = try requireActiveConnection()
    let raw = try await conn.sendCommand(action: "git.getCommitMessage", args: ["commitSha": commitSha])
    if let text = raw as? String { return text }
    if let dict = raw as? [String: Any], let msg = dict["message"] as? String { return msg }
    return ""
  }

  func loadFileHistory(path: String, limit: Int = 20) async throws -> [GitFileHistoryEntry] {
    let conn = try requireActiveConnection()
    let raw = try await conn.sendCommand(action: "git.getFileHistory", args: ["path": path, "limit": limit])
    let items = (raw as? [Any]) ?? ((raw as? [String: Any])?["entries"] as? [Any]) ?? []
    return items.compactMap { try? LaneShareGuestConnection.decode($0, as: GitFileHistoryEntry.self) }
  }

  @discardableResult
  func loadPullRequest() async throws -> PrSummary? {
    let conn = try requireActiveConnection()
    let raw = try await conn.sendCommand(action: "prs.getForLane")
    if raw is NSNull {
      lanePr = nil
      return nil
    }
    if let pr = try? LaneShareGuestConnection.decode(raw, as: PrSummary.self) {
      lanePr = pr
      return pr
    }
    if let dict = raw as? [String: Any], let nested = dict["pr"], !(nested is NSNull),
       let pr = try? LaneShareGuestConnection.decode(nested, as: PrSummary.self) {
      lanePr = pr
      return pr
    }
    lanePr = nil
    return nil
  }

  // MARK: - Files (`file_request`)

  @discardableResult
  func loadFileTree(parentPath: String = "", depth: Int = 2) async throws -> [FileTreeNode] {
    let conn = try requireActiveConnection()
    let raw = try await conn.fileRequest(action: "listTree", args: ["parentPath": parentPath, "depth": depth])
    let nodes = Self.decodeFileTreeNodes(raw)
    if parentPath.isEmpty {
      fileTree = nodes
    }
    return nodes
  }

  func listFileTreeChildren(parentPath: String, offset: Int = 0, limit: Int = 200) async throws -> [FileTreeNode] {
    let conn = try requireActiveConnection()
    let raw = try await conn.fileRequest(
      action: "listTreeChildren",
      args: ["parentPath": parentPath, "offset": offset, "limit": limit]
    )
    return Self.decodeFileTreeNodes(raw)
  }

  func readFile(path: String) async throws -> SyncFileBlob {
    let conn = try requireActiveConnection()
    let raw = try await conn.fileRequest(action: "readFile", args: ["path": path])
    return try LaneShareGuestConnection.decode(raw, as: SyncFileBlob.self)
  }

  func readFileRange(path: String, offset: Int, length: Int) async throws -> SyncFileRangeResult {
    let conn = try requireActiveConnection()
    let raw = try await conn.fileRequest(
      action: "readFileRange",
      args: ["path": path, "offset": offset, "length": length]
    )
    return try LaneShareGuestConnection.decode(raw, as: SyncFileRangeResult.self)
  }

  func quickOpenFiles(query: String, limit: Int = 40) async throws -> [LaneShareGuestQuickOpenEntry] {
    let conn = try requireActiveConnection()
    let raw = try await conn.fileRequest(action: "quickOpen", args: ["query": query, "limit": limit])
    let items = (raw as? [Any]) ?? ((raw as? [String: Any])?["entries"] as? [Any]) ?? ((raw as? [String: Any])?["files"] as? [Any]) ?? []
    return items.compactMap { try? LaneShareGuestConnection.decode($0, as: LaneShareGuestQuickOpenEntry.self) }
  }

  func searchFiles(query: String, limit: Int = 100) async throws -> [LaneShareGuestFileSearchMatch] {
    let conn = try requireActiveConnection()
    let raw = try await conn.fileRequest(action: "searchText", args: ["query": query, "limit": limit])
    let items = (raw as? [Any]) ?? ((raw as? [String: Any])?["matches"] as? [Any]) ?? ((raw as? [String: Any])?["results"] as? [Any]) ?? []
    return items.compactMap { try? LaneShareGuestConnection.decode($0, as: LaneShareGuestFileSearchMatch.self) }
  }

  // MARK: - CLI Terminal Sessions

  func selectTerminalSession(_ sessionId: String?) {
    if let previous = activeTerminalSessionId, previous != sessionId {
      activeConnection?.unsubscribeTerminal(sessionId: previous)
    }
    activeTerminalSessionId = sessionId
    guard let sessionId else { return }
    activeConnection?.subscribeTerminal(sessionId: sessionId)
  }

  @discardableResult
  func startCliSession(
    provider: String? = nil,
    modelId: String? = nil,
    reasoningEffort: String? = nil,
    permissionMode: String? = nil,
    initialInput: String? = nil,
    title: String? = nil
  ) async throws -> LaneShareGuestSession {
    let conn = try requireActiveConnection()
    var args: [String: Any] = [:]
    if let provider, !provider.isEmpty { args["provider"] = provider }
    if let modelId, !modelId.isEmpty { args["modelId"] = modelId }
    if let reasoningEffort, !reasoningEffort.isEmpty { args["reasoningEffort"] = reasoningEffort }
    if let permissionMode, !permissionMode.isEmpty { args["permissionMode"] = permissionMode }
    if let initialInput, !initialInput.isEmpty { args["initialInput"] = initialInput }
    if let title, !title.isEmpty { args["title"] = title }

    let raw = try await conn.sendCommand(action: "work.startCliSession", args: args)
    let dict = raw as? [String: Any]
    let sessionId = (dict?["id"] as? String) ?? (dict?["sessionId"] as? String)
    let refreshed = try await conn.refreshSessions()
    guard let sessionId, !sessionId.isEmpty else {
      throw LaneShareGuestDirectoryError(code: "command_failed", message: "The owner's computer did not start the CLI session.")
    }
    if let found = refreshed.first(where: { $0.sessionId == sessionId }) {
      selectTerminalSession(found.sessionId)
      return found
    }
    let fallback = LaneShareGuestSession(
      sessionId: sessionId,
      laneId: conn.laneId,
      kind: .cli,
      title: title ?? "CLI",
      status: "running",
      active: true,
      toolType: provider,
      parentSessionId: nil,
      startedAt: nil,
      modelId: modelId,
      permissionMode: permissionMode
    )
    selectTerminalSession(fallback.sessionId)
    return fallback
  }

  /// Sends one plain-text line to an open CLI session, respecting `cliTyping.available`.
  func sendTerminalLine(sessionId: String, line: String) async throws {
    guard cliTyping.available else {
      throw LaneShareGuestDirectoryError(
        code: "lane_share_cli_typing_unavailable",
        message: "Typing into a CLI is not available on a shared lane of this computer."
      )
    }
    let conn = try requireActiveConnection()
    try await conn.sendTerminalLine(sessionId: sessionId, line: line)
    await refreshGuestState()
  }

  // MARK: - Move-Chat Handoff (`laneShare.move` + Paired Machine Relay)

  /// Lists the user's own live paired machines that hold a copy of the open project,
  /// along with whether each machine exposes phone-driven move receive/pack commands.
  func availableMoveDestinations(sync: SyncService) -> [LaneShareGuestMoveDestination] {
    ProjectCopyMachine.everyLiveCopy(sync: sync).map { machine in
      let supportsReceive = Self.machineSupports(action: "laneShare.moveReceivePrepare", on: machine, sync: sync)
      let supportsPack = Self.machineSupports(action: "laneShare.movePackStart", on: machine, sync: sync)
      let projectName = sync.activeProject?.displayName ?? activeEntry?.projectLabel ?? "Project"
      return LaneShareGuestMoveDestination(
        machine: machine,
        projectName: projectName,
        supportsMoveReceive: supportsReceive,
        supportsMovePack: supportsPack
      )
    }
  }

  func refreshMoveStatus() async {
    await refreshGuestState()
  }

  /// Declines an incoming owner move offer (`to_guest`).
  func declineMove() async throws {
    let conn = try requireActiveConnection()
    guard let move = activeMove, move.direction == .toGuest else { return }
    _ = try await conn.moveStep(op: "decline", args: ["moveId": move.moveId])
    moveOutcomeMessage = "You declined the move."
    moveErrorMessage = nil
    await refreshGuestState()
  }

  /// Cancels any currently running move transfer.
  func cancelActiveMove() {
    moveTask?.cancel()
    moveTask = nil
    moveProgress = nil
  }

  /// Accepts an incoming owner move (`to_guest`), pulling chunks from the owner's
  /// guest connection and landing them on one of the user's own paired machines.
  @discardableResult
  func acceptMove(
    destination: LaneShareGuestMoveDestination,
    shareBackRights: LaneShareRights? = nil,
    /// Off: the guest chose not to share the new lane back.
    shareBack: Bool = true,
    endsAt: Double? = nil,
    confirmHighRisk: Bool = false,
    sync: SyncService
  ) async throws -> LaneShareMoveOutcomeResult {
    let conn = try requireActiveConnection()
    guard let move = activeMove, move.direction == .toGuest, move.stage == .offered else {
      throw LaneShareGuestDirectoryError(code: "lane_share_move_no_consent", message: "No move offer is waiting.")
    }
    guard destination.supportsMoveReceive else {
      throw LaneShareGuestDirectoryError(
        code: "old_host",
        message: "Open this shared lane in the \(Brand.name) desktop app on \(destination.name) to accept this move."
      )
    }

    let moveId = move.moveId
    let grantId = move.grantId
    let repoKey = activeEntry?.repoKey ?? ""
    moveOutcomeMessage = nil
    moveErrorMessage = nil
    moveProgress = LaneShareGuestMoveProgress(label: "Checking \(destination.name)…")

    var acceptedOnHost = false
    var landingStarted = false

    do {
      _ = try await Self.sendPairedMoveCommand(
        "laneShare.moveReceivePrepare",
        args: [
          "moveId": moveId,
          "grantId": grantId,
          "repoKey": repoKey,
          "modelHint": move.modelHint ?? NSNull(),
          "expiresAt": move.expiresAt,
        ],
        on: destination.machine,
        sync: sync
      )

      _ = try await conn.moveStep(op: "accept", args: ["moveId": moveId])
      acceptedOnHost = true

      moveProgress = LaneShareGuestMoveProgress(label: "The owner's computer is packing the work…")
      _ = try await waitForHostMoveStage(conn: conn, moveId: moveId, targets: [.ready], timeoutSeconds: 600)

      let payloadResp = try await conn.moveStep(op: "payload", args: ["moveId": moveId])
      guard let payloadDict = payloadResp as? [String: Any], let payload = payloadDict["payload"] else {
        throw LaneShareGuestDirectoryError(code: "lane_share_move_failed", message: "The moved chat payload could not be read.")
      }

      _ = try await Self.sendPairedMoveCommand(
        "laneShare.moveReceiveBegin",
        args: ["moveId": moveId, "grantId": grantId, "payload": payload],
        on: destination.machine,
        sync: sync
      )

      let bundle = (payload as? [String: Any])?["bundle"] as? [String: Any]
      let total = (bundle?["chunkCount"] as? NSNumber)?.intValue ?? 0
      for index in 0..<total {
        try Task.checkCancellation()
        moveProgress = LaneShareGuestMoveProgress(label: "Copying the work…", done: index, total: total)
        let chunkRaw = try await conn.moveStep(op: "chunk", args: ["moveId": moveId, "index": index])
        guard let chunkDict = chunkRaw as? [String: Any],
              (chunkDict["index"] as? NSNumber)?.intValue == index,
              let data = chunkDict["data"] as? String else {
          throw LaneShareGuestDirectoryError(code: "lane_share_move_failed", message: "A part of the move arrived out of order. Move again.")
        }
        _ = try await Self.sendPairedMoveCommand(
          "laneShare.moveReceiveChunk",
          args: ["moveId": moveId, "grantId": grantId, "index": index, "data": data],
          on: destination.machine,
          sync: sync
        )
        try await Task.sleep(for: .milliseconds(100))
      }

      moveProgress = LaneShareGuestMoveProgress(label: "Making the new lane…")
      var shareBackPayload: Any = NSNull()
      if shareBack, let rights = shareBackRights ?? move.rights, let email = move.shareBackEmail, !email.isEmpty {
        shareBackPayload = [
          "receiverEmail": email,
          "rights": rights.commandArgs,
          "confirmHighRisk": confirmHighRisk,
          "endsAt": endsAt.map { NSNumber(value: Int64($0.rounded())) as Any } ?? NSNull(),
        ] as [String: Any]
      }
      _ = try await Self.sendPairedMoveCommand(
        "laneShare.moveReceiveLand",
        args: [
          "moveId": moveId,
          "grantId": grantId,
          "fromName": activeEntry?.giverLabel ?? NSNull(),
          "shareBack": shareBackPayload,
        ],
        on: destination.machine,
        sync: sync
      )
      landingStarted = true

      let deadline = Date().addingTimeInterval(600)
      var finalResult = LaneShareMoveOutcomeResult(laneName: nil, shareBackGrantId: nil, note: nil)
      while true {
        try Task.checkCancellation()
        if let raw = (try? await Self.sendPairedMoveCommand(
          "laneShare.moveReceiveStatus",
          args: ["moveId": moveId, "grantId": grantId],
          on: destination.machine,
          sync: sync
        )) as? [String: Any],
           let stageStr = raw["stage"] as? String,
           let stage = LaneShareMoveStage(rawValue: stageStr) {
          if stage == .done {
            let res = raw["result"] as? [String: Any]
            finalResult = LaneShareMoveOutcomeResult(
              laneName: res?["laneName"] as? String,
              shareBackGrantId: res?["shareBackGrantId"] as? String,
              note: res?["note"] as? String
            )
            break
          }
          if stage.isFinal {
            landingStarted = false
            let msg = (raw["error"] as? String) ?? "The move failed on \(destination.name)."
            throw LaneShareGuestDirectoryError(code: "lane_share_move_failed", message: msg)
          }
        }
        if Date() > deadline {
          throw LaneShareGuestDirectoryError(code: "timeout", message: "Making the new lane took too long.")
        }
        try await Task.sleep(for: .seconds(1))
      }

      // Notify owner's computer with brief retries.
      for delay in [0.0, 1.0, 2.0, 4.0] {
        if delay > 0 { try? await Task.sleep(for: .seconds(delay)) }
        if (try? await conn.moveStep(op: "landed", args: [
          "moveId": moveId,
          "laneName": finalResult.laneName ?? NSNull(),
          "shareBackGrantId": finalResult.shareBackGrantId ?? NSNull(),
        ])) != nil {
          break
        }
      }

      moveProgress = nil
      let laneSuffix = finalResult.laneName.map { " as “\($0)”" } ?? ""
      moveOutcomeMessage = "Moved to \(destination.name)\(laneSuffix)."
      await refreshGuestState()
      return finalResult
    } catch {
      let msg = laneShareGuestProblemFromError(error).message
      if !landingStarted || Task.isCancelled {
        _ = try? await Self.sendPairedMoveCommand(
          "laneShare.moveReceiveCancel",
          args: ["moveId": moveId, "grantId": grantId],
          on: destination.machine,
          sync: sync
        )
      }
      if acceptedOnHost && (!landingStarted || Task.isCancelled) {
        _ = try? await conn.moveStep(op: "failed", args: ["moveId": moveId, "message": msg])
      }
      moveProgress = nil
      moveErrorMessage = msg
      throw error
    }
  }

  /// Initiates moving a chat from one of the user's own paired machines to the owner (`to_owner`).
  @discardableResult
  func startMoveToOwner(
    destination: LaneShareGuestMoveDestination,
    sessionId: String,
    sync: SyncService
  ) async throws -> String? {
    let conn = try requireActiveConnection()
    guard let grantId = activeGrantId else {
      throw LaneShareGuestDirectoryError(code: "lane_share_not_connected", message: "Open a shared lane first.")
    }
    guard destination.supportsMovePack else {
      throw LaneShareGuestDirectoryError(
        code: "old_host",
        message: "Move a chat from the \(Brand.name) desktop app on \(destination.name)."
      )
    }

    let moveId = Self.newMoveId()
    moveOutcomeMessage = nil
    moveErrorMessage = nil
    var offered = false
    var finished = false
    var landed = false

    defer {
      let didLand = landed
      let ownerName = activeEntry?.giverLabel
      Task {
        _ = try? await Self.sendPairedMoveCommand(
          "laneShare.movePackRelease",
          args: ["moveId": moveId, "landed": didLand, "toName": ownerName ?? NSNull()],
          on: destination.machine,
          sync: sync
        )
      }
    }

    do {
      moveProgress = LaneShareGuestMoveProgress(label: "Packing the work on \(destination.name)…")
      _ = try await Self.sendPairedMoveCommand(
        "laneShare.movePackStart",
        args: ["moveId": moveId, "grantId": grantId, "sessionId": sessionId],
        on: destination.machine,
        sync: sync
      )

      let packDeadline = Date().addingTimeInterval(600)
      var payload: [String: Any]?
      while true {
        try Task.checkCancellation()
        let raw = (try await Self.sendPairedMoveCommand(
          "laneShare.movePackStatus",
          args: ["moveId": moveId],
          on: destination.machine,
          sync: sync
        )) as? [String: Any]
        if let stageStr = raw?["stage"] as? String, let stage = LaneShareMoveStage(rawValue: stageStr) {
          if stage == .ready, let packed = raw?["payload"] as? [String: Any] {
            payload = packed
            break
          }
          if stage.isFinal {
            throw LaneShareGuestDirectoryError(code: "lane_share_move_failed", message: (raw?["error"] as? String) ?? "Packing the work failed.")
          }
        }
        if Date() > packDeadline {
          throw LaneShareGuestDirectoryError(code: "timeout", message: "Packing the work took too long.")
        }
        try await Task.sleep(for: .seconds(1))
      }

      guard let packedPayload = payload else {
        throw LaneShareGuestDirectoryError(code: "lane_share_move_failed", message: "Packing produced no payload.")
      }

      _ = try await conn.moveStep(op: "offer", args: [
        "moveId": moveId,
        "laneName": packedPayload["laneName"] ?? NSNull(),
        "branchName": packedPayload["branchName"] ?? NSNull(),
        "repoKey": packedPayload["repoKey"] ?? NSNull(),
        "chatTitle": packedPayload["title"] ?? NSNull(),
      ])
      offered = true

      moveProgress = LaneShareGuestMoveProgress(label: "Waiting for \(activeOwnerName) to accept…")
      _ = try await waitForHostMoveStage(conn: conn, moveId: moveId, targets: [.accepted], timeoutSeconds: 900)

      _ = try await conn.moveStep(op: "begin", args: ["moveId": moveId, "payload": packedPayload])

      let total = ((packedPayload["bundle"] as? [String: Any])?["chunkCount"] as? NSNumber)?.intValue ?? 0
      for index in 0..<total {
        try Task.checkCancellation()
        moveProgress = LaneShareGuestMoveProgress(label: "Copying the work…", done: index, total: total)
        let chunkRaw = try await Self.sendPairedMoveCommand(
          "laneShare.movePackChunk",
          args: ["moveId": moveId, "index": index],
          on: destination.machine,
          sync: sync
        )
        guard let chunkDict = chunkRaw as? [String: Any],
              (chunkDict["index"] as? NSNumber)?.intValue == index,
              let data = chunkDict["data"] as? String else {
          throw LaneShareGuestDirectoryError(code: "lane_share_move_failed", message: "A part of the move was read out of order.")
        }
        _ = try await conn.moveStep(op: "put", args: ["moveId": moveId, "index": index, "data": data])
        try await Task.sleep(for: .milliseconds(100))
      }

      _ = try await conn.moveStep(op: "finish", args: ["moveId": moveId])
      finished = true

      moveProgress = LaneShareGuestMoveProgress(label: "Making the new lane on \(activeOwnerName)'s computer…")
      let finalView = try await waitForHostMoveStage(conn: conn, moveId: moveId, targets: [.done], timeoutSeconds: 600, retryReadErrors: true)
      landed = true
      moveProgress = nil
      let laneName = finalView.result?.laneName
      moveOutcomeMessage = "Moved to \(activeOwnerName)'s computer\(laneName.map { " as “\($0)”" } ?? "")."
      await refreshGuestState()
      return laneName
    } catch {
      let msg = laneShareGuestProblemFromError(error).message
      if offered && !landed && (!finished || Task.isCancelled) {
        _ = try? await conn.moveStep(op: "cancel", args: ["moveId": moveId])
      }
      moveProgress = nil
      moveErrorMessage = msg
      throw error
    }
  }

  // MARK: - Wake & Upgrade

  /// Requests to wake the sleeping host / cloud lane (`POST /lane-shares/:grantId/wake`).
  @discardableResult
  func requestWake() async throws -> LaneShareWakeResponse {
    guard let grantId = activeGrantId else {
      throw LaneShareGuestDirectoryError(code: "invalid_args", message: "No shared lane is open.")
    }
    let response = try await directory.wake(grantId: grantId)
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

  // MARK: - Private Helpers

  private func requireActiveConnection() throws -> LaneShareGuestConnection {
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

  private func detectApprovedRequestBanner(
    previousPendingRequestIds: Set<String>,
    previousActiveGrantIds: Set<String>,
    currentActiveIds: Set<String>
  ) {
    guard !previousPendingRequestIds.isEmpty else { return }
    // Case 1: An outgoing join request explicitly transitioned to `approved` with `resultGrantId`.
    if let approved = outgoingRequests.first(where: {
      $0.kind == "join"
        && previousPendingRequestIds.contains($0.id)
        && $0.state == "approved"
        && ($0.resultGrantId.map { currentActiveIds.contains($0) } ?? false)
    }), let grantId = approved.resultGrantId {
      approvedBanner = LaneShareGuestApprovalBanner(
        grantId: grantId,
        laneLabel: approved.laneDisplayName,
        giverLabel: approved.ownerDisplayName,
        requestId: approved.id
      )
      return
    }
    // Case 2: A newly active share appeared while a pending outgoing join request disappeared.
    let newlyActiveIds = currentActiveIds.subtracting(previousActiveGrantIds)
    if let firstNewId = newlyActiveIds.first,
       let entry = activeShares.first(where: { $0.grantId == firstNewId }),
       previousPendingRequestIds.contains(where: { prevId in !pendingOutgoingRequests.contains(where: { $0.id == prevId }) }) {
      approvedBanner = LaneShareGuestApprovalBanner(
        grantId: entry.grantId,
        laneLabel: entry.laneDisplayName,
        giverLabel: entry.ownerDisplayName,
        requestId: nil
      )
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

  private static func decodeFileTreeNodes(_ raw: Any) -> [FileTreeNode] {
    let items: [Any]
    if let arr = raw as? [Any] {
      items = arr
    } else if let dict = raw as? [String: Any],
              let arr = (dict["nodes"] as? [Any]) ?? (dict["entries"] as? [Any]) ?? (dict["children"] as? [Any]) {
      items = arr
    } else {
      items = []
    }
    return items.compactMap { try? LaneShareGuestConnection.decode($0, as: FileTreeNode.self) }
  }

  private static func boundedTerminalText(_ text: String, cap: Int) -> String {
    guard text.utf8.count > cap else { return text }
    return String(text.suffix(cap / 2))
  }

  private func waitForHostMoveStage(
    conn: LaneShareGuestConnection,
    moveId: String,
    targets: Set<LaneShareMoveStage>,
    timeoutSeconds: TimeInterval,
    retryReadErrors: Bool = false
  ) async throws -> LaneShareMoveView {
    let deadline = Date().addingTimeInterval(timeoutSeconds)
    while true {
      try Task.checkCancellation()
      let view: LaneShareMoveView?
      do {
        let raw = try await conn.moveStep(op: "status", args: ["moveId": moveId])
        view = try LaneShareGuestConnection.decode(raw, as: LaneShareMoveView.self)
      } catch {
        if !retryReadErrors || Date() > deadline { throw error }
        try await Task.sleep(for: .seconds(1))
        continue
      }
      guard let view, view.moveId == moveId else {
        throw LaneShareGuestDirectoryError(code: "lane_share_move_failed", message: "The owner's computer answered for another move.")
      }
      if targets.contains(view.stage) { return view }
      if view.stage.isFinal {
        let fallback = view.stage == .declined ? "The owner declined the move." : "The move \(view.stage == .expired ? "expired" : "ended")."
        throw LaneShareGuestDirectoryError(code: "lane_share_move_failed", message: view.error ?? fallback)
      }
      if Date() > deadline {
        throw LaneShareGuestDirectoryError(code: "timeout", message: "The move took too long. Start it again.")
      }
      try await Task.sleep(for: .seconds(1))
    }
  }

  private static func machineSupports(action: String, on machine: ProjectCopyMachine, sync: SyncService) -> Bool {
    if machine.isFocused {
      return sync.commandDescriptor(for: action)?.policy.allowsPhone == true
    }
    return sync.machineFleet?.connection(for: machine.id)?.commandDescriptor(for: action)?.policy.allowsPhone == true
  }

  private static func sendPairedMoveCommand(
    _ action: String,
    args: [String: Any],
    on machine: ProjectCopyMachine,
    sync: SyncService
  ) async throws -> Any {
    try await sync.sendCommand(
      action: action,
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: 45_000_000_000,
      targetProjectId: machine.projectId,
      targetProjectRootPath: machine.rootPath,
      fallbackToActiveProjectScope: machine.isFocused
    )
  }

  private static func newMoveId() -> String {
    var bytes = [UInt8](repeating: 0, count: 16)
    _ = SecRandomCopyBytes(kSecRandomDefault, 16, &bytes)
    return "lsm_" + bytes.map { String(format: "%02x", $0) }.joined()
  }
}
