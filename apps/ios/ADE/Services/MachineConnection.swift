import Foundation
import OSLog

private let machineConnectionLog = Logger(subsystem: "com.ade.ios", category: "fleet")

/// The `sentAt` of a heartbeat ping or pong, from one shared formatter.
private nonisolated(unsafe) let syncHeartbeatFormatter = ISO8601DateFormatter()

func syncHeartbeatSentAt() -> String {
  syncHeartbeatFormatter.string(from: Date())
}

/// Live account connection for roster, chat, file and command traffic.
/// The project subscription, when requested, is managed by SyncService.
///
/// - The host keeps one socket per phone per machine, and a newer hello closes
///   the older one. `SyncService.fleetBlockedMachineKeys` and
///   `fleetHelloOnHold` are checked right before the hello is sent, so a roster
///   hello never reaches the workspace owner.
/// - The hello says `syncRole: "roster"`. A host that does not advertise the
///   `rosterPeer` feature would replicate its database to this socket, so the
///   connection closes at once and the machine shows "update ADE".
@MainActor
final class MachineConnection {
  enum Phase: Equatable {
    /// Not running (paused by the fleet, the app is in the background, or the
    /// machine is workspace).
    case idle
    case connecting
    case live
    /// Could not reach the machine; retrying with backoff, or waiting for a
    /// retry trigger once `gaveUp` (see `resumeAfterGivingUp`).
    case offline(message: String?)
    /// The machine runs an ADE version without roster-only peers.
    case needsUpdate
    /// The pairing or the account needs the user; no automatic retry.
    case needsAttention(message: String)
  }

  let machineKey: String
  private(set) var profile: HostConnectionProfile
  private(set) var phase: Phase = .idle
  /// What the screens draw for this link. `phase` and `isLive` are the socket.
  private(set) var presentedLink: SyncPresentedLink = .offline {
    didSet {
      if presentedLink == .live { linkDroppedAt = nil }
      guard presentedLink != .resuming else { return }
      endLinkHold()
      resumingWaiters.releaseAll()
    }
  }
  /// When the live link went down. Nil while it is up.
  private(set) var linkDroppedAt: Date?
  /// Runs while a dropped link keeps its place on the screens (`SyncLinkHold`).
  private var linkHoldTask: Task<Void, Never>?
  /// Waits, in seconds, before the first dials after a link that held dropped.
  /// They come before `machineConnectionBackoffNanoseconds` and do not count
  /// as its failures.
  private var quickRedials: [Double] = []
  private let resumingWaiters = SyncResumingWaiters()
  private(set) var rosterProjects: [RemoteRosterProject]
  private(set) var rosterRevision = 0
  /// The live link brought its roster, or said that nothing changed. False
  /// from the hello until then, while the rows are the last link's.
  private(set) var rosterAnswered = false
  private(set) var liveMetaRevision = 0
  /// Older chats the user loaded per project id (`rosterChatPagesV1`), beyond
  /// the roster's head rows. Not persisted; a full snapshot has them read again.
  private(set) var rosterOlderChats: [String: RosterOlderChats] = [:]
  private var rosterOlderChatsGeneration = 0
  private var rosterOlderChatsReread: Task<Void, Never>?

  /// The roster with the older chats the user loaded.
  var rosterProjectsIncludingOlderChats: [RemoteRosterProject] {
    guard !rosterOlderChats.isEmpty else { return rosterProjects }
    return rosterProjects.map { $0.mergingOlderChats(rosterOlderChats[$0.projectId]) }
  }
  /// Wall time of the last frame from this machine (drives "last update").
  private(set) var lastUpdateAt: Date?
  private(set) var supportsMacDesktopStream = false
  private(set) var supportsMachineDesktop = false
  private(set) var supportsMacDesktopControl = false
  private(set) var supportsChatStreaming = false
  private(set) var supportsConnectionRoutes = false
  private(set) var supportsChatLogV2 = false
  private(set) var supportsChatHistoryPaging = false
  private(set) var supportsChatHistoryPageBySequence = false
  /// The host answers `project_set_icon_request`.
  private(set) var supportsProjectIcon = false
  /// The host streams terminals of any open project to this socket
  /// (`rosterTerminal`), so a terminal opens here without a workspace change.
  private(set) var supportsRosterTerminal = false
  private(set) var commandDescriptors: [SyncRemoteCommandDescriptor] = [] {
    didSet { commandDescriptorsByAction = syncCommandDescriptorIndex(commandDescriptors) }
  }
  private var commandDescriptorsByAction: [String: SyncRemoteCommandDescriptor] = [:]
  /// Last `commandRouting.actionsDigest` received from this host, sent on
  /// reconnect hellos so unchanged descriptor lists return `actionsUnchanged`.
  private var commandRoutingDigest: String?
  /// Optional project id this phone is currently viewing on this machine;
  /// while set, steady-state `roster_delta` frames suppress preview churn for other projects.
  private var rosterFocusProjectId: String?
  /// True when the connected host advertised `features.rosterFocusV1`.
  private var supportsRosterFocus = false
  /// Host display name from the last hello.
  private(set) var hostName: String?
  /// The machine's ADE version from the last hello (`brain.appVersion`). Nil
  /// for an older host. It names the machine's update track (the Beta chip).
  private(set) var hostAppVersion: String?
  /// See `HostUpdateFacts`; replaced by every hello like `hostAppVersion`.
  private(set) var hostUpdateFacts: HostUpdateFacts?
  /// The install the machine announced over this link (`hostHealth.updating`),
  /// kept after the link drops so the restart reads "Updating…". Replaced by
  /// every hello and `host_health` frame.
  private(set) var hostLiveUpdating: SyncHostLiveUpdating?
  /// Going-away notice announced over `host_health.goingAway` (sleep, quit,
  /// drain, or cloud rest). Replaced by every hello and `host_health` frame.
  private(set) var hostLiveGoingAway: SyncHostLiveGoingAway? {
    didSet { syncService?.noteCloudRestAnnounced(fleetKey: machineKey, goingAway: hostLiveGoingAway) }
  }

  /// Chats read here in the seconds a push gives the app in the background
  /// (`SyncService.readPushedChat`): the one dial that is made there. The link
  /// stays up until the last of them is done.
  var pushedChatReads = 0
  var readsPushedChat: Bool { pushedChatReads > 0 }

  /// Called after any change the fleet publishes (phase, roster, name).
  var onChange: (() -> Void)?

  private weak var syncService: SyncService?
  private let registry: ChatThreadRegistry
  private var runTask: Task<Void, Never>?
  private(set) var socket: URLSessionWebSocketTask?
  /// Bumped on every start/stop and every new socket; stale work compares it.
  private var generation: UInt64 = 0
  private var pending: [String: PendingRequest] = [:]
  private var lateWriteWaiters: [String: LateWriteWaiter] = [:]
  private var lateWriteWaiterOrder: [String] = []
  private var chunkAssembler = SyncEnvelopeChunkAssembler()
  private var compressionCodec: SyncWireCompressionCodec?
  private var compressionThresholdBytes = syncApplicationCompressionThresholdBytes
  private var chunkedEnvelopes = false
  private var maxFrameBytes = syncDefaultMaxFrameBytes
  private static var nextIncarnation: UInt64 = 0
  /// Monotonic incarnation unique to this `MachineConnection` instance so
  /// recreating a connection under the same `machineKey` never aliases an old
  /// `rosterRevision`.
  let incarnation: UInt64
  private var rosterSeq: Int?
  private var rosterPersistTask: Task<Void, Never>?
  private var rosterPersistDirty = false
  private var heartbeatTask: Task<Void, Never>?
  private var lastInboundUptime: TimeInterval = 0
  private var consecutiveFailures = 0
  /// The backoff ran out: no more dials until the user retries, the app opens,
  /// the network changes, or the account shows the machine online.
  private(set) var gaveUp = false
  /// The route the live socket took (nil while not live).
  private(set) var liveRouteKind: SyncConnectionRouteKind?
  /// The route of the last live socket, for the screens while the link is
  /// dialed again after a return to the app.
  private(set) var presentedRouteKind: SyncConnectionRouteKind?
  /// The address the live socket dialed (nil while not live). A side channel
  /// to this machine (the Apple device video) resolves against it, never
  /// against the workspace owner's address.
  private(set) var liveAddress: String?
  /// When the current link went live, for the drop report's age.
  private(set) var liveSinceUptime: TimeInterval?
  /// Changes on every successful hello, even for a redial within a single run.
  private(set) var linkRevision: UInt64 = 0
  /// The socket this phone closed itself for heartbeat silence. Its close is
  /// explained, so the drop report skips it.
  private weak var heartbeatClosedSocket: URLSessionWebSocketTask?
  private var relayReauthorizationTask: Task<Void, Never>?
  /// Sleeping out a backoff delay between failed dials.
  private var waitingToRetry = false
  /// Chats opened on this machine: session id -> foreign project scope.
  private var chatScopes: [String: (projectId: String, rootPath: String)] = [:]
  private var chatLastSeq: [String: Int] = [:]
  private var snapshotWatchdogs: [String: Task<Void, Never>] = [:]
  private(set) var stalledChatSessionIds: Set<String> = []
  private(set) var pendingSnapshotSessionIds: Set<String> = []
  /// Per-chat record of what went over this socket, for the empty-thread
  /// report. Kept across sockets so a report can see reconnects.
  private var chatStreamTraces: [String: ChatStreamTrace] = [:]
  private var socketCloseCount = 0
  /// Terminals opened on this machine. Kept across sockets, like `chatScopes`.
  var terminalScopes: [String: MachineTerminalScope] = [:]
  /// The shared terminal stream state: handlers, offsets and queued input.
  /// It outlives a socket, like `terminalScopes`.
  private(set) lazy var terminalStream = TerminalStreamClient(hooks: TerminalStreamClientHooks(
    isLive: { [weak self] in self?.isLive ?? false },
    generation: { [weak self] in UInt64(self?.socketCloseCount ?? 0) },
    sendEnvelope: { [weak self] type, sessionId, payload in
      _ = self?.sendTerminalEnvelope(type: type, sessionId: sessionId, fields: payload)
    },
    resubscribe: { [weak self] sessionId, sinceOffset in
      guard let self else { return }
      try await self.subscribeTerminalStream(sessionId: sessionId, sinceOffset: sinceOffset)
    }
  ), resendsSizeOnSubscribe: true)

  private struct LateWriteWaiter {
    let action: String
    let machineName: String?
  }

  private struct PendingRequest {
    let continuation: CheckedContinuation<Any, Error>
    let timeoutTask: Task<Void, Never>
    /// Runs when the answer arrives, before the next frame is read, so frames
    /// that follow the answer see its effect.
    let accept: ((Any) throws -> Void)?
    /// Non-nil for non-queueable write commands: on timeout while the link is
    /// still open, keep waiting on the request id for the real result instead
    /// of dropping it and offering "Try again".
    let lateWrite: LateWriteWaiter?
  }

  /// `RosterCacheStore` key of this machine's offline roster (shared with the
  /// project connection's cache for the same machine).
  private let rosterCacheKey: String?

  init(
    machineKey: String,
    profile: HostConnectionProfile,
    syncService: SyncService,
    registry: ChatThreadRegistry
  ) {
    Self.nextIncarnation &+= 1
    self.incarnation = Self.nextIncarnation
    self.machineKey = machineKey
    self.profile = profile
    self.syncService = syncService
    self.registry = registry
    let cacheKey = syncService.fleetRosterCacheKey(for: profile)
    self.rosterCacheKey = cacheKey
    self.rosterProjects = cacheKey.map(RosterCacheStore.shared.roster(for:)) ?? []
    self.hostName = nonEmptyTrimmed(profile.hostName)
    if let saved = SyncSavedActions.load(machineKey) {
      commandDescriptors = saved.descriptors
      commandDescriptorsByAction = syncCommandDescriptorIndex(saved.descriptors)
      commandRoutingDigest = saved.digest
    }
  }

  var isLive: Bool { phase == .live && socket != nil }

  /// This link as a scout chat stream needs it; nil while not live. Every
  /// socket bumps `generation`, so a reconnect reads as a new link.
  var botChatLink: BotChatLink? {
    guard isLive else { return nil }
    return BotChatLink(machineKey: machineKey, generation: generation, chatStreaming: supportsChatStreaming, chatLogV2: supportsChatLogV2)
  }
  var isRunning: Bool { runTask != nil }
  /// A dial runs or follows by itself.
  var redials: Bool { isRunning && !gaveUp && !isAttentionPhase }

  func updateProfile(_ profile: HostConnectionProfile) {
    if self.profile.port != profile.port {
      // Kept for a later drop report: what changed just before it.
      CrashReporting.breadcrumb("sync.route", message: "saved port changed", data: [
        "connection": "fleet",
        "live": isLive ? "yes" : "no",
      ])
    }
    self.profile = profile
  }

  // MARK: - Lifecycle

  func start() {
    guard runTask == nil, !gaveUp else { return }
    if case .needsAttention = phase { return }
    generation &+= 1
    let runGeneration = generation
    runTask = Task { @MainActor [weak self] in
      await self?.run(generation: runGeneration)
    }
  }

  /// Stop and close the socket. `clearAttention` lets a user retry a machine
  /// that needed attention. Ordinary disconnects/backgrounding flush any
  /// pending coalesced roster save so recent updates survive offline relaunch;
  /// sign-out and machine removal pass `discardPendingRoster: true`.
  /// `resumes` is for an app that leaves the screen: a link that was live keeps
  /// its place on the screens until the fleet dials it again.
  /// `keepsWaiters`: the same link is dialed again at once, so a tap that waits
  /// for it goes on waiting.
  func stop(
    reason: String,
    clearAttention: Bool = false,
    discardPendingRoster: Bool = false,
    resumes: Bool = false,
    keepsWaiters: Bool = false
  ) {
    generation &+= 1
    runTask?.cancel()
    runTask = nil
    presentedLink = resumes && presentedLink.showsLive ? .resuming : .offline
    endLinkHold()
    quickRedials = []
    // What a person asked for before they left the app does not run later.
    if !keepsWaiters { resumingWaiters.releaseAll() }
    if discardPendingRoster {
      discardPendingRosterSave()
      rosterOlderChatsGeneration &+= 1
      if !rosterOlderChats.isEmpty {
        rosterOlderChats = [:]
      }
    } else {
      flushPendingRosterSave()
      var clearedLoading = false
      for (projectId, var state) in rosterOlderChats where state.loading {
        state.loading = false
        rosterOlderChats[projectId] = state
        clearedLoading = true
      }
      if clearedLoading {
        rosterOlderChatsGeneration &+= 1
      }
    }
    waitingToRetry = false
    closeSocket(reason: reason)
    if clearAttention {
      gaveUp = false
      consecutiveFailures = 0
    }
    if clearAttention || !isAttentionPhase, !gaveUp {
      setPhase(.idle)
    }
  }

  /// The ping `probeLink` waits on.
  private var linkProbeTask: Task<Void, Never>?

  /// Checks a link that reads live but may be dead: a request went
  /// unanswered, or the account says this ADE Cloud computer is asleep. A
  /// computer put to sleep can leave the relay's half of the pair open, so
  /// no close comes and heartbeat silence takes minutes. Ping it; with no
  /// answer in a few seconds, close the link the way heartbeat silence
  /// does. The run loop dials again with backoff, and an asleep computer
  /// lists its saved work meanwhile. A machine that answers keeps its link.
  func probeLink(trigger: String) {
    guard phase == .live, socket != nil, linkProbeTask == nil else { return }
    let probeGeneration = generation
    let sentAt = ProcessInfo.processInfo.systemUptime
    let timeout = syncService?.transportProbeTimeoutNanoseconds ?? SyncSocketTiming.transportProbeTimeoutNanoseconds
    send(type: "heartbeat", requestId: nil, payload: [
      "kind": "ping",
      "sentAt": syncHeartbeatSentAt(),
      "dbVersion": 0,
    ])
    linkProbeTask = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: timeout)
      guard let self else { return }
      guard !Task.isCancelled, self.generation == probeGeneration else { return }
      self.linkProbeTask = nil
      guard let socket = self.socket,
            self.lastInboundUptime < sentAt
      else { return }
      machineConnectionLog.notice("fleet probe unanswered machine=\(self.machineKey, privacy: .public) trigger=\(trigger, privacy: .public)")
      self.heartbeatClosedSocket = socket
      socket.cancel(with: .goingAway, reason: nil)
    }
  }

  /// The app leaves the screen. A link that already gave up, or waits for the
  /// user, keeps saying so.
  func stopForBackground() {
    if isRunning || isLive {
      stop(reason: "App in background.", resumes: true)
      // The return's own dial says how long the link is away.
      linkDroppedAt = nil
    } else {
      flushPendingRosterSave()
    }
  }

  /// Let a connection that ran out of retries dial again (the caller starts
  /// it). A no-op for any other connection.
  func resumeAfterGivingUp() {
    guard gaveUp else { return }
    gaveUp = false
    consecutiveFailures = 0
    setPhase(.idle)
  }

  /// Something says the machine may answer now (the user tapped Connect, the
  /// account shows it online, the network changed): a connection sleeping
  /// out its backoff (up to 2 minutes) or one that gave up is stopped with a
  /// fresh retry budget, so the caller's `start()` dials at once. A dial in
  /// progress or a live link is left alone.
  func dialSoonerIfWaiting() {
    if gaveUp {
      resumeAfterGivingUp()
      return
    }
    guard waitingToRetry else { return }
    consecutiveFailures = 0
    let held = linkHoldTask != nil
    let droppedAt = linkDroppedAt
    stop(reason: "Retrying now.", resumes: held, keepsWaiters: held)
    if held, let droppedAt { holdDroppedLink(since: droppedAt) }
  }

  private var isAttentionPhase: Bool {
    if case .needsAttention = phase { return true }
    return false
  }

  private func run(generation runGeneration: UInt64) async {
    while !Task.isCancelled, generation == runGeneration {
      guard let syncService else { return }
      guard mayDial(syncService) else {
        // The project connection holds this machine (or has a socket whose
        // machine is not known yet). Wait for the fleet to decide.
        try? await Task.sleep(nanoseconds: 1_000_000_000)
        continue
      }
      guard let token = syncService.fleetToken(for: profile) else {
        setPhase(.needsAttention(message: "Pair this machine again from Settings."))
        runTask = nil
        return
      }
      if phase != .live { setPhase(.connecting) }
      let dialGeneration = generation
      let fleet = syncService.machineFleet
      let dialSlotToken = await fleet?.acquireCellularDialSlot(for: machineKey)
      guard generation == dialGeneration, !Task.isCancelled else {
        if let dialSlotToken { fleet?.releaseCellularDialSlot(dialSlotToken) }
        return
      }
      do {
        let dialedFocusProjectId = rosterFocusProjectId
        let pipelinedRoster: [[String: Any]] = [[
          "type": "roster_subscribe",
          "payload": rosterSubscribePayload(),
        ]]
        let result: SyncFleetDialResult
        do {
          result = try await syncService.dialFleetConnection(
            profile: profile,
            token: token,
            commandRoutingDigest: commandDescriptors.isEmpty ? nil : commandRoutingDigest,
            pipelined: pipelinedRoster,
            isCurrent: { [weak self] in
              guard let self, let service = self.syncService else { return false }
              return self.generation == dialGeneration && self.mayDial(service)
            }
          )
        } catch {
          if let dialSlotToken { fleet?.releaseCellularDialSlot(dialSlotToken) }
          throw error
        }
        if let dialSlotToken { fleet?.releaseCellularDialSlot(dialSlotToken) }
        guard generation == dialGeneration, !Task.isCancelled else {
          result.task.cancel(with: .goingAway, reason: nil)
          return
        }
        if let goingAway = parseSyncHostLiveGoingAway(result.helloPayload["hostHealth"]),
           goingAway.reason == .sleep || goingAway.reason == .cloudRest {
          // Host already announced sleep/cloud rest on handshake: drop the socket
          // immediately and fall through to backoff retry instead of holding a dying link.
          hostLiveGoingAway = goingAway
          result.task.cancel(with: .goingAway, reason: nil)
          setPhase(.offline(message: nil))
        } else {
          guard attach(result, dialedFocusProjectId: dialedFocusProjectId) else {
            // Old host: closes at once and does not retry until the app restarts
            // the fleet (a machine update changes its hello).
            runTask = nil
            return
          }
          consecutiveFailures = 0
          await receiveLoop(for: result.task, generation: dialGeneration)
          guard generation == dialGeneration, !Task.isCancelled else { return }
          let liveFor = liveSinceUptime.map { ProcessInfo.processInfo.systemUptime - $0 } ?? 0
          if liveFor >= 10 { quickRedials = [1, 3, 5] }
          closeSocket(reason: "Connection closed.")
          holdDroppedLink()
          setPhase(.offline(message: nil))
        }
      } catch is CancellationError {
        guard generation == dialGeneration, !Task.isCancelled else { return }
        if !mayDial(syncService) {
          // Transient hold (for example while the project connection handshakes):
          // re-enter the `mayDial` wait without burning the retry budget.
          continue
        }
      } catch let requirement as SyncRelayAuthorizationRequirement {
        setPhase(.needsAttention(message: SyncUserFacingError.message(for: requirement)))
        runTask = nil
        return
      } catch {
        guard generation == dialGeneration, !Task.isCancelled else { return }
        if syncService.fleetErrorIsPairingRejection(error) {
          setPhase(.needsAttention(message: SyncUserFacingError.message(for: error)))
          runTask = nil
          return
        }
        setPhase(.offline(message: SyncUserFacingError.message(for: error)))
      }
      if presentedLink != .offline, linkHoldTask == nil {
        presentedLink = .offline
        onChange?()
      }
      if let wait = nextQuickRedial() {
        waitingToRetry = true
        try? await Task.sleep(for: .seconds(wait))
        if generation == runGeneration { waitingToRetry = false }
        continue
      }
      consecutiveFailures += 1
      guard let delay = machineConnectionBackoffNanoseconds(failures: consecutiveFailures) else {
        machineConnectionLog.notice("fleet gives up machine=\(self.machineKey, privacy: .public) failures=\(self.consecutiveFailures)")
        gaveUp = true
        runTask = nil
        onChange?()
        return
      }
      waitingToRetry = true
      try? await Task.sleep(nanoseconds: delay)
      if generation == runGeneration { waitingToRetry = false }
    }
  }

  /// The wait before the next dial of a link that dropped a moment ago. The
  /// screens say "Reconnecting…" all that time, so a computer that is on again
  /// is back within seconds, as on the desktop.
  private func nextQuickRedial() -> Double? {
    if !quickRedials.isEmpty { return quickRedials.removeFirst() }
    guard let droppedAt = linkDroppedAt ?? syncService?.machineFleet?.dropTime(of: machineKey),
          SyncLinkHold.applies(after: hostLiveGoingAway),
          Date().timeIntervalSince(droppedAt) < MachineRowState.redialingWindow
    else { return nil }
    return 5
  }

  private func mayDial(_ syncService: SyncService) -> Bool {
    !syncService.fleetHelloOnHold && !syncService.fleetBlockedMachineKeys.contains(machineKey)
      && (readsPushedChat || syncService.machineFleet?.isInBackground != true)
  }

  /// Apply `hello_ok`. Returns false when the host cannot serve a roster peer.
  private func attach(_ result: SyncFleetDialResult, dialedFocusProjectId: String?) -> Bool {
    let payload = result.helloPayload
    let negotiation = SyncHelloNegotiation(helloPayload: payload)
    let features = negotiation.features
    func featureEnabled(_ keys: String...) -> Bool { negotiation.featureEnabled(keys) }
    guard featureEnabled("rosterPeer", "roster_peer") else {
      machineConnectionLog.notice("fleet host lacks rosterPeer machine=\(self.machineKey, privacy: .public)")
      result.task.cancel(with: .goingAway, reason: nil)
      setPhase(.needsUpdate)
      return false
    }
    supportsMacDesktopStream = featureEnabled("macDesktopStream", "mac_desktop_stream")
    supportsMachineDesktop = (negotiation.features?["machineDesktop"] as? [String: Any])?["version"] as? Int == 1
    supportsMacDesktopControl = featureEnabled("macDesktopControl", "mac_desktop_control")
    supportsChatStreaming = featureEnabled("chatStreaming", "chat_streaming")
    supportsConnectionRoutes = featureEnabled("connectionRoutes", "connection_routes")
    supportsChatHistoryPaging = featureEnabled("chatHistoryPaging", "chat_history_paging")
    supportsChatLogV2 = featureEnabled("chatLogV2", "chat_log_v2")
    supportsChatHistoryPageBySequence = featureEnabled("chatHistoryPageBySequence", "chat_history_page_by_sequence")
    supportsProjectIcon = featureEnabled("projectIcon", "project_icon")
    supportsRosterTerminal = featureEnabled("rosterTerminal", "roster_terminal")
    supportsRosterFocus = featureEnabled("rosterFocusV1", "roster_focus_v1")
    applyTerminalInputAckFeature(
      enabled: featureEnabled("terminalInputAck", "terminal_input_ack"),
      config: features?["terminalInputAck"] as? [String: Any]
    )
    chunkedEnvelopes = negotiation.chunkedMaxFrameBytes != nil
    maxFrameBytes = negotiation.chunkedMaxFrameBytes ?? syncDefaultMaxFrameBytes
    compressionCodec = negotiation.deflateThresholdBytes != nil ? .deflate : nil
    compressionThresholdBytes = negotiation.deflateThresholdBytes ?? syncApplicationCompressionThresholdBytes
    let decodedCommandRouting = syncDecodeCommandRoutingFeature(
      features?["commandRouting"] as? [String: Any],
      cachedDescriptors: commandDescriptors,
      cachedDigest: commandRoutingDigest
    )
    if commandRoutingDigest != decodedCommandRouting.digest || commandDescriptors != decodedCommandRouting.descriptors {
      commandDescriptors = decodedCommandRouting.descriptors
      commandRoutingDigest = decodedCommandRouting.digest
      SyncSavedActions(descriptors: commandDescriptors, digest: commandRoutingDigest).save(machineKey)
    }
    if let brain = payload["brain"] as? [String: Any],
       let name = nonEmptyTrimmed(brain["deviceName"] as? String) {
      hostName = name
    }
    // Every hello replaces it: a machine that moved to an older ADE (no
    // version in the hello) must not keep the last one.
    hostAppVersion = nonEmptyTrimmed((payload["brain"] as? [String: Any])?["appVersion"] as? String)
    hostUpdateFacts = HostUpdateFacts.fromHello(payload["brain"] as? [String: Any], now: Date())
    hostLiveUpdating = parseSyncHostLiveUpdating(payload["hostHealth"])
    hostLiveGoingAway = parseSyncHostLiveGoingAway(payload["hostHealth"])
    chunkAssembler = SyncEnvelopeChunkAssembler()
    socket = result.task
    liveRouteKind = syncConnectionRouteKind(result.address)
    presentedRouteKind = liveRouteKind
    liveAddress = result.address
    linkRevision &+= 1
    liveSinceUptime = ProcessInfo.processInfo.systemUptime
    lastInboundUptime = ProcessInfo.processInfo.systemUptime
    lastUpdateAt = Date()
    rosterAnswered = false
    setPhase(.live)
    startHeartbeat(
      intervalNanoseconds: syncClientHeartbeatIntervalNanoseconds(serverIntervalMs: payload["heartbeatIntervalMs"]),
      generation: generation
    )
    let pipelinedAccepted = ((features?["pipelinedHello"] as? [String: Any])?["accepted"] as? NSNumber)?.intValue ?? 0
    if pipelinedAccepted < 1 || (supportsRosterFocus && rosterFocusProjectId != dialedFocusProjectId) {
      subscribeRoster()
    }
    // Older chats whose read again the last link did not finish.
    readStaleOlderRosterChatsAgain()
    restoreChatSubscriptions()
    restoreTerminalSubscriptions()
    // Over the relay the host closes this socket when the account proof in
    // the hello expires (about a minute). Renew it like the workspace
    // connection does, or every relay-connected machine drops and redials
    // once a minute.
    if syncIsTrustedRelayRoute(result.address),
       let lease = (payload["relayAuthorization"] as? [String: Any]).flatMap(SyncRelayAuthorizationLease.init) {
      startRelayReauthorization(lease: lease, generation: generation)
    }
    machineConnectionLog.notice(
      "fleet live machine=\(self.machineKey, privacy: .public) address=\(result.address, privacy: .public)"
    )
    return true
  }

  private func closeSocket(reason: String) {
    if socket != nil {
      socketCloseCount += 1
      syncService?.resetAppControlStreamHandlers(machineKey: machineKey)
      for sessionId in chatScopes.keys { chatStreamTraces[sessionId, default: ChatStreamTrace()].socketClosesWhileSubscribed += 1 }
      if !chatScopes.isEmpty {
        CrashReporting.breadcrumb("chat.stream", message: "fleet socket closed", data: [
          "machine": machineKey,
          "reason": reason,
          "openChats": String(chatScopes.count),
        ])
      }
    }
    heartbeatTask?.cancel()
    heartbeatTask = nil
    linkProbeTask?.cancel()
    linkProbeTask = nil
    relayReauthorizationTask?.cancel()
    relayReauthorizationTask = nil
    for (_, task) in snapshotWatchdogs { task.cancel() }
    snapshotWatchdogs.removeAll()
    pendingSnapshotSessionIds.removeAll()
    resetTerminalTransportState()
    if let socket {
      socket.cancel(with: .goingAway, reason: reason.data(using: .utf8))
    }
    socket = nil
    liveRouteKind = nil
    liveAddress = nil
    // The roster subscription belongs to the socket; keep the rows for the
    // offline view and the seq for the next socket's `sinceSeq`. A brain that
    // still holds that roster state answers with a delta, any other brain
    // with a full snapshot.
    let error = NSError(domain: "ADE", code: 14, userInfo: [NSLocalizedDescriptionKey: machineConnectionUnreachableMessage])
    let requests = pending
    pending.removeAll()
    lateWriteWaiters.removeAll()
    lateWriteWaiterOrder.removeAll()
    for (_, request) in requests {
      request.timeoutTask.cancel()
      request.continuation.resume(throwing: error)
    }
  }

  private func setPhase(_ next: Phase) {
    guard phase != next else { return }
    ScrollDiagnostics.shared.event("fleet.phase", [
      "machine": machineKey,
      "phase": String(describing: next).prefix(160).description,
    ])
    phase = next
    switch next {
    case .live: presentedLink = .live
    // A dial after a return to the app keeps `.resuming` until it ends.
    case .idle, .connecting: break
    case .offline where linkHoldTask != nil: break
    case .offline, .needsUpdate, .needsAttention: presentedLink = .offline
    }
    onChange?()
  }

  /// The live link dropped and is dialed again: the screens keep it for a
  /// moment.
  private func holdDroppedLink(since droppedAt: Date = Date()) {
    guard presentedLink.showsLive else { return }
    linkDroppedAt = droppedAt
    guard SyncLinkHold.applies(after: hostLiveGoingAway) else { return }
    let isCloud = syncService?.machineFleet?.cloudMachineKeys.contains(machineKey) == true
    let left = SyncLinkHold.duration(isCloud: isCloud) - Date().timeIntervalSince(droppedAt)
    guard left > 0 else {
      presentedLink = .offline
      return
    }
    presentedLink = .resuming
    linkHoldTask?.cancel()
    linkHoldTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(left))
      guard !Task.isCancelled, let self else { return }
      self.linkHoldTask = nil
      guard self.presentedLink == .resuming, self.phase != .live else { return }
      self.presentedLink = .offline
      self.onChange?()
    }
  }

  /// This computer was live over the project link since.
  func forgetDrop() {
    guard linkHoldTask == nil else { return }
    linkDroppedAt = nil
  }

  private func endLinkHold() {
    linkHoldTask?.cancel()
    linkHoldTask = nil
  }

  // MARK: - Receive

  private func receiveLoop(for task: URLSessionWebSocketTask, generation loopGeneration: UInt64) async {
    let workerTask = Task.detached(priority: .userInitiated) { [weak self] in
      let decoder = JSONDecoder()
      let chunkBox = SyncReceiveChunkAssemblerBox()
      defer { chunkBox.cancel() }
      while !Task.isCancelled {
        let message: URLSessionWebSocketTask.Message
        do {
          message = try await task.receive()
        } catch {
          await self?.handleReceiveSocketError(error, task: task, generation: loopGeneration)
          return
        }
        var binaryFrame: Data?
        let text: String
        switch message {
        case .string(let value):
          text = value
        case .data(let data):
          if SyncBinaryFrame.isBinaryFrame(data) {
            binaryFrame = data
            text = ""
          } else {
            text = String(decoding: data, as: UTF8.self)
          }
        @unknown default:
          text = ""
        }
        // `receiveLoop` only runs after `hello_ok` has already completed in
        // `dialFleetConnection`. Record inbound activity before dropping stray
        // relay control frames so heartbeat silence checks see the live link.
        if binaryFrame == nil,
           syncRelayTransportControl(fromText: text) != nil {
          let keepGoing = await self?.noteInboundActivity(task: task, generation: loopGeneration) ?? false
          if !keepGoing { return }
          continue
        }
        do {
          switch try chunkBox.preprocess(
            binaryFrame: binaryFrame,
            text: text,
            decoder: decoder,
            discardNestedDecodeErrors: true
          ) {
          case .envelope(let preprocessed):
            let keepGoing = await self?.deliverPreprocessedFrame(
              preprocessed,
              task: task,
              generation: loopGeneration
            ) ?? false
            if !keepGoing { return }
          case .bufferedOrDroppedChunk:
            // Validated partial chunk or unreadable inner nested envelope:
            // record live wire traffic and continue reading.
            let keepGoing = await self?.noteInboundActivity(task: task, generation: loopGeneration) ?? false
            if !keepGoing { return }
            continue
          case .ignored:
            continue
          }
        } catch {
          await self?.handleReceiveDecodeError(error, task: task, generation: loopGeneration)
          return
        }
      }
    }
    await withTaskCancellationHandler {
      await workerTask.value
    } onCancel: {
      workerTask.cancel()
    }
  }

  private func handleReceiveSocketError(
    _ error: Error,
    task: URLSessionWebSocketTask,
    generation loopGeneration: UInt64
  ) {
    guard socket === task, generation == loopGeneration else { return }
    let reason = task.closeReason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
    machineConnectionLog.notice(
      "fleet socket closed machine=\(self.machineKey, privacy: .public) code=\(task.closeCode.rawValue) reason=\(reason, privacy: .public) error=\(error.localizedDescription, privacy: .public)"
    )
    if heartbeatClosedSocket !== task {
      SyncLiveDropReport.report(
        connection: "fleet",
        routeKind: liveRouteKind,
        closeCode: syncWebSocketCloseCode(task),
        connectionAgeSeconds: liveSinceUptime.map { ProcessInfo.processInfo.systemUptime - $0 },
        error: error
      )
    }
  }

  private func handleReceiveDecodeError(
    _ error: Error,
    task: URLSessionWebSocketTask,
    generation loopGeneration: UInt64
  ) {
    guard socket === task, generation == loopGeneration else { return }
    if let reason = syncFrameDecodeFailure(error) {
      CrashReporting.reportSyncFailure(.fleetFrame, reason: reason, outcome: "receive_stopped")
    }
    machineConnectionLog.error(
      "fleet frame failed machine=\(self.machineKey, privacy: .public) error=\(String(describing: error), privacy: .public)"
    )
  }

  private func noteInboundActivity(
    task: URLSessionWebSocketTask,
    generation loopGeneration: UInt64
  ) -> Bool {
    guard socket === task, generation == loopGeneration else { return false }
    lastInboundUptime = ProcessInfo.processInfo.systemUptime
    return true
  }

  private func deliverPreprocessedFrame(
    _ pre: SyncPreprocessedEnvelope,
    task: URLSessionWebSocketTask,
    generation loopGeneration: UInt64
  ) async -> Bool {
    guard socket === task, generation == loopGeneration else { return false }
    lastInboundUptime = ProcessInfo.processInfo.systemUptime
    await handle(pre, generation: loopGeneration)
    return socket === task && generation == loopGeneration
  }

  private func handle(_ pre: SyncPreprocessedEnvelope, generation frameGeneration: UInt64) async {
    let payload = pre.payload
    switch pre.type {
    case "envelope_chunk":
      let reassembled: Data?
      if let binaryChunk = pre.binaryChunk {
        reassembled = chunkAssembler.addBinary(
          chunkId: binaryChunk.chunkId,
          index: binaryChunk.index,
          total: binaryChunk.total,
          part: binaryChunk.part
        )
      } else {
        guard let dict = payload as? [String: Any],
              let chunkId = dict["chunkId"] as? String,
              let index = dict["index"] as? Int,
              let total = dict["total"] as? Int,
              let part = dict["part"] as? String else { return }
        reassembled = chunkAssembler.add(chunkId: chunkId, index: index, total: total, part: part)
          .map { Data($0.utf8) }
      }
      chunkAssembler.expireStale()
      guard let reassembled,
            let nested = try? await Task.detached(priority: .utility, operation: {
              try syncPreprocessIncomingData(reassembled)
            }).value,
            generation == frameGeneration
      else { return }
      await handle(nested, generation: frameGeneration)
    case "heartbeat":
      if let dict = payload as? [String: Any], (dict["kind"] as? String) == "ping" {
        send(type: "heartbeat", requestId: pre.requestId, payload: [
          "kind": "pong",
          "sentAt": dict["sentAt"] as? String ?? syncHeartbeatSentAt(),
          "dbVersion": 0,
        ])
      }
    case "account_projects_changed":
      Task { await AccountProjectStore.shared.refresh() }
    case "command_ack":
      if let dict = payload as? [String: Any], let accepted = dict["accepted"] as? Bool, !accepted {
        let message = dict["message"] as? String ?? "Remote command rejected."
        var details = [NSLocalizedDescriptionKey: message]
        details["ADEErrorCode"] = dict["code"] as? String ?? (dict["error"] as? [String: Any])?["code"] as? String
        resolve(requestId: pre.requestId, result: .failure(NSError(domain: "ADE", code: 6, userInfo: details)))
      }
    case "command_result", "chat_history", "chat_history_page", "chat_tool_result", "file_response", "relay_reauthorize_result",
         "project_set_icon_result", "roster_chats", "terminal_snapshot", "terminal_history",
         // The project actions Start on and Add project send to a computer
         // that is not the workspace owner.
         "project_browse_result", "project_default_parent_dir", "project_open_result",
         "project_create_result", "project_clone_result", "project_forget_result",
         "project_list_my_github_repos_result":
      if case let .chatHistoryPage(decodedPage) = pre.decodedHotPayload {
        resolve(requestId: pre.requestId, result: .success(decodedPage))
      } else {
        resolve(requestId: pre.requestId, result: .success(payload))
      }
    case "terminal_data":
      handleTerminalData(payload)
    case "terminal_exit":
      handleTerminalExit(payload)
    case "terminal_input_ack":
      if let dict = payload as? [String: Any] { terminalStream.handleAcknowledgement(dict) }
    case "roster_snapshot":
      if case let .rosterSnapshot(snapshot) = pre.decodedHotPayload {
        applyRosterSnapshot(snapshot)
      } else {
        // Legacy fallback when frame bypassed single-pass hot decode.
        let snapshot = await machineConnectionDecodeOffMain(payload, as: RemoteRosterSnapshotPayload.self)
        guard let snapshot, generation == frameGeneration else { return }
        applyRosterSnapshot(snapshot)
      }
    case "roster_delta":
      if case let .rosterDelta(delta) = pre.decodedHotPayload {
        applyRosterDelta(delta)
      } else {
        let delta = await machineConnectionDecodeOffMain(payload, as: RemoteRosterDeltaPayload.self)
        guard let delta, generation == frameGeneration else { return }
        applyRosterDelta(delta)
      }
    case "chat_subscribe":
      if case let .chatSubscribe(frame) = pre.decodedHotPayload {
        if BotChatStreams.shared.claims(sessionId: frame.sessionId, machineKey: machineKey) {
          if let dict = (try? JSONSerialization.jsonObject(with: frame.rawData)) as? [String: Any] {
            await BotChatStreams.shared.receive(type: pre.type, payload: dict, machineKey: machineKey, generation: frameGeneration)
          }
        } else {
          applyDecodedChatSnapshot(frame)
        }
      } else if BotChatStreams.shared.claims(payload, machineKey: machineKey) {
        await BotChatStreams.shared.receive(type: pre.type, payload: payload, machineKey: machineKey, generation: frameGeneration)
      } else {
        await handleChatSnapshot(payload, generation: frameGeneration)
      }
    case "chat_event":
      if case let .chatEvent(frame) = pre.decodedHotPayload {
        if BotChatStreams.shared.claims(sessionId: frame.sessionId, machineKey: machineKey) {
          if let dict = (try? JSONSerialization.jsonObject(with: frame.liveEvent.raw)) as? [String: Any] {
            await BotChatStreams.shared.receive(type: pre.type, payload: dict, machineKey: machineKey, generation: frameGeneration)
          }
        } else {
          applyDecodedChatEvent(frame)
        }
      } else if BotChatStreams.shared.claims(payload, machineKey: machineKey) {
        await BotChatStreams.shared.receive(type: pre.type, payload: payload, machineKey: machineKey, generation: frameGeneration)
      } else {
        await handleChatEvent(payload, generation: frameGeneration)
      }
    case "bots_event":
      BotsStore.shared.handleEvent(payload)
    case "appControl.streamFrame":
      syncService?.receiveAppControlFrame(payload, machineKey: machineKey) { receipt in
        _ = send(type: "appControl.streamAck", requestId: nil, payload: receipt)
      }
    case "appControl.streamEnded":
      syncService?.receiveAppControlEnded(payload, machineKey: machineKey)
    case "macDesktop.streamRecord":
      await syncService?.receiveDesktopRecord(
        payload, machineKey: machineKey,
        acknowledge: { [weak self] receipt in
          _ = self?.send(type: "macDesktop.streamAck", requestId: nil, payload: receipt)
        },
        isCurrent: { [weak self] in self?.generation == frameGeneration && self?.isLive == true }
      )
    case "macDesktop.streamEnded":
      await syncService?.receiveDesktopEnded(payload, machineKey: machineKey) { [weak self] in
        self?.generation == frameGeneration && self?.isLive == true
      }
    case "provider_logins_changed":
      // The account's sign-ins are account-wide: a change seen on any machine reads them again.
      syncService?.noteProviderLoginsChanged()
    case "brain_status":
      // Every few seconds: an update this phone sent that the machine stopped
      // without a restart (agents started, the download failed) says why here,
      // while the link stays up. The rest of the hello's facts stay as read.
      if let brain = (payload as? [String: Any])?["brain"] as? [String: Any],
         let facts = HostUpdateFacts.withBlock(fromBrainStatus: brain, over: hostUpdateFacts, now: Date()) {
        hostUpdateFacts = facts
        onChange?()
      }
    case "host_health":
      // The machine announces an install or an intentional sleep/stop in the
      // last frame before it stops.
      var changed = false
      let updating = parseSyncHostLiveUpdating(payload)
      if updating != hostLiveUpdating {
        hostLiveUpdating = updating
        changed = true
      }
      if (payload as? [String: Any])?["goingAway"] != nil || hostLiveGoingAway != nil {
        let goingAway = parseSyncHostLiveGoingAway(payload)
        if goingAway != hostLiveGoingAway {
          hostLiveGoingAway = goingAway
          changed = true
        }
        if goingAway != nil {
          // Host announced sleep, cloud rest, quit, or drain: drop the dying
          // socket immediately so pending reads fail fast while the run loop's
          // backoff + wake triggers handle clean recovery.
          socket?.cancel(with: .goingAway, reason: nil)
        }
      }
      if changed {
        onChange?()
      }
    default:
      // Changesets, catalogs and anything else are not for a roster peer.
      // Hosts that know `syncRole: "roster"` never send them.
      break
    }
    lastUpdateAt = Date()
  }

  // MARK: - Requests

  @discardableResult
  func send(type: String, requestId: String?, payload: Any, projectId: String? = nil) -> Bool {
    guard let socket else { return false }
    guard let frames = try? syncEncodeEnvelopeFrames(
      type: type,
      requestId: requestId,
      projectId: projectId,
      payload: payload,
      compressionCodec: compressionCodec ?? .gzip,
      compressionThresholdBytes: compressionThresholdBytes,
      chunkedEnvelopes: chunkedEnvelopes,
      maxFrameBytes: maxFrameBytes
    ) else { return false }
    let sendGeneration = generation
    for frame in frames {
      socket.send(.string(frame)) { [weak self] error in
        guard error != nil else { return }
        Task { @MainActor [weak self] in
          guard let self, self.generation == sendGeneration, self.socket === socket else { return }
          self.closeSocket(reason: "Send failed.")
          self.holdDroppedLink()
          self.setPhase(.offline(message: nil))
        }
      }
    }
    return true
  }

  /// Holds what is asked for while the link dials again after a return to the
  /// app or a drop. It is then sent once, over that dial, or fails as with no
  /// link.
  func waitForResumingLink() async throws {
    guard presentedLink == .resuming else { return }
    await resumingWaiters.wait(atMost: linkHoldTask == nil ? nil : SyncLinkHold.requestWait)
    try Task.checkCancellation()
  }

  func request(
    type: String,
    payload: [String: Any],
    requestId: String = UUID().uuidString,
    projectId: String? = nil,
    timeoutNanoseconds: UInt64,
    timeoutMessage: String,
    disconnectOnTimeout: Bool = true,
    accept: ((Any) throws -> Void)? = nil,
    lateWriteAction: String? = nil,
    lateWriteMachineName: String? = nil
  ) async throws -> Any {
    try await waitForResumingLink()
    guard socket != nil, phase == .live else {
      throw NSError(
        domain: "ADE",
        code: 14,
        userInfo: [
          NSLocalizedDescriptionKey: machineConnectionUnreachableMessage,
          "ADEErrorCode": "not_connected",
        ]
      )
    }
    try Task.checkCancellation()
    let lateWrite = lateWriteAction.map { LateWriteWaiter(action: $0, machineName: lateWriteMachineName) }
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        if Task.isCancelled {
          continuation.resume(throwing: CancellationError())
          return
        }
        let timeoutTask = Task { @MainActor [weak self] in
          try? await Task.sleep(nanoseconds: timeoutNanoseconds)
          guard !Task.isCancelled else { return }
          self?.handleRequestTimeout(requestId: requestId, timeoutMessage: timeoutMessage, disconnectOnTimeout: disconnectOnTimeout)
        }
        pending[requestId] = PendingRequest(
          continuation: continuation,
          timeoutTask: timeoutTask,
          accept: accept,
          lateWrite: lateWrite
        )
        if !send(type: type, requestId: requestId, payload: payload, projectId: projectId) {
          resolve(requestId: requestId, result: .failure(NSError(
            domain: "ADE",
            code: 14,
            userInfo: [NSLocalizedDescriptionKey: machineConnectionUnreachableMessage]
          )))
        }
      }
    } onCancel: {
      Task { @MainActor [weak self] in
        guard let self, let pendingRequest = self.pending[requestId] else { return }
        if let lateWrite = pendingRequest.lateWrite {
          self.recordLateWriteWaiter(requestId: requestId, waiter: lateWrite)
        }
        self.resolve(requestId: requestId, result: .failure(CancellationError()))
      }
    }
  }

  private func handleRequestTimeout(requestId: String, timeoutMessage: String, disconnectOnTimeout: Bool) {
    if let pendingRequest = pending[requestId], let lateWrite = pendingRequest.lateWrite {
      recordLateWriteWaiter(requestId: requestId, waiter: lateWrite)
      resolve(
        requestId: requestId,
        result: .failure(SyncRequestTimeout.stillRunningError(machineName: lateWrite.machineName))
      )
    } else {
      resolve(requestId: requestId, result: .failure(SyncRequestTimeout.error(message: timeoutMessage)))
    }
    // No answer may mean a dead link that reads live, but only probe if the
    // socket has actually been silent; a slow/busy cellular link still carrying
    // frames should not tear itself down because one heavy command timed out.
    if syncRequestTimeoutRecoveryAction(
      disconnectOnTimeout: disconnectOnTimeout,
      now: ProcessInfo.processInfo.systemUptime,
      lastInboundMessageAt: lastInboundUptime > 0 ? lastInboundUptime : nil
    ) == .probeTransport {
      probeLink(trigger: "request_timeout")
    }
  }

  private func recordLateWriteWaiter(requestId: String, waiter: LateWriteWaiter) {
    lateWriteWaiters[requestId] = waiter
    lateWriteWaiterOrder.removeAll { $0 == requestId }
    lateWriteWaiterOrder.append(requestId)
    while lateWriteWaiterOrder.count > 32 {
      let oldest = lateWriteWaiterOrder.removeFirst()
      lateWriteWaiters.removeValue(forKey: oldest)
    }
  }

  private func resolve(requestId: String?, result: Result<Any, Error>) {
    guard let requestId else { return }
    guard let request = pending.removeValue(forKey: requestId) else {
      if let waiter = lateWriteWaiters.removeValue(forKey: requestId) {
        lateWriteWaiterOrder.removeAll { $0 == requestId }
        applyLateWriteResult(waiter: waiter, result: result)
      }
      return
    }
    request.timeoutTask.cancel()
    if case .success(let value) = result, let accept = request.accept {
      do {
        try accept(value)
      } catch {
        request.continuation.resume(throwing: error)
        return
      }
    }
    request.continuation.resume(with: result)
  }

  /// A write on this machine answered after this link's client wait ran out.
  /// It is this machine's result: refresh this machine's roster so its lanes
  /// and chats show the write. Never the workspace owner's banner or
  /// projections, which describe another computer.
  private func applyLateWriteResult(waiter: LateWriteWaiter, result: Result<Any, Error>) {
    switch result {
    case .success(let raw):
      do {
        _ = try unwrapSyncCommandResponse(raw)
      } catch {
        let message = SyncUserFacingError.message(for: error)
        machineConnectionLog.notice(
          "late_write_result_failed action=\(waiter.action, privacy: .public) error=\(message, privacy: .public)"
        )
        return
      }
      machineConnectionLog.notice("late_write_result_succeeded action=\(waiter.action, privacy: .public)")
      requestRosterDeltaOrSnapshot()
    case .failure(let error):
      let message = SyncUserFacingError.message(for: error)
      machineConnectionLog.notice(
        "late_write_result_failed action=\(waiter.action, privacy: .public) error=\(message, privacy: .public)"
      )
    }
  }

  /// Store a project's icon on this machine (its own project id and root), the
  /// way the desktop's icon editor does. The roster is asked again after, so
  /// the card shows the new icon.
  func setProjectIcon(projectId: String?, rootPath: String?, png: Data) async throws {
    let raw = try await request(
      type: "project_set_icon_request",
      payload: mobileProjectSetIconPayload(projectId: projectId, rootPath: rootPath, png: png),
      timeoutNanoseconds: 20_000_000_000,
      timeoutMessage: "Timed out changing the project icon."
    )
    guard let result = machineConnectionDecode(raw, as: MobileProjectSetIconResultPayload.self) else {
      throw NSError(domain: "ADE", code: 15, userInfo: [
        NSLocalizedDescriptionKey: "The machine sent an unreadable answer.",
      ])
    }
    guard result.ok else {
      throw NSError(domain: "ADE", code: 15, userInfo: [
        NSLocalizedDescriptionKey: result.message ?? "The machine could not change the icon.",
      ])
    }
    requestRosterSnapshot()
    Task { await AccountProjectStore.shared.refresh(startingNow: true) }
  }

  /// Removes a folder's entry from this machine (`project_forget_request`).
  /// The folder stays on disk. Never queued: it acts on this machine only.
  func forgetProject(projectId: String, rootPath: String?) async throws {
    var payload: [String: Any] = ["projectId": projectId]
    if let rootPath = rootPath?.trimmingCharacters(in: .whitespacesAndNewlines), !rootPath.isEmpty {
      payload["rootPath"] = rootPath
    }
    let raw = try await request(
      type: "project_forget_request",
      payload: payload,
      timeoutNanoseconds: 8_000_000_000,
      timeoutMessage: "Timed out removing that project."
    )
    guard let result = machineConnectionDecode(raw, as: MobileProjectForgetResultPayload.self) else {
      throw NSError(domain: "ADE", code: mobileProjectForgetUnreadableReplyCode, userInfo: [
        NSLocalizedDescriptionKey: "The computer sent an unreadable answer.",
      ])
    }
    guard result.ok else {
      throw NSError(domain: "ADE", code: 15, userInfo: [
        NSLocalizedDescriptionKey: result.message ?? "The computer could not remove the project.",
      ])
    }
    // Off this machine's roster and its offline cache now, so a link that
    // drops before the next snapshot does not keep the row; the snapshot
    // stays the authority.
    let remaining = rosterProjects.filter { $0.projectId != projectId }
    if remaining != rosterProjects {
      rosterProjects = remaining
      rosterRevision &+= 1
      schedulePersistRoster()
      onChange?()
    }
    syncService?.noteProjectRemovedFromMachine(projectId: projectId, rootPath: rootPath, profile: profile)
    requestRosterSnapshot()
  }

  /// Run a remote command on this machine, scoped to a project. Never queued:
  /// a command for another machine must not replay later to a different one.
  func sendCommand(
    action: String,
    args: [String: Any],
    projectId: String?,
    projectRootPath: String?,
    timeoutNanoseconds: UInt64? = nil,
    /// A start's own id for a create (`SyncService.sendCommand`): the host's
    /// ledger answers a repeat with the first call's result.
    commandId: String? = nil,
    queueWhenOffline: Bool = false,
    failurePolicy: SyncAttemptedLiveFailurePolicy = .preserveForManualRetry,
    disconnectOnTimeout: Bool = true
  ) async throws -> Any {
    try checkConnectionRouteSupport(action: action, args: args)
    let commandId = commandId ?? UUID().uuidString
    let holdLateWrite = syncShouldHoldLateWriteResult(
      action: action,
      args: args,
      policy: commandDescriptor(for: action)?.policy,
      queueWhenOffline: queueWhenOffline,
      attemptedLiveFailurePolicy: failurePolicy
    )
    let machineName = syncService?.machineFleet?.machine(for: machineKey)?.name
      ?? hostName
      ?? nonEmptyTrimmed(profile.hostName)
    let raw = try await request(
      type: "command",
      payload: syncCommandEnvelopePayload(
        commandId: commandId,
        action: action,
        args: args,
        projectId: projectId,
        projectRootPath: projectRootPath
      ),
      requestId: commandId,
      timeoutNanoseconds: timeoutNanoseconds ?? SyncRequestTimeout.commandTimeoutNanoseconds(for: action),
      timeoutMessage: SyncRequestTimeout.message,
      disconnectOnTimeout: disconnectOnTimeout,
      lateWriteAction: holdLateWrite ? action : nil,
      lateWriteMachineName: holdLateWrite ? machineName : nil
    )
    return try unwrapSyncCommandResponse(raw)
  }

  /// A `file_request` on this machine. `projectId` names the project whose
  /// files are read (a lane's checkout); nil reads the machine's sync project
  /// (artifacts of its chats).
  func fileRequest(action: String, args: [String: Any], projectId: String? = nil) async throws -> Any {
    let raw = try await request(
      type: "file_request",
      payload: ["action": action, "args": args],
      projectId: projectId,
      timeoutNanoseconds: SyncRequestTimeout.defaultTimeoutNanoseconds,
      timeoutMessage: SyncRequestTimeout.message,
      disconnectOnTimeout: action != "readArtifact" && action != "readArtifactRange"
    )
    if let response = raw as? [String: Any], let ok = response["ok"] as? Bool, ok == false {
      let message = (response["error"] as? [String: Any])?["message"] as? String ?? "File request failed."
      throw NSError(domain: "ADE", code: 8, userInfo: [NSLocalizedDescriptionKey: message])
    }
    if let response = raw as? [String: Any], let result = response["result"] {
      return result
    }
    return raw
  }

  func supportsAction(_ action: String) -> Bool {
    commandDescriptorsByAction[botsCallBaseAction(action)] != nil
  }

  /// A scout chat's action (`bots.call:<id>:<method>`) is checked as `bots.call`.
  func commandDescriptor(for action: String) -> SyncRemoteCommandDescriptor? {
    commandDescriptorsByAction[botsCallBaseAction(action)]
  }

  // MARK: - Heartbeat

  private func startHeartbeat(intervalNanoseconds: UInt64, generation heartbeatGeneration: UInt64) {
    heartbeatTask?.cancel()
    heartbeatTask = Task { @MainActor [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: intervalNanoseconds)
        guard let self, !Task.isCancelled, self.generation == heartbeatGeneration, self.socket != nil else { return }
        let silence = ProcessInfo.processInfo.systemUptime - self.lastInboundUptime
        let interval = TimeInterval(intervalNanoseconds) / 1_000_000_000
        if silence > interval * 3 {
          // Nothing (not even a host ping) for three intervals: the path is
          // dead. Close; the run loop reconnects with backoff.
          machineConnectionLog.notice("fleet heartbeat silence machine=\(self.machineKey, privacy: .public)")
          self.heartbeatClosedSocket = self.socket
          self.socket?.cancel(with: .goingAway, reason: nil)
          return
        }
        if silence >= interval {
          self.send(type: "heartbeat", requestId: nil, payload: [
            "kind": "ping",
            "sentAt": syncHeartbeatSentAt(),
            "dbVersion": 0,
          ])
        }
      }
    }
  }

  // MARK: - Relay authorization

  /// Keeps a relay socket's account proof fresh with the same loop the
  /// project connection runs (`syncRunRelayReauthorizationLoop`). When it
  /// stops (an account change, or retries past the lease) the host closes the
  /// socket at expiry and the run loop redials.
  private func startRelayReauthorization(lease: SyncRelayAuthorizationLease, generation leaseGeneration: UInt64) {
    guard let pairedDeviceId = nonEmptyTrimmed(profile.pairedDeviceId) else { return }
    relayReauthorizationTask?.cancel()
    // No strong self here: the loop's closures hold the connection weakly, and
    // `closeSocket` cancels this task.
    relayReauthorizationTask = Task { @MainActor [weak self] in
      await syncRunRelayReauthorizationLoop(
        lease: lease,
        isCurrent: { [weak self] in
          guard let self else { return false }
          return self.generation == leaseGeneration && self.socket != nil
        },
        makeAttempt: { activeLease -> (requestId: String, payload: [String: Any]) in
          (
            requestId: UUID().uuidString,
            payload: try await syncRelayReauthorizationPayload(deviceId: pairedDeviceId, lease: activeLease)
          )
        },
        perform: { [weak self] attempt in
          guard let self else { throw CancellationError() }
          let timeoutNanoseconds = self.syncService?.relayReauthorizationTimeoutNanoseconds ?? 10_000_000_000
          let raw = try await self.request(
            type: "relay_reauthorize",
            payload: attempt.payload,
            requestId: attempt.requestId,
            timeoutNanoseconds: timeoutNanoseconds,
            timeoutMessage: "Relay authorization refresh timed out."
          )
          return try syncRelayReauthorizationLease(from: raw)
        },
        install: { _ in },
        onAccountChanged: { [weak self] failure in
          guard let self else { return }
          machineConnectionLog.notice(
            "fleet relay account changed machine=\(self.machineKey, privacy: .public) code=\(failure.code, privacy: .public)"
          )
        },
        onGiveUp: { [weak self] error in
          guard let self else { return }
          machineConnectionLog.notice(
            "fleet relay reauthorization gave up machine=\(self.machineKey, privacy: .public) error=\(error.localizedDescription, privacy: .public)"
          )
        }
      )
    }
  }

  // MARK: - Roster

  private func rosterSubscribePayload(includeSinceSeq: Bool = true) -> [String: Any] {
    var payload: [String: Any] = [:]
    if includeSinceSeq, let rosterSeq { payload["sinceSeq"] = rosterSeq }
    if let rosterFocusProjectId {
      payload["focusProjectId"] = rosterFocusProjectId
    }
    return payload
  }

  private func subscribeRoster() {
    send(type: "roster_subscribe", requestId: nil, payload: rosterSubscribePayload(includeSinceSeq: true))
  }

  /// Scope steady-state `roster_delta` updates to one project while the user is
  /// inside it, or pass `nil` on the Hub to catch up every project in one delta.
  func setRosterFocusProjectId(_ projectId: String?) {
    let normalized = nonEmptyTrimmed(projectId)
    guard normalized != rosterFocusProjectId else { return }
    rosterFocusProjectId = normalized
    guard isLive, supportsRosterFocus else { return }
    subscribeRoster()
  }

  /// Prefer a delta against the current seq when live; falls back to full snapshot if no seq.
  func requestRosterDeltaOrSnapshot() {
    guard isLive else { return }
    subscribeRoster()
  }

  /// True while this live connection still has older roster chats to page in
  /// for `projectId`.
  func hasMoreOlderRosterChats(projectId: String) -> Bool {
    guard presentedLink.showsLive,
          let project = rosterProjects.first(where: { $0.projectId == projectId })
    else { return false }
    if let older = rosterOlderChats[projectId] {
      if older.reachedEnd { return false }
      return older.next != nil || project.unloadedChatCount > 0
    }
    return project.unloadedChatCount > 0
  }

  /// True while an older roster chat page request is in flight for `projectId`.
  func isLoadingOlderRosterChats(projectId: String) -> Bool {
    rosterOlderChats[projectId]?.loading == true
  }

  /// True once at least one older-chat paging state exists for `projectId`.
  func hasLoadedOlderRosterChats(projectId: String) -> Bool {
    rosterOlderChats[projectId] != nil
  }

  /// Load older chats of a project (`roster_chats_request`): the next page,
  /// or with `all` every page left. Does nothing when the host sent every chat.
  func loadOlderRosterChats(projectId: String, all: Bool = false) async {
    // The next page starts where a read that is running ends.
    await rosterOlderChatsReread?.value
    for _ in 0..<(all ? 40 : 1) {
      guard presentedLink.showsLive,
            let project = rosterProjects.first(where: { $0.projectId == projectId }),
            project.unloadedChatCount > 0 || rosterOlderChats[projectId] != nil
      else { return }
      var state = rosterOlderChats[projectId] ?? RosterOlderChats()
      guard !state.reachedEnd, !state.loading else { return }
      state.loading = true
      rosterOlderChats[projectId] = state
      onChange?()
      var payload: [String: Any] = ["projectId": projectId, "limit": all ? 500 : 100]
      if let next = state.next { payload["before"] = next.payload }
      guard let page = await requestRosterChats(payload: payload),
            page.projectId == projectId
      else {
        if var failed = rosterOlderChats[projectId] {
          failed.loading = false
          rosterOlderChats[projectId] = failed
          onChange?()
        }
        return
      }
      guard let current = rosterOlderChats[projectId] else { return }
      RosterChatLiveMetaStore.shared.ingest(page.chats)
      rosterOlderChats[projectId] = current.adding(page, isIdRequest: false)
      rosterRevision &+= 1
      onChange?()
      if rosterOlderChats[projectId]?.reachedEnd == true { return }
    }
  }

  /// Fetch chats the head rows leave out, by id. Returns true when any arrived.
  @discardableResult
  func loadRosterChats(projectId: String, ids: [String]) async -> Bool {
    await loadRosterChats(projectId: projectId, ids: ids, scope: nil) == .loaded
  }

  /// Missing parents use the same by-id read as a deep link, but only
  /// while the opening project still owns a partial roster. A real empty
  /// answer is final. Only a failed read merits a bounded retry.
  func loadRosterChats(
    projectId: String, ids: [String], scope: MissingParentReadScope?
  ) async -> RosterChatsLoadOutcome {
    let wanted = ids.filter { !$0.isEmpty }
    func current() -> Bool {
      guard let scope else { return true }
      return !Task.isCancelled && isCurrentReadScope(scope) && hasMoreOlderRosterChats(projectId: projectId)
    }
    guard !wanted.isEmpty, current() else { return .unavailable }
    // request() waits through a resume on this existing connection.
    guard presentedLink.showsLive else { return .unavailable }
    guard let project = rosterProjects.first(where: { $0.projectId == projectId }),
          project.chatTotal != nil else { return .unavailable }
    guard let page = await requestRosterChats(payload: ["projectId": projectId, "ids": wanted, "includeAncestors": true])
    else { return current() ? .retryable : .unavailable }
    guard current(), page.projectId == projectId, !page.chats.isEmpty else { return .unavailable }
    RosterChatLiveMetaStore.shared.ingest(page.chats)
    rosterOlderChats[projectId] = (rosterOlderChats[projectId] ?? RosterOlderChats()).adding(page, isIdRequest: true)
    rosterRevision &+= 1
    onChange?()
    return .loaded
  }

  private func isCurrentReadScope(_ scope: MissingParentReadScope) -> Bool {
    guard let syncService, scope.isCurrent(in: syncService) else { return false }
    return syncService.machineFleet?.connection(for: machineKey) === self
  }

  /// A chat the roster leaves out, found as `SyncService.findUnlistedChat`
  /// finds one on the workspace owner: by id, then in the list as it is now.
  func findUnlistedChat(_ sessionId: String) async {
    if await loadUnlistedChat(sessionId) { return }
    requestRosterSnapshot()
    // A list that arrives cancels the reads by id before it, so the second one
    // waits for it.
    let clock = ContinuousClock()
    let end = clock.now + .seconds(2)
    let generation = rosterOlderChatsGeneration
    while rosterOlderChatsGeneration == generation, clock.now < end, !Task.isCancelled {
      try? await Task.sleep(for: .milliseconds(50))
    }
    guard !Task.isCancelled,
          !rosterProjects.contains(where: { $0.chats.contains { $0.id == sessionId } })
    else { return }
    await loadUnlistedChat(sessionId)
  }

  @discardableResult
  private func loadUnlistedChat(_ sessionId: String) async -> Bool {
    for project in rosterProjects where project.unloadedChatCount > 0 {
      if await loadRosterChats(projectId: project.projectId, ids: [sessionId]) { return true }
    }
    return false
  }

  private func requestRosterChats(payload: [String: Any]) async -> RemoteRosterChatsPayload? {
    let generation = rosterOlderChatsGeneration
    let accountGeneration = syncService?.accountDataGeneration
    do {
      let raw = try await request(
        type: "roster_chats_request",
        payload: payload,
        timeoutNanoseconds: 20_000_000_000,
        timeoutMessage: "Timed out loading older chats."
      )
      guard generation == rosterOlderChatsGeneration,
            accountGeneration == syncService?.accountDataGeneration
      else { return nil }
      let page = await machineConnectionDecodeOffMain(raw, as: RemoteRosterChatsPayload.self)
      guard generation == rosterOlderChatsGeneration,
            accountGeneration == syncService?.accountDataGeneration
      else { return nil }
      return page?.excludingIdentityChats()
    } catch {
      return nil
    }
  }

  /// Ask for a fresh roster snapshot (after an action on this machine).
  func requestRosterSnapshot() {
    guard isLive else { return }
    rosterSeq = nil
    send(type: "roster_subscribe", requestId: nil, payload: rosterSubscribePayload(includeSinceSeq: false))
  }

  private func noteRosterAnswered() {
    guard !rosterAnswered else { return }
    rosterAnswered = true
    onChange?()
    syncService?.ownerRosterReady(machineKey)
  }

  private func applyRosterSnapshot(_ snapshot: RemoteRosterSnapshotPayload) {
    let next = snapshot.projects.map { $0.excludingIdentityChats() }
    rosterSeq = snapshot.seq
    rosterOlderChatsGeneration &+= 1
    let older = rosterOlderChatsAfterSnapshot(rosterOlderChats, previous: rosterProjects, next: next)
    let olderChatsChanged = rosterOlderChats.contains { $0.value.chats != older[$0.key]?.chats }
    rosterOlderChats = older
    if olderChatsChanged {
      rosterRevision &+= 1
      onChange?()
    }
    RosterChatLiveMetaStore.shared.ingest(next)
    if next != rosterProjects {
      rosterProjects = next
      rosterRevision &+= 1
      schedulePersistRoster()
      onChange?()
    }
    noteRosterAnswered()
    applyRosterFreshness(next)
    readStaleOlderRosterChatsAgain()
  }

  /// Reads the older chats a full snapshot left stale again and puts each
  /// project's rows in place at once. A read that fails keeps the rows.
  private func readStaleOlderRosterChatsAgain() {
    rosterOlderChatsReread?.cancel()
    rosterOlderChatsReread = nil
    let stale = rosterOlderChats.filter(\.value.isStale)
    guard !stale.isEmpty else { return }
    let generation = rosterOlderChatsGeneration
    rosterOlderChatsReread = Task { @MainActor [weak self] in
      for (projectId, older) in stale {
        guard let self, !Task.isCancelled, generation == self.rosterOlderChatsGeneration else { return }
        guard let project = self.rosterProjects.first(where: { $0.projectId == projectId }),
              let fresh = await rosterOlderChatsReadAgain(older, project: project, request: { payload in
                await self.requestRosterChats(payload: payload)
              }),
              !Task.isCancelled, generation == self.rosterOlderChatsGeneration
        else { continue }
        RosterChatLiveMetaStore.shared.ingest(fresh.chats)
        self.rosterOlderChats[projectId] = fresh
        self.rosterRevision &+= 1
        self.onChange?()
      }
    }
  }

  private func applyRosterDelta(_ delta: RemoteRosterDeltaPayload) {
    switch rosterApplyDelta(current: rosterProjects, currentSeq: rosterSeq, delta: delta) {
    case .needsSnapshot:
      rosterSeq = nil
      send(type: "roster_subscribe", requestId: nil, payload: [:])
    case .dropped:
      break
    case let .applied(next, seq):
      rosterSeq = seq
      let changedProjectIds = delta.touchedProjectIds
      let delivered = delta.deliveredChatRows(in: next)
      RosterChatLiveMetaStore.shared.ingest(delivered)
      if rosterDeltaChangesContent(changedProjectIds, next: next) {
        // A streaming chat's preview or activity time alone: keep the rows
        // without a structural revision or a fleet rebuild (`MachineFleet.machines`
        // publishes on it). Those rows read the fields from
        // `RosterChatLiveMetaStore`, fed above.
        let liveMetaOnly = rosterChangeIsLiveMetaOnly(
          previous: rosterProjects,
          next: next,
          changedProjectIds: changedProjectIds
        )
        rosterProjects = next
        if liveMetaOnly {
          // Kept for the flush as the app leaves; a preview is not worth
          // writing the whole roster every few seconds.
          rosterPersistDirty = true
          liveMetaRevision &+= 1
        } else {
          schedulePersistRoster()
          rosterRevision &+= 1
          onChange?()
        }
      }
      noteRosterAnswered()
      applyRosterFreshness(delivered)
    }
  }

  private func rosterDeltaChangesContent(
    _ changedProjectIds: Set<String>,
    next: [RemoteRosterProject]
  ) -> Bool {
    guard next.count == rosterProjects.count,
          next.map(\.projectId) == rosterProjects.map(\.projectId)
    else { return true }
    guard !changedProjectIds.isEmpty else { return false }
    for (index, project) in next.enumerated() where changedProjectIds.contains(project.projectId) {
      if rosterProjects[index] != project { return true }
    }
    return false
  }

  private func applyRosterFreshness(_ projects: [RemoteRosterProject]) {
    guard supportsChatLogV2 else { return }
    var generations: [String: Int] = [:]
    for project in projects {
      for chat in project.chats {
        if let generation = chat.historyGeneration { generations[chat.id] = generation }
      }
    }
    registry.applyRosterFreshness(machineKey: machineKey, generationBySessionId: generations)
  }


  /// Updates one chat's Lead configuration in this connection's cached roster
  /// immediately after a Lead mutation succeeds, before the host's next roster
  /// delta lands. When `ifStill` is supplied, only updates rows whose current
  /// `lead` still matches that expected value so a failed write's rollback never
  /// clobbers a fresher avatar or roster delta. Returns true when any row changed.
  func applyLocalSessionLeadUpdate(
    sessionId: String,
    lead: SessionLeadConfig?,
    projectId: String,
    ifStill expectedLead: SessionLeadConfig?? = nil,
    ifNonNil: Bool = false
  ) -> Bool {
    func changes(_ chat: RemoteRosterChat) -> Bool {
      chat.id == sessionId
        && chat.lead != lead
        && (!ifNonNil || chat.lead != nil)
        && (expectedLead.map { $0 == chat.lead } ?? true)
    }
    var changed = false
    if let pIndex = rosterProjects.firstIndex(where: { $0.projectId == projectId }),
       let cIndex = rosterProjects[pIndex].chats.firstIndex(where: changes) {
      rosterProjects[pIndex].chats[cIndex].lead = lead
      changed = true
    }
    if var older = rosterOlderChats[projectId], let cIndex = older.chats.firstIndex(where: changes) {
      older.chats[cIndex].lead = lead
      rosterOlderChats[projectId] = older
      changed = true
    }
    guard changed else { return false }
    rosterRevision &+= 1
    schedulePersistRoster()
    return true
  }

  /// Drops a roster save that waits to run. The fleet calls it when the
  /// account leaves: the account change purges the roster caches, and a save
  /// that captured the old roster must not write it back.
  func discardPendingRosterSave() {
    rosterPersistTask?.cancel()
    rosterPersistTask = nil
    rosterPersistDirty = false
  }

  /// Flushes any pending coalesced roster save on ordinary app backgrounding so
  /// an offline relaunch still sees recent project updates.
  func flushPendingRosterSave() {
    guard rosterPersistDirty || rosterPersistTask != nil else { return }
    rosterPersistTask?.cancel()
    rosterPersistTask = nil
    rosterPersistDirty = false
    guard let key = rosterCacheKey else { return }
    RosterCacheStore.shared.saveBeforeSuspension(rosterProjects, for: key)
  }

  private func schedulePersistRoster() {
    guard let key = rosterCacheKey else { return }
    rosterPersistDirty = true
    // Leading-window 3s coalescing: the window that is open keeps its deadline
    // during a sustained delta stream, so offline state advances with it.
    guard rosterPersistTask == nil else { return }
    let accountGeneration = syncService?.accountDataGeneration
    rosterPersistTask = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 3_000_000_000)
      guard let self, !Task.isCancelled else { return }
      self.rosterPersistTask = nil
      guard self.rosterPersistDirty else { return }
      self.rosterPersistDirty = false
      // An account that left in between took this roster with it.
      guard accountGeneration == self.syncService?.accountDataGeneration else { return }
      RosterCacheStore.shared.save(self.rosterProjects, for: key)
    }
  }

  // MARK: - Chats

  func chatThreadKey(sessionId: String) -> ChatThreadKey? {
    guard let scope = chatScopes[sessionId] else { return nil }
    return ChatThreadKey(
      machineKey: machineKey,
      sessionId: sessionId,
      scope: scope.projectId.isEmpty
        ? .personal
        : .crossProject(projectId: scope.projectId, rootPath: scope.rootPath)
    )
  }

  func isChatSubscribed(_ sessionId: String) -> Bool {
    chatScopes[sessionId] != nil
  }

  func chatSubscriptionIsLive(_ sessionId: String) -> Bool {
    isLive && supportsChatStreaming && chatScopes[sessionId] != nil
  }

  /// Open (or re-snapshot) a chat on this machine. `projectId`/`rootPath` name
  /// the chat's project on this machine.
  @discardableResult
  func subscribeChat(
    sessionId: String,
    projectId: String,
    rootPath: String,
    requestSnapshot: Bool
  ) -> Bool {
    let wasSubscribed = chatScopes[sessionId] != nil
    chatScopes[sessionId] = (projectId, rootPath)
    guard isLive, supportsChatStreaming else { return false }
    if wasSubscribed, !requestSnapshot { return true }
    return sendChatSubscribe(sessionId: sessionId, requestSnapshot: requestSnapshot || !wasSubscribed)
  }

  func unsubscribeChat(sessionId: String) {
    guard let scope = chatScopes.removeValue(forKey: sessionId) else { return }
    chatStreamTraces[sessionId, default: ChatStreamTrace()].unsubscribes += 1
    CrashReporting.breadcrumb("chat.stream", message: "fleet chat_unsubscribe", data: [
      "machine": machineKey,
      "session": sessionId,
    ])
    chatLastSeq.removeValue(forKey: sessionId)
    snapshotWatchdogs.removeValue(forKey: sessionId)?.cancel()
    pendingSnapshotSessionIds.remove(sessionId)
    stalledChatSessionIds.remove(sessionId)
    guard isLive else { return }
    // The host matches the scope of the subscription it drops.
    var payload: [String: Any] = ["sessionId": sessionId]
    applyChatScope(scope, to: &payload)
    send(type: "chat_unsubscribe", requestId: nil, payload: payload)
  }

  /// A chat's scope on the wire. An empty project id is a personal chat: it is
  /// tagged as one so the host never binds it to a project's session.
  private func applyChatScope(_ scope: (projectId: String, rootPath: String), to payload: inout [String: Any]) {
    if scope.projectId.isEmpty {
      payload["chatScope"] = "personal"
      return
    }
    payload["projectId"] = scope.projectId
    if !scope.rootPath.isEmpty { payload["projectRootPath"] = scope.rootPath }
  }

  private func restoreChatSubscriptions() {
    // Open scout chats subscribe on the new socket themselves (`chatScope: "bot"`).
    BotChatStreams.shared.linksChanged()
    guard supportsChatStreaming else { return }
    for sessionId in chatScopes.keys.sorted() {
      sendChatSubscribe(sessionId: sessionId, requestSnapshot: false)
    }
  }

  @discardableResult
  private func sendChatSubscribe(sessionId: String, requestSnapshot: Bool) -> Bool {
    guard let scope = chatScopes[sessionId] else { return false }
    var payload: [String: Any] = [
      "sessionId": sessionId,
      "maxBytes": syncChatSubscriptionMaxBytes,
    ]
    applyChatScope(scope, to: &payload)
    let resumePoint = chatThreadKey(sessionId: sessionId).flatMap { registry.resumePoint(for: $0) }
    for (field, value) in chatThreadSubscribeResumeFields(
      hostSupportsChatLogV2: supportsChatLogV2,
      includeResume: !requestSnapshot,
      resumePoint: resumePoint,
      legacySinceSeq: chatLastSeq[sessionId]
    ) {
      payload[field] = value
    }
    let sent = send(type: "chat_subscribe", requestId: nil, payload: payload)
    var trace = chatStreamTraces[sessionId, default: ChatStreamTrace()]
    trace.noteSubscribe(
      sent: sent,
      requestSnapshot: requestSnapshot,
      resume: payload["sinceSequence"] != nil ? "sequence" : payload["sinceSeq"] != nil ? "seq" : "none"
    )
    chatStreamTraces[sessionId] = trace
    CrashReporting.breadcrumb("chat.stream", message: "fleet chat_subscribe", data: [
      "machine": machineKey,
      "session": sessionId,
      "sent": String(sent),
      "requestSnapshot": String(requestSnapshot),
      "resume": trace.lastSubscribeResume,
    ])
    guard sent else { return false }
    if requestSnapshot {
      pendingSnapshotSessionIds.insert(sessionId)
      stalledChatSessionIds.remove(sessionId)
      startSnapshotWatchdog(sessionId: sessionId, attempt: 0)
    }
    return true
  }

  func requestChatSnapshot(sessionId: String) {
    guard chatScopes[sessionId] != nil else { return }
    stalledChatSessionIds.remove(sessionId)
    sendChatSubscribe(sessionId: sessionId, requestSnapshot: true)
  }

  private func startSnapshotWatchdog(sessionId: String, attempt: Int) {
    snapshotWatchdogs.removeValue(forKey: sessionId)?.cancel()
    let watchdogGeneration = generation
    snapshotWatchdogs[sessionId] = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 10_000_000_000)
      guard let self, !Task.isCancelled, self.generation == watchdogGeneration,
            self.pendingSnapshotSessionIds.contains(sessionId) else { return }
      self.snapshotWatchdogs.removeValue(forKey: sessionId)
      if attempt < 2, self.isLive {
        self.sendChatSubscribe(sessionId: sessionId, requestSnapshot: true)
        self.startSnapshotWatchdog(sessionId: sessionId, attempt: attempt + 1)
        return
      }
      self.pendingSnapshotSessionIds.remove(sessionId)
      self.stalledChatSessionIds.insert(sessionId)
      if let key = self.chatThreadKey(sessionId: sessionId) {
        self.registry.markSnapshotStalled(key, message: nil)
      }
      self.onChange?()
    }
  }

  private func applyDecodedChatSnapshot(_ frame: SyncDecodedChatSubscribeFrame) {
    let sessionId = frame.sessionId
    let rawEventCount = frame.rawEventCount
    guard supportsChatStreaming else {
      noteSnapshotDropped(sessionId: sessionId, reason: "noChatStreaming", rawEventCount: rawEventCount)
      return
    }
    guard chatScopes[sessionId] != nil else {
      noteSnapshotDropped(sessionId: sessionId, reason: "notSubscribed", rawEventCount: rawEventCount)
      return
    }
    if let unavailable = frame.unavailable {
      let code = unavailable.code ?? "unknown"
      let message = unavailable.message?.trimmingCharacters(in: .whitespacesAndNewlines)
      CrashReporting.breadcrumb("chat.stream", message: "fleet chat_subscribe unavailable", data: [
        "machine": machineKey,
        "session": sessionId,
        "code": code,
      ])
      chatStreamTraces[sessionId, default: ChatStreamTrace()].unavailableCode = code
      pendingSnapshotSessionIds.remove(sessionId)
      snapshotWatchdogs.removeValue(forKey: sessionId)?.cancel()
      stalledChatSessionIds.insert(sessionId)
      if let key = chatThreadKey(sessionId: sessionId) {
        registry.markSnapshotStalled(key, message: message?.isEmpty == false ? message : nil)
      }
      onChange?()
      return
    }
    guard var decoded = frame.snapshot else {
      noteSnapshotDropped(sessionId: sessionId, reason: "decodeFailed", rawEventCount: rawEventCount)
      return
    }
    decoded.hostSupportsChatLogV2 = supportsChatLogV2
    guard let key = chatThreadKey(sessionId: sessionId) else {
      noteSnapshotDropped(sessionId: sessionId, reason: "unsubscribedDuringDecode", rawEventCount: rawEventCount)
      return
    }
    var trace = chatStreamTraces[sessionId, default: ChatStreamTrace()]
    trace.noteSnapshotApplied(
      rawEventCount: rawEventCount,
      decodedEventCount: decoded.events.count,
      resumed: decoded.resumed,
      gap: decoded.gap
    )
    chatStreamTraces[sessionId] = trace
    CrashReporting.breadcrumb("chat.stream", message: "fleet chat_subscribe ack", data: [
      "machine": machineKey,
      "session": sessionId,
      "rawEvents": String(rawEventCount),
      "decodedEvents": String(decoded.events.count),
      "resumed": String(decoded.resumed),
      "resumeKind": decoded.resumeKind ?? "nil",
      "gap": String(decoded.gap),
      "truncated": String(decoded.truncated),
    ])
    registry.routeSnapshot(decoded, key: key)
    syncService?.ingestThreadCommentSnapshot(decoded.threadComments, sessionId: sessionId)
    pendingSnapshotSessionIds.remove(sessionId)
    snapshotWatchdogs.removeValue(forKey: sessionId)?.cancel()
    stalledChatSessionIds.remove(sessionId)
    if !decoded.resumed || decoded.resumeKind == "sequence" {
      chatLastSeq.removeValue(forKey: sessionId)
    }
  }

  private func applyDecodedChatEvent(_ frame: SyncDecodedChatEventFrame) {
    guard supportsChatStreaming else { return }
    let sessionId = frame.sessionId
    guard chatScopes[sessionId] != nil else {
      chatStreamTraces[sessionId]?.liveEventsDropped += 1
      return
    }
    if let seq = frame.seq, let lastSeq = chatLastSeq[sessionId], seq <= lastSeq {
      chatStreamTraces[sessionId, default: ChatStreamTrace()].liveEventsDroppedAsOld += 1
      return
    }
    guard let key = chatThreadKey(sessionId: sessionId) else {
      chatStreamTraces[sessionId, default: ChatStreamTrace()].liveEventsDropped += 1
      return
    }
    chatStreamTraces[sessionId, default: ChatStreamTrace()].noteLiveEvent()
    if let seq = frame.seq { chatLastSeq[sessionId] = seq }
    registry.routeLive(frame.liveEvent, key: key)
    let typeName = frame.liveEvent.envelope.event.typeName
    if typeName == "session_meta_updated" || typeName == "system_notice" {
      if let dict = (try? JSONSerialization.jsonObject(with: frame.liveEvent.raw)) as? [String: Any] {
        syncService?.applyChatSessionMetaModeUpdateIfNeeded(envelope: frame.liveEvent.envelope, rawPayload: dict)
        syncService?.applyCrossMachineHandoffNoticeIfNeeded(sessionId: sessionId, rawPayload: dict)
      }
    }
  }

  private func handleChatSnapshot(_ payload: Any, generation frameGeneration: UInt64) async {
    guard let dict = payload as? [String: Any],
          let sessionId = dict["sessionId"] as? String
    else { return }
    let rawEventCount = (dict["events"] as? [Any])?.count ?? 0
    guard supportsChatStreaming else {
      noteSnapshotDropped(sessionId: sessionId, reason: "noChatStreaming", rawEventCount: rawEventCount)
      return
    }
    guard chatScopes[sessionId] != nil else {
      noteSnapshotDropped(sessionId: sessionId, reason: "notSubscribed", rawEventCount: rawEventCount)
      return
    }
    // Not a snapshot: the host could not serve this chat. Never apply its
    // empty `events`, which would read as an empty chat; settle the request
    // and show the host's reason (Retry asks again).
    if let unavailable = dict["unavailable"] as? [String: Any] {
      let code = unavailable["code"] as? String ?? "unknown"
      let message = (unavailable["message"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
      CrashReporting.breadcrumb("chat.stream", message: "fleet chat_subscribe unavailable", data: [
        "machine": machineKey,
        "session": sessionId,
        "code": code,
      ])
      chatStreamTraces[sessionId, default: ChatStreamTrace()].unavailableCode = code
      pendingSnapshotSessionIds.remove(sessionId)
      snapshotWatchdogs.removeValue(forKey: sessionId)?.cancel()
      stalledChatSessionIds.insert(sessionId)
      if let key = chatThreadKey(sessionId: sessionId) {
        registry.markSnapshotStalled(key, message: message?.isEmpty == false ? message : nil)
      }
      onChange?()
      return
    }
    let hostSupportsChatLogV2 = supportsChatLogV2
    let decoded = await Task.detached(priority: .userInitiated) {
      chatThreadDecodeSnapshot(dict, hostSupportsChatLogV2: hostSupportsChatLogV2)
    }.value
    guard let decoded else {
      noteSnapshotDropped(sessionId: sessionId, reason: "decodeFailed", rawEventCount: rawEventCount)
      return
    }
    guard generation == frameGeneration else {
      noteSnapshotDropped(sessionId: sessionId, reason: "staleSocket", rawEventCount: rawEventCount)
      return
    }
    guard chatScopes[sessionId] != nil, let key = chatThreadKey(sessionId: sessionId) else {
      noteSnapshotDropped(sessionId: sessionId, reason: "unsubscribedDuringDecode", rawEventCount: rawEventCount)
      return
    }
    var trace = chatStreamTraces[sessionId, default: ChatStreamTrace()]
    trace.noteSnapshotApplied(
      rawEventCount: rawEventCount,
      decodedEventCount: decoded.events.count,
      resumed: decoded.resumed,
      gap: decoded.gap
    )
    chatStreamTraces[sessionId] = trace
    CrashReporting.breadcrumb("chat.stream", message: "fleet chat_subscribe ack", data: [
      "machine": machineKey,
      "session": sessionId,
      "rawEvents": String(rawEventCount),
      "decodedEvents": String(decoded.events.count),
      "resumed": String(decoded.resumed),
      "resumeKind": decoded.resumeKind ?? "nil",
      "gap": String(decoded.gap),
      "truncated": String(decoded.truncated),
    ])
    registry.routeSnapshot(decoded, key: key)
    syncService?.ingestThreadCommentSnapshot(decoded.threadComments, sessionId: sessionId)
    pendingSnapshotSessionIds.remove(sessionId)
    snapshotWatchdogs.removeValue(forKey: sessionId)?.cancel()
    stalledChatSessionIds.remove(sessionId)
    if !decoded.resumed || decoded.resumeKind == "sequence" {
      chatLastSeq.removeValue(forKey: sessionId)
    }
  }

  private func handleChatEvent(_ payload: Any, generation frameGeneration: UInt64) async {
    guard supportsChatStreaming,
          let dict = payload as? [String: Any],
          let sessionId = dict["sessionId"] as? String
    else { return }
    guard chatScopes[sessionId] != nil else {
      chatStreamTraces[sessionId]?.liveEventsDropped += 1
      return
    }
    let seq = (dict["seq"] as? NSNumber)?.intValue
    if let seq, let lastSeq = chatLastSeq[sessionId], seq <= lastSeq {
      chatStreamTraces[sessionId, default: ChatStreamTrace()].liveEventsDroppedAsOld += 1
      return
    }
    let decoded = await Task.detached(priority: .userInitiated) {
      chatThreadDecodeLiveEvent(dict)
    }.value
    guard let decoded, generation == frameGeneration, chatScopes[sessionId] != nil,
          let key = chatThreadKey(sessionId: sessionId)
    else {
      chatStreamTraces[sessionId, default: ChatStreamTrace()].liveEventsDropped += 1
      return
    }
    chatStreamTraces[sessionId, default: ChatStreamTrace()].noteLiveEvent()
    if let seq { chatLastSeq[sessionId] = seq }
    registry.routeLive(decoded, key: key)
    // A change made somewhere else (model, effort, access mode, title) and a
    // move's state notices also update the chat's cached summary, as they do
    // for chats on the workspace owner.
    syncService?.applyChatSessionMetaModeUpdateIfNeeded(envelope: decoded.envelope, rawPayload: dict)
    syncService?.applyCrossMachineHandoffNoticeIfNeeded(sessionId: sessionId, rawPayload: dict)
  }

  private func noteSnapshotDropped(sessionId: String, reason: String, rawEventCount: Int) {
    chatStreamTraces[sessionId, default: ChatStreamTrace()].noteSnapshotDropped(reason: reason)
    CrashReporting.breadcrumb("chat.stream", message: "fleet chat_subscribe ack dropped", data: [
      "machine": machineKey,
      "session": sessionId,
      "reason": reason,
      "rawEvents": String(rawEventCount),
    ])
  }

  /// Everything this connection knows about one chat's stream, for the
  /// empty-thread report. Names and counts only.
  func chatStreamDiagnostics(sessionId: String) -> [String: String] {
    var fields = (chatStreamTraces[sessionId] ?? ChatStreamTrace()).fields
    fields["path"] = "fleet"
    fields["connLive"] = String(isLive)
    fields["connPhase"] = {
      switch phase {
      case .idle: return "idle"
      case .connecting: return "connecting"
      case .live: return "live"
      case .offline: return "offline"
      case .needsUpdate: return "needsUpdate"
      case .needsAttention: return "needsAttention"
      }
    }()
    fields["connRoute"] = liveRouteKind.map { String(describing: $0) } ?? "nil"
    fields["connSocketCloses"] = String(socketCloseCount)
    fields["hostAppVersion"] = hostAppVersion ?? "nil"
    fields["hostChatStreaming"] = String(supportsChatStreaming)
    fields["hostChatLogV2"] = String(supportsChatLogV2)
    fields["subscribed"] = String(chatScopes[sessionId] != nil)
    fields["snapshotPending"] = String(pendingSnapshotSessionIds.contains(sessionId))
    fields["snapshotStalled"] = String(stalledChatSessionIds.contains(sessionId))
    fields["legacyLastSeq"] = chatLastSeq[sessionId].map(String.init) ?? "nil"
    return fields
  }

  /// One older page for a chat on this machine.
  func fetchOlderPage(
    sessionId: String,
    request olderRequest: ChatThreadOlderRequest
  ) async throws -> ChatThreadOlderPageInput {
    guard let scope = chatScopes[sessionId] else {
      throw NSError(domain: "ADE", code: 27, userInfo: [NSLocalizedDescriptionKey: "Open the chat to load earlier messages."])
    }
    var payload: [String: Any] = [
      "sessionId": sessionId,
      "maxBytes": syncChatHistoryTailPageMaxBytes,
    ]
    applyChatScope(scope, to: &payload)
    if supportsChatLogV2 { payload["chatLogV2"] = true }
    switch olderRequest {
    case .beforeSequence(let sequence): payload["beforeSequence"] = sequence
    case .beforeOffset(let offset): payload["beforeOffset"] = max(0, offset)
    }
    let commandCanPage: Bool = {
      switch olderRequest {
      case .beforeOffset: return true
      case .beforeSequence: return supportsChatHistoryPageBySequence
      }
    }()
    do {
      let raw = try await request(
        type: "chat_history",
        payload: payload,
        timeoutNanoseconds: 8_000_000_000,
        timeoutMessage: "Timed out loading earlier chat messages."
      )
      let decoded = try await decodeOlderPage(raw, sessionId: sessionId)
      guard decoded.unavailable, commandCanPage else { return decoded }
    } catch where isSyncRequestTimeoutError(error) && commandCanPage {
      // A handler that never answers `chat_history` falls through as well.
    }
    // The socket handler cannot serve this chat's history; the command can.
    var args: [String: Any] = ["sessionId": sessionId, "maxBytes": syncChatHistoryTailPageMaxBytes]
    switch olderRequest {
    case .beforeSequence(let sequence): args["beforeSequence"] = sequence
    case .beforeOffset(let offset): args["beforeOffset"] = offset
    }
    let personal = scope.projectId.isEmpty
    let commandRaw = try await sendCommand(
      action: personal ? "personalChats.getEventHistoryPage" : "chat.getChatEventHistoryPage",
      args: args,
      projectId: personal ? nil : scope.projectId,
      projectRootPath: personal || scope.rootPath.isEmpty ? nil : scope.rootPath,
      timeoutNanoseconds: 8_000_000_000
    )
    return try await decodeOlderPage(commandRaw, sessionId: sessionId)
  }

  private func decodeOlderPage(_ raw: Any, sessionId: String) async throws -> ChatThreadOlderPageInput {
    if var alreadyDecoded = raw as? ChatThreadOlderPageInput {
      if alreadyDecoded.sessionId.isEmpty {
        alreadyDecoded.sessionId = sessionId
      }
      return alreadyDecoded
    }
    let decoded = await Task.detached(priority: .userInitiated) {
      chatThreadDecodeOlderPage(raw, requestedSessionId: sessionId)
    }.value
    guard let decoded else {
      throw NSError(domain: "ADE", code: 28, userInfo: [NSLocalizedDescriptionKey: "Could not read earlier chat messages."])
    }
    return decoded
  }
}

// MARK: - Pure helpers

/// Waits before each retry of a machine that does not answer.
private let machineConnectionRetryDelaysSeconds: [Double] = [5, 15, 60, 120, 120, 120]

/// The wait before the next dial after `failures` failures in a row, with
/// jitter: 5 s, 15 s, 1 min, then 2 min (the desktop's longest wait), for about
/// the desktop's 10 minutes. Nil once those run out: the machine then
/// shows "Offline · Tap to retry" and is not dialed again until a retry
/// trigger. A switched-off machine used to cost a dial every 5 minutes for as
/// long as the app was open.
func machineConnectionBackoffNanoseconds(failures: Int, jitter: Double = Double.random(in: 0.8...1.2)) -> UInt64? {
  let index = max(failures, 1) - 1
  guard index < machineConnectionRetryDelaysSeconds.count else { return nil }
  return UInt64(machineConnectionRetryDelaysSeconds[index] * jitter * 1_000_000_000)
}

/// The error text when a computer cannot take a request right now.
let machineConnectionUnreachableMessage = "Can’t reach this computer right now."

func machineConnectionDecode<T: Decodable>(_ payload: Any, as type: T.Type) -> T? {
  guard JSONSerialization.isValidJSONObject(payload),
        let data = try? JSONSerialization.data(withJSONObject: payload)
  else { return nil }
  return try? JSONDecoder().decode(type, from: data)
}

/// `machineConnectionDecode` on a background thread: a roster payload is
/// large enough that decoding it on the main actor hangs the app.
func machineConnectionDecodeOffMain<T: Decodable & Sendable>(_ payload: Any, as type: T.Type) async -> T? {
  await Task.detached(priority: .userInitiated) {
    machineConnectionDecode(payload, as: type)
  }.value
}

/// The string without surrounding whitespace, or nil when nothing is left.
func nonEmptyTrimmed(_ value: String?) -> String? {
  guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
  return trimmed
}
