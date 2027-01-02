import XCTest
@testable import ADE

/// Covers the decision logic behind transport selection: which endpoints are
/// raced, in what order, how far apart, and when a healthy connection is
/// allowed to be replaced.
final class SyncTransportSelectionTests: XCTestCase {
  private let relayRoute = "wss://relay.ade.app/connect/machine-key"
  private let secondRelayRoute = "wss://relay.ade.app/connect/other-key"

  private func attempt(_ address: String, port: Int = 4599) -> SyncConnectionEndpointAttempt {
    SyncConnectionEndpointAttempt(address: address, port: port)
  }

  // MARK: - One race

  func testRelayJoinsTheSameRaceBehindTheLeadingDirectCandidate() {
    let plan = syncConnectionRaceCandidatePlan(rankedAttempts: [
      attempt("192.168.1.8"),
      attempt(relayRoute),
      attempt("100.75.20.63"),
    ])

    XCTAssertEqual(plan.map(\.endpoint.address), ["192.168.1.8", relayRoute, "100.75.20.63"])
    XCTAssertEqual(plan[0].delayNanoseconds, 0)
    // Held back briefly rather than waiting out the whole direct race.
    XCTAssertEqual(plan[1].delayNanoseconds, SyncConnectionRaceTiming.relayJoinDelayNanoseconds)
    XCTAssertLessThan(
      plan[1].delayNanoseconds,
      SyncConnectionRaceTiming.overallBudgetNanoseconds
    )
  }

  func testRelayLeadingTheRankingIsDialedImmediately() {
    let plan = syncConnectionRaceCandidatePlan(rankedAttempts: [
      attempt(relayRoute),
      attempt("192.168.1.8"),
    ])

    XCTAssertEqual(plan[0].endpoint.address, relayRoute)
    XCTAssertEqual(plan[0].delayNanoseconds, 0)
  }

  // MARK: - Failure memory

  func testRankingSchedulesRecentlyFailingEndpointsLastWithoutRemovingThem() {
    let now: TimeInterval = 10_000
    let states = [
      HostConnectionEndpointState(
        endpoint: "192.168.1.8",
        lastSucceededAt: now - 30,
        lastFailedAt: now - 5,
        consecutiveFailures: 2
      ),
    ]

    let ranked = syncRankedEndpointAttempts(
      directAttempts: [attempt("192.168.1.8"), attempt("100.75.20.63")],
      relayRoutes: [relayRoute],
      relayPort: 443,
      endpointStates: states,
      now: now
    )

    XCTAssertEqual(ranked.last?.address, "192.168.1.8")
    XCTAssertEqual(ranked.count, 3, "a failing endpoint is demoted, never dropped")
  }

  func testSingleFailureOrAStaleStreakDoesNotDemote() {
    let now: TimeInterval = 10_000
    let oneFailure = HostConnectionEndpointState(
      endpoint: "192.168.1.8",
      lastFailedAt: now - 5,
      consecutiveFailures: 1
    )
    let staleStreak = HostConnectionEndpointState(
      endpoint: "192.168.1.8",
      lastFailedAt: now - (SyncEndpointFailureMemory.recentFailureWindowSeconds + 10),
      consecutiveFailures: 5
    )

    XCTAssertFalse(syncEndpointIsRecentlyFailing(oneFailure, now: now))
    XCTAssertFalse(syncEndpointIsRecentlyFailing(staleStreak, now: now))
  }

  func testFailuresAccumulateAndSuccessResetsThemWhileKeepingReadyV2() {
    let failedOnce = syncEndpointStatesMarkingFailed(
      nil,
      endpoints: [relayRoute],
      at: 100
    )
    let failedTwice = syncEndpointStatesMarkingFailed(
      failedOnce,
      endpoints: [relayRoute],
      at: 200
    )
    XCTAssertEqual(failedTwice.first?.consecutiveFailures, 2)
    XCTAssertTrue(syncEndpointIsRecentlyFailing(failedTwice.first, now: 210))

    var negotiated = failedTwice
    negotiated[0].negotiatedReadyV2 = true
    let succeeded = syncEndpointStatesMarkingSucceeded(
      negotiated,
      endpoint: relayRoute,
      at: 300,
      retaining: [relayRoute]
    )
    XCTAssertNil(succeeded.first?.consecutiveFailures)
    XCTAssertNil(succeeded.first?.lastFailedAt)
    XCTAssertEqual(
      succeeded.first?.negotiatedReadyV2,
      true,
      "ready-v2 is a property of the relay, not of one attempt"
    )
  }

  func testOnlyRouteFailuresAreRecordedAgainstAnEndpoint() {
    XCTAssertFalse(syncEndpointFailureIsMeaningful(CancellationError()))
    XCTAssertFalse(syncEndpointFailureIsMeaningful(SyncRelayDialInFlight()))
    XCTAssertFalse(
      syncEndpointFailureIsMeaningful(SyncRelayAuthorizationRequirement.signInRequired),
      "a missing account credential says nothing about the route"
    )
    XCTAssertFalse(syncEndpointFailureIsMeaningful(NSError(domain: "ADE", code: 31)))
    // ADE 25 is the socket-open timeout: that IS the endpoint failing.
    XCTAssertTrue(syncEndpointFailureIsMeaningful(NSError(domain: "ADE", code: 25)))
  }

  // MARK: - Interface awareness

  func testLocalLinkCandidatesAreScheduledLastOnACellularOnlyPath() {
    let ranked = syncRankedEndpointAttempts(
      directAttempts: [attempt("192.168.1.8"), attempt("100.75.20.63")],
      relayRoutes: [relayRoute],
      relayPort: 443,
      deprioritizeLocalLinkCandidates: true
    )

    XCTAssertEqual(ranked.last?.address, "192.168.1.8")
    // Tailscale works over cellular, so the tailnet route keeps its place.
    XCTAssertEqual(ranked.first?.address, "100.75.20.63")
  }

  func testLoopbackAndTailnetAreNotTreatedAsLocalLinkOnly() {
    XCTAssertTrue(syncIsLocalLinkOnlyCandidate("192.168.1.8"))
    XCTAssertTrue(syncIsLocalLinkOnlyCandidate("mac.local"))
    XCTAssertFalse(syncIsLocalLinkOnlyCandidate("127.0.0.1"))
    XCTAssertFalse(syncIsLocalLinkOnlyCandidate("100.75.20.63"))
    XCTAssertFalse(syncIsLocalLinkOnlyCandidate(relayRoute))
  }

  // MARK: - Network fingerprint memory

  func testFingerprintDistinguishesNetworksAndSurvivesAMissingAddress() {
    XCTAssertEqual(
      syncNetworkFingerprint(
        usesWiFi: true,
        usesCellular: false,
        usesWiredEthernet: false,
        interfaceAddresses: [
          SyncNetworkInterfaceAddress(interfaceName: "lo0", address: "127.0.0.1"),
          SyncNetworkInterfaceAddress(interfaceName: "en0", address: "192.168.1.42"),
        ]
      ),
      "wifi:192.168.1"
    )
    XCTAssertEqual(
      syncNetworkFingerprint(usesWiFi: true, usesCellular: false, usesWiredEthernet: false),
      "wifi"
    )
    XCTAssertEqual(
      syncNetworkFingerprint(usesWiFi: false, usesCellular: true, usesWiredEthernet: false),
      "cell"
    )
  }

  func testRememberedWinnerForThisNetworkIsHoistedToSlotZero() {
    let memory = syncNetworkRouteMemoryRecording(
      nil,
      fingerprint: "cell",
      endpoint: relayRoute,
      at: 100
    )
    let ranked = [attempt("192.168.1.8"), attempt("100.75.20.63"), attempt(relayRoute, port: 443)]

    let hoisted = syncEndpointAttemptsHoisting(
      ranked,
      preferredAddresses: [syncRememberedEndpoint(in: memory, fingerprint: "cell")].compactMap { $0 }
    )

    XCTAssertEqual(hoisted.first?.address, relayRoute)
    XCTAssertEqual(hoisted.count, ranked.count)
  }

  func testNetworkMemoryOutranksTheGlobalLastGood() {
    // Home LAN remembered for this Wi-Fi, but the last connection anywhere was
    // the relay (from cellular). On this network the LAN route must lead.
    let memory = syncNetworkRouteMemoryRecording(
      nil,
      fingerprint: "wifi:192.168.1",
      endpoint: "192.168.1.8",
      at: 100
    )
    let ranked = [attempt(relayRoute, port: 443), attempt("192.168.1.8")]

    let hoisted = syncEndpointAttemptsHoisting(
      ranked,
      preferredAddresses: [
        syncRememberedEndpoint(in: memory, fingerprint: "wifi:192.168.1"),
        relayRoute,
      ].compactMap { $0 }
    )

    XCTAssertEqual(hoisted.map(\.address), ["192.168.1.8", relayRoute])
  }

  func testAnUnknownNetworkRemembersNothing() {
    XCTAssertNil(
      syncNetworkFingerprint(usesWiFi: false, usesCellular: false, usesWiredEthernet: false)
    )
    XCTAssertNil(syncRememberedEndpoint(in: nil, fingerprint: nil))
    XCTAssertTrue(
      syncNetworkRouteMemoryRecording(nil, fingerprint: nil, endpoint: relayRoute, at: 1).isEmpty
    )
  }

  func testHoistingOnlyReordersTheVettedSet() {
    let vetted = [attempt("192.168.1.8")]

    // A relay URL that address/authorization policy already excluded must not
    // re-enter the race by being the remembered or last-good address.
    let hoisted = syncEndpointAttemptsHoisting(vetted, preferredAddresses: [relayRoute])

    XCTAssertEqual(hoisted.map(\.address), ["192.168.1.8"])
  }

  func testRouteMemoryIsMostRecentlyUsedAndCapped() {
    var memory: [HostConnectionNetworkRouteMemory] = []
    for index in 0..<(syncNetworkRouteMemoryCapacity + 3) {
      memory = syncNetworkRouteMemoryRecording(
        memory,
        fingerprint: "wifi:10.0.\(index)",
        endpoint: "10.0.\(index).5",
        at: TimeInterval(index)
      )
    }

    XCTAssertEqual(memory.count, syncNetworkRouteMemoryCapacity)
    XCTAssertEqual(memory.first?.fingerprint, "wifi:10.0.\(syncNetworkRouteMemoryCapacity + 2)")

    let updated = syncNetworkRouteMemoryRecording(
      memory,
      fingerprint: memory[2].fingerprint,
      endpoint: "10.0.99.1",
      at: 500
    )
    XCTAssertEqual(updated.first?.endpoint, "10.0.99.1")
    XCTAssertEqual(
      updated.filter { $0.fingerprint == memory[2].fingerprint }.count,
      1,
      "re-recording a network replaces its entry instead of duplicating it"
    )
  }

  // MARK: - Persisted shape compatibility

  func testAProfileSavedBeforeFailureMemoryStillDecodes() throws {
    // Every paired machine on an upgrading device is stored in this shape. A
    // decode failure here silently unpairs them, so the new fields must all be
    // optional and absent-tolerant.
    let legacy = """
    {
      "port": 4599,
      "authKind": "paired",
      "pairedDeviceId": "device-1",
      "lastRemoteDbVersion": 42,
      "lastHostDeviceId": "host-1",
      "lastSuccessfulAddress": "192.168.1.8",
      "savedAddressCandidates": ["192.168.1.8", "100.75.20.63"],
      "discoveredLanAddresses": ["192.168.1.8"],
      "tailscaleAddress": "100.75.20.63",
      "endpointStates": [{"endpoint": "192.168.1.8", "lastSucceededAt": 1700000000}],
      "updatedAt": "2026-01-01T00:00:00Z"
    }
    """

    let profile = try JSONDecoder().decode(
      HostConnectionProfile.self,
      from: Data(legacy.utf8)
    )

    XCTAssertEqual(profile.lastSuccessfulAddress, "192.168.1.8")
    XCTAssertEqual(profile.endpointStates?.count, 1)
    XCTAssertEqual(profile.endpointStates?.first?.lastSucceededAt, 1_700_000_000)
    XCTAssertNil(profile.endpointStates?.first?.consecutiveFailures)
    XCTAssertNil(profile.endpointStates?.first?.negotiatedReadyV2)
    XCTAssertNil(profile.networkRouteMemory)

    // And a profile carrying the new state survives a round trip.
    var upgraded = profile
    upgraded.networkRouteMemory = syncNetworkRouteMemoryRecording(
      nil,
      fingerprint: "wifi:192.168.1",
      endpoint: "192.168.1.8",
      at: 1_700_000_100
    )
    upgraded.endpointStates = syncEndpointStatesMarkingFailed(
      profile.endpointStates,
      endpoints: [relayRoute],
      at: 1_700_000_200
    )
    let roundTripped = try JSONDecoder().decode(
      HostConnectionProfile.self,
      from: JSONEncoder().encode(upgraded)
    )
    XCTAssertEqual(roundTripped.networkRouteMemory?.first?.endpoint, "192.168.1.8")
    XCTAssertEqual(
      roundTripped.endpointStates?.first(where: { $0.endpoint == relayRoute })?.consecutiveFailures,
      1
    )
  }

  // MARK: - Relay dial single-flight

  func testSingleFlightGuardBlocksASecondDialForTheSameMachine() {
    var registry = SyncRelayDialRegistry()
    let key = try! XCTUnwrap(syncRelayMachineKey(from: relayRoute + "?ready=2"))

    XCTAssertEqual(key, "relay.ade.app/machine-key")
    let token = registry.acquire(key)
    XCTAssertNotNil(token)
    XCTAssertNil(registry.acquire(key), "a second dial for the same machine is refused")
    XCTAssertNotNil(
      registry.acquire(try! XCTUnwrap(syncRelayMachineKey(from: secondRelayRoute))),
      "a different machine on the same relay is unaffected"
    )

    registry.release(key, token: token!)
    XCTAssertNotNil(registry.acquire(key), "the key is reusable once the dial finishes")
  }

  func testAbandonedDialCannotFreeTheKeyANewAttemptOwns() {
    // A superseded connect attempt unwinds late. Its release must not hand the
    // machine's dial slot away from the attempt that now owns it, and the new
    // attempt must not be refused because the old dial had not unwound yet.
    var registry = SyncRelayDialRegistry()
    let key = "relay.ade.app/machine-key"
    let abandonedToken = try! XCTUnwrap(registry.acquire(key))

    registry.releaseAll()
    let currentToken = try! XCTUnwrap(registry.acquire(key), "a new attempt is not blocked")

    registry.release(key, token: abandonedToken)
    XCTAssertEqual(registry.inFlightKeys, [key], "the stale release is ignored")

    registry.release(key, token: currentToken)
    XCTAssertTrue(registry.inFlightKeys.isEmpty)
  }

  func testTheReadyV2AndLegacyURLsForOneEndpointShareADialKey() {
    XCTAssertEqual(
      syncRelayMachineKey(from: syncRelayReadyV2URL(relayRoute)),
      syncRelayMachineKey(from: syncRelayLegacyURL(relayRoute))
    )
  }

  // MARK: - Ready negotiation deadlines

  func testAcceptedExtendsTheReadyDeadline() {
    var negotiation = SyncRelayReadyNegotiation()
    XCTAssertEqual(
      negotiation.phaseBudgetNanoseconds,
      SyncConnectionRaceTiming.relayAcceptedNegotiationNanoseconds
    )

    XCTAssertEqual(negotiation.receive(.accepted), .interceptedWaiting)
    XCTAssertEqual(
      negotiation.phaseBudgetNanoseconds,
      SyncConnectionRaceTiming.relayReadyAfterAcceptedNanoseconds
    )
    XCTAssertGreaterThan(
      SyncConnectionRaceTiming.relayReadyAfterAcceptedNanoseconds,
      SyncConnectionRaceTiming.relayAcceptedNegotiationNanoseconds
    )

    XCTAssertEqual(negotiation.receive(.ready), .sendHello)
    XCTAssertTrue(negotiation.ready)
  }

  func testAHalfOpenRelayFailsInsideTheRaceBudget() {
    // A relay that accepts and then never bridges must lose the candidate while
    // the race is still running: that is what records the failure against the
    // endpoint and frees its concurrency slot and dial key. If the race budget
    // expired first, the endpoint would never accumulate a failure streak.
    XCTAssertLessThan(
      SyncConnectionRaceTiming.relayReadyAfterAcceptedNanoseconds,
      SyncConnectionRaceTiming.overallBudgetNanoseconds
    )
    XCTAssertGreaterThan(
      SyncConnectionRaceTiming.relayReadyAfterAcceptedNanoseconds,
      SyncConnectionRaceTiming.relayAcceptedNegotiationNanoseconds
    )
  }

  func testReadyBeforeAcceptedIsNotAuthoritative() {
    var negotiation = SyncRelayReadyNegotiation()
    XCTAssertEqual(negotiation.receive(.ready), .ignore)
    XCTAssertFalse(negotiation.ready)
    XCTAssertEqual(negotiation.negotiationWindowExpired(), .retryLegacySocket)
  }

  func testLegacyRedialOnlyHappensForAnEndpointThatNeverSpokeReadyV2() {
    XCTAssertTrue(syncRelayLegacyRedialAllowed(
      acceptedV2Observed: false,
      endpointNegotiatedReadyV2Before: false
    ))
    XCTAssertFalse(
      syncRelayLegacyRedialAllowed(
        acceptedV2Observed: false,
        endpointNegotiatedReadyV2Before: true
      ),
      "a known v2 relay going silent is a fault, not a protocol mismatch"
    )
    XCTAssertFalse(syncRelayLegacyRedialAllowed(
      acceptedV2Observed: true,
      endpointNegotiatedReadyV2Before: false
    ))
  }
}

// MARK: - Scoped mobile cache transport

extension SyncTransportSelectionTests {
  @MainActor
  func testLaneAnswersSurviveRelaunchAndStayWithTheirComputerAndCheckout() throws {
    let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: base) }
    let writer = DatabaseService(baseURL: base)
    let local = LaneDetailAddress(machine: "machine:a", project: "repo", id: "lane", routed: false)
    let other = LaneDetailAddress(machine: "machine:b", project: "repo", id: "lane", routed: false)
    let clone = LaneDetailAddress(machine: "machine:a", project: "repo2", id: "lane", routed: false)
    for (address, signature) in [(local, "old"), (other, "B"), (clone, "C"), (local, "A")] {
      let payload = makeLaneDetail(lane: makeLane(id: "lane", name: signature), signature: signature)
      try writer.cacheLaneDetail(payload, at: address, replicaEpoch: writer.replicaEpoch)
    }
    writer.close()
    let reader = DatabaseService(baseURL: base)
    defer { reader.close() }
    let tagged = workRemoteLaneId(machineKey: "machine:a", laneId: "lane", checkoutProjectId: "repo")
    let routed = LaneDetailAddress(machine: "machine:a", project: "repo", id: tagged, routed: true)
    let reopened = try XCTUnwrap(reader.cachedLaneDetail(at: routed))
    XCTAssertEqual(reopened.signature, "A")
    XCTAssertEqual(reopened.lane.id, tagged)
    XCTAssertEqual(reader.cachedLaneDetail(at: clone)?.signature, "C")
    try reader.removeLaneDetails(machine: "machine:a")
    XCTAssertNil(reader.cachedLaneDetail(at: local))
    XCTAssertNil(reader.cachedLaneDetail(at: clone))
    XCTAssertEqual(reader.cachedLaneDetail(at: other)?.signature, "B")
    let epoch = reader.replicaEpoch
    try reader.resetReplica()
    XCTAssertNil(reader.cachedLaneDetail(at: other))
    XCTAssertThrowsError(try reader.cacheLaneDetail(reopened, at: routed, replicaEpoch: epoch))
  }

  private func makeLane(id: String, name: String) -> LaneSummary {
    LaneSummary(id: id, name: name, description: nil, laneType: "worktree", baseRef: "main", branchRef: "feature/\(id)", worktreePath: "/tmp/\(id)", attachedRootPath: nil, isEditProtected: false, status: LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false), color: nil, icon: nil, tags: [], folder: nil, linearIssue: nil, linearIssueLinks: nil, createdAt: "", archivedAt: nil, devicesOpen: nil)
  }

  private func makeLaneDetail(
    lane: LaneSummary,
    signature: String? = nil
  ) -> LaneDetailPayload {
    LaneDetailPayload(
      lane: lane,
      runtime: LaneRuntimeSummary(
        bucket: "none",
        runningCount: 0,
        awaitingInputCount: 0,
        endedCount: 0,
        sessionCount: 0
      ),
      stateSnapshot: nil,
      conflictStatus: nil,
      overlaps: [],
      syncStatus: nil,
      conflictState: nil,
      recentCommits: [],
      diffChanges: nil,
      stashes: [],
      envInitProgress: nil,
      sessions: [],
      chatSessions: [],
      signature: signature
    )
  }

  @MainActor
  func testNegotiatedMobileCacheInvalidatesWithoutAdoptingReplicaVersions() async throws {
    let keys = ["ade.sync.hostProfile", "ade.sync.hostProfiles"]
    let savedDefaults = keys.map { UserDefaults.standard.data(forKey: $0) }
    keys.forEach { UserDefaults.standard.removeObject(forKey: $0) }
    let (service, database, baseURL) = try makeService()
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false, suspendAutoReconnect: false)
      database.close()
      try? FileManager.default.removeItem(at: baseURL)
      for (key, value) in zip(keys, savedDefaults) {
        UserDefaults.standard.set(value, forKey: key)
      }
    }
    service.beginOutboundEnvelopeCaptureForTesting()
    service.configureConnectedTransportForTesting()
    try service.applyHelloPayloadForTesting([
      "brain": ["deviceId": "cache-host", "deviceName": "Desktop"],
      "serverDbSiteId": "cache-site", "serverDbVersion": 700,
      "features": ["mobileCacheV1": ["enabled": true], "changesetAck": ["enabled": true]],
    ])
    XCTAssertTrue(service.usesMobileCache)
    let previous = service.latestRemoteDbVersionForTesting()
    let proofs = service.proofArtifactsProjectionRevision
    try await service.receiveEnvelopeForTesting(type: "invalidation_batch", payload: [
      "fromDbVersion": 700, "toDbVersion": 701, "tables": ["computer_use_artifacts"], "fullRefresh": false,
    ])
    XCTAssertEqual(service.proofArtifactsProjectionRevision, proofs + 1)
    try await service.receiveEnvelopeForTesting(type: "changeset_batch", payload: [
      "fromDbVersion": previous, "toDbVersion": 702, "changes": [Any](), "serverDbSiteId": "cache-site",
    ])
    XCTAssertEqual(service.latestRemoteDbVersionForTesting(), previous)
    XCTAssertEqual(service.capturedOutboundEnvelopeCountForTesting(type: "changeset_ack"), 0)

    // Another device moves the project host. Its updates must not invalidate
    // this phone's visible checkout while the two selections differ.
    service.setActiveProjectForTesting(projectId: "mine", rootPath: "/mine")
    try await service.receiveEnvelopeForTesting(type: "project_host_changed", payload: [
      "projectId": "other", "rootPath": "/other", "serverDbSiteId": "other-site",
      "serverDbVersion": 88, "features": ["mobileCacheV1": ["enabled": true]],
    ])
    let beforeForeignWrite = service.proofArtifactsProjectionRevision
    try await service.receiveEnvelopeForTesting(type: "invalidation_batch", payload: [
      "fromDbVersion": 88, "toDbVersion": 89, "tables": ["computer_use_artifacts"], "fullRefresh": false,
    ])
    XCTAssertEqual(service.activeProjectId, "mine")
    XCTAssertEqual(service.proofArtifactsProjectionRevision, beforeForeignWrite)
  }

  @MainActor
  func testMissingParentRosterReadWaitsForResumeAndSeparatesEmptyFailureAndStaleScope() async throws {
    let (service, database, baseURL) = try makeService()
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false)
      database.close()
      try? FileManager.default.removeItem(at: baseURL)
    }
    try database.executeSqlForTesting("""
      insert into projects (id, root_path, display_name, default_base_ref, created_at, last_opened_at) values
      ('project-a', '/tmp/a', 'A', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:00.000Z'),
      ('project-b', '/tmp/b', 'B', 'main', '2026-07-22T00:00:00.000Z', '2026-07-22T00:00:01.000Z');
    """)
    service.setActiveProjectForTesting(projectId: "project-a", rootPath: "/tmp/a")
    let roster = try JSONDecoder().decode(RemoteRosterProject.self, from: Data("""
      {"projectId":"project-a","rootPath":"/tmp/a","displayName":"A","booted":true,
       "runningCount":0,"attentionCount":0,"lanes":[],"chatTotal":3,
       "chats":[{"id":"child","laneId":"lane-a","toolType":"codex-chat","status":"idle"}]}
      """.utf8))
    service.applyRosterSnapshot(RemoteRosterSnapshotPayload(seq: 1, projects: [roster]))
    service.configureConnectingTransportForTesting()
    service.setPresentedLink(.resuming)
    service.beginOutboundEnvelopeCaptureForTesting()
    func answer(_ requestId: String, _ chats: [[String: String]]) {
      let rows = chats.map { ["laneId": "lane-a", "toolType": "codex-chat", "status": "idle"].merging($0) { _, new in new } }
      service.completeCapturedRequestForTesting(requestId: requestId, result: [
        "projectId": "project-a", "chats": rows, "hasMore": false, "total": 3,
      ] as [String: Any])
    }
    let scope = MissingParentReadScope(service)
    func nextRosterRequest(after count: Int) async throws -> String {
      var ids: [String] = []
      for _ in 0..<80 where ids.count <= count {
        await Task.yield()
        ids = service.capturedOutboundRequestIdsForTesting(type: "roster_chats_request")
      }
      return try XCTUnwrap(ids.count > count ? ids[count] : nil, "Expected roster read \(count + 1).")
    }

    // A return to the app leaves the link resuming; the read waits for the dial.
    let waiting = Task {
      await service.loadRosterChats(projectId: "project-a", ids: ["parent"], scope: scope)
    }
    for _ in 0..<5 { await Task.yield() }
    XCTAssertEqual(service.capturedOutboundEnvelopeCountForTesting(type: "roster_chats_request"), 0)
    service.configureConnectedTransportForTesting()
    let loadedId = try await nextRosterRequest(after: 0)
    answer(loadedId, [["id": "parent"]])
    let loadedOutcome = await waiting.value
    XCTAssertEqual(loadedOutcome, .loaded)
    XCTAssertTrue(service.rosterProjectsIncludingOlderChats.contains { $0.chats.contains { $0.id == "parent" } })

    // A host's empty answer is final for this task; a dropped request is retryable.
    let empty = Task {
      await service.loadRosterChats(projectId: "project-a", ids: ["deleted"], scope: scope)
    }
    let emptyId = try await nextRosterRequest(after: 1)
    answer(emptyId, [])
    let emptyOutcome = await empty.value
    XCTAssertEqual(emptyOutcome, .unavailable)

    let failed = Task {
      await service.loadRosterChats(projectId: "project-a", ids: ["retry"], scope: scope)
    }
    let failedId = try await nextRosterRequest(after: 2)
    service.failCapturedRequestForTesting(
      requestId: failedId,
      error: NSError(domain: "ADE", code: 14, userInfo: [NSLocalizedDescriptionKey: "Connection dropped."])
    )
    let failedOutcome = await failed.value
    XCTAssertEqual(failedOutcome, .retryable)

    // An older host may include a private identity session and its child in a page.
    let hidden = Task {
      await service.loadRosterChats(projectId: "project-a", ids: ["side"], scope: scope)
    }
    let hiddenId = try await nextRosterRequest(after: 3)
    answer(hiddenId, [["id": "side", "chatSessionId": "identity"], ["id": "identity", "identityKey": "cto"]])
    let hiddenOutcome = await hidden.value
    XCTAssertEqual(hiddenOutcome, .unavailable)
    XCTAssertFalse(service.rosterProjectsIncludingOlderChats.contains { $0.chats.contains { $0.id == "side" } })

    // A read that returns after the open project changed is dropped, not applied.
    let stale = Task {
      await service.loadRosterChats(projectId: "project-a", ids: ["stale-parent"], scope: scope)
    }
    let staleId = try await nextRosterRequest(after: 4)
    service.setActiveProjectForTesting(projectId: "project-b", rootPath: "/tmp/b")
    answer(staleId, [["id": "stale-parent"]])
    let staleOutcome = await stale.value
    XCTAssertEqual(staleOutcome, .unavailable)
    XCTAssertFalse(service.rosterProjectsIncludingOlderChats.contains { $0.chats.contains { $0.id == "stale-parent" } })
  }

  @MainActor
  func testConcurrentProofReadsShareOneScopedRequestWithAnEmptyPhoneCache() async throws {
    let keys = ["ade.sync.hostProfile", "ade.sync.hostProfiles", "ade.sync.remoteCommandDescriptors"]
    let defaults = UserDefaults.standard
    let previous = keys.map { defaults.data(forKey: $0) }
    keys.forEach { defaults.removeObject(forKey: $0) }
    let (service, database, baseURL) = try makeService()
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false, suspendAutoReconnect: false)
      WorkChatProofMetadataCache.shared.removeAll()
      database.close()
      try? FileManager.default.removeItem(at: baseURL)
      for (key, value) in zip(keys, previous) { defaults.set(value, forKey: key) }
    }
    service.beginOutboundEnvelopeCaptureForTesting()
    service.configureConnectedTransportForTesting()
    try service.applyHelloPayloadForTesting([
      "brain": ["deviceId": "win", "deviceName": "Windows"],
      "serverDbSiteId": "test-site", "serverDbVersion": 80,
      "features": ["mobileCacheV1": ["enabled": true]],
    ])
    service.setActiveProjectForTesting(projectId: "checkout", rootPath: "/checkout")
    service.setRemoteCommandDescriptorsForTesting([
      SyncRemoteCommandDescriptor(action: "computerUse.listArtifacts", scope: "project",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, queueable: false, readOnly: true)),
    ])
    let chat = UUID().uuidString
    let key = try XCTUnwrap(service.chatProofRoute(for: chat)?.ownerKey)
    let ids = (0..<5).map { _ in UUID().uuidString }
    let reads = ids.map { _ in
      Task { @MainActor in try await service.fetchChatProofArtifacts(sessionId: chat, maxCacheAge: 15) }
    }
    defer { reads.forEach { $0.cancel() } }
    func requests() -> [String] {
      service.capturedOutboundRequestIdsForTesting(type: "command").filter {
        service.capturedCommandForTesting(requestId: $0)?.action == "computerUse.listArtifacts"
      }
    }
    let deadline = ContinuousClock.now + .seconds(3)
    while requests().isEmpty && ContinuousClock.now < deadline { await Task.yield() }
    let request = try XCTUnwrap(requests().first)
    XCTAssertEqual(service.capturedCommandForTesting(requestId: request)?.projectId, "checkout")
    XCTAssertEqual(service.capturedCommandArgsForTesting(requestId: request)?["ownerId"] as? String, chat)
    service.completeCapturedRequestForTesting(requestId: request, result: ids.map {
      ["id": $0, "uri": "proof/\($0).png", "kind": "screenshot"]
    })
    for read in reads {
      guard case let .loaded(rows) = try await read.value else { return XCTFail("Proof list unavailable") }
      XCTAssertEqual(Set(rows.map(\.id)), Set(ids))
    }
    XCTAssertEqual(requests().count, 1)
    XCTAssertEqual(service.activeProjectId, "checkout")
    XCTAssertEqual(service.workspaceMachineKey, "machine:win")
    XCTAssertEqual(service.chatProofRoute(for: chat)?.ownerKey, key)
    XCTAssertEqual(WorkChatProofMetadataCache.shared.cachedEntry(for: key)?.artifacts.count, 5)
    XCTAssertEqual(service.cachedChatProofArtifacts(sessionId: chat).count, 5)

    // Chat B cites a proof owned by A. A fresh list can replace that media
    // or remove its last owner without leaving B with an obsolete reference.
    let sibling = UUID().uuidString
    let citation = try await service.fetchChatProofArtifact(sessionId: sibling, artifactId: ids[0])
    guard case .found = citation else { return XCTFail("Citation unavailable") }
    XCTAssertEqual(requests().count, 1)
    func refresh(_ rows: [[String: String]]) async throws {
      let count = requests().count
      let task = Task { @MainActor in try await service.fetchChatProofArtifacts(sessionId: chat, force: true) }
      defer { task.cancel() }
      let deadline = ContinuousClock.now + .seconds(3)
      while requests().count == count && ContinuousClock.now < deadline { await Task.yield() }
      let request = try XCTUnwrap(requests().dropFirst(count).first)
      service.completeCapturedRequestForTesting(requestId: request, result: rows)
      guard case .loaded = try await task.value else { return XCTFail("List unavailable") }
    }
    try await refresh([["id": ids[0], "uri": "proof/new.png", "kind": "screenshot"]])
    XCTAssertEqual(service.cachedOwnerProofArtifact(sessionId: sibling, artifactId: ids[0])?.uri, "proof/new.png")
    try await refresh([])
    XCTAssertNil(service.cachedOwnerProofArtifact(sessionId: sibling, artifactId: ids[0]))
    try await refresh([["id": ids[0], "uri": "proof/relinked.png", "kind": "screenshot"]])
    service.setActiveProjectForTesting(projectId: "different", rootPath: "/different")
    XCTAssertTrue(service.cachedChatProofArtifacts(sessionId: chat).isEmpty)
  }

  /// A Lead cites a proof that its helper made on another computer.
  @MainActor
  func testCitedProofIsFoundOnAnotherCopyThenReadOnlyThere() async throws {
    let keys = ["ade.sync.hostProfile", "ade.sync.hostProfiles", "ade.sync.remoteCommandDescriptors"]
    let defaults = UserDefaults.standard
    let previous = keys.map { defaults.data(forKey: $0) }
    keys.forEach { defaults.removeObject(forKey: $0) }
    let (service, database, baseURL) = try makeService()
    let owners = WorkProofOwners()
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false, suspendAutoReconnect: false)
      database.close()
      try? FileManager.default.removeItem(at: baseURL)
      for (key, value) in zip(keys, previous) { defaults.set(value, forKey: key) }
    }
    service.beginOutboundEnvelopeCaptureForTesting()
    service.configureConnectedTransportForTesting()
    try service.applyHelloPayloadForTesting([
      "brain": ["deviceId": "win", "deviceName": "Windows"],
      "serverDbSiteId": "test-site", "serverDbVersion": 80,
      "features": ["mobileCacheV1": ["enabled": true]],
    ])
    service.setActiveProjectForTesting(projectId: "open-project", rootPath: "/open")
    service.setRemoteCommandDescriptorsForTesting([
      SyncRemoteCommandDescriptor(action: "computerUse.listArtifacts", scope: "project",
        policy: SyncRemoteCommandPolicy(viewerAllowed: true, queueable: false, readOnly: true)),
    ])
    func nextRequest(_ type: String, after count: Int = 0) async throws -> String {
      let deadline = ContinuousClock.now + .seconds(3)
      while service.capturedOutboundRequestIdsForTesting(type: type).count <= count, ContinuousClock.now < deadline {
        await Task.yield()
      }
      return try XCTUnwrap(service.capturedOutboundRequestIdsForTesting(type: type).dropFirst(count).first)
    }

    let id = UUID().uuidString
    let helperCopy = WorkProofPeer(
      place: SyncRemoteMachineChat(machineKey: "machine:win", projectId: "helper-project", rootPath: "/helper"),
      machineName: "Windows", tier: 0
    )
    let otherCopy = WorkProofPeer(
      place: SyncRemoteMachineChat(machineKey: "machine:mac", projectId: "mac-project", rootPath: "/mac"),
      machineName: "Mac", tier: 1
    )
    var asked: [String] = []
    let ask: WorkProofOwners.Ask = { peer in
      asked.append(peer.machineName)
      return try await service.readCitedProof(id, at: peer, sessionId: "lead-chat")
    }
    let commandsBefore = service.capturedOutboundRequestIdsForTesting(type: "command").count
    let search = Task { @MainActor in try await owners.find(id, peers: [otherCopy, helperCopy], ask: ask) }
    let request = try await nextRequest("command", after: commandsBefore)
    XCTAssertEqual(service.capturedCommandForTesting(requestId: request)?.projectId, "helper-project")
    XCTAssertEqual(service.capturedCommandArgsForTesting(requestId: request)?["artifactId"] as? String, id)
    service.completeCapturedRequestForTesting(requestId: request, result: [
      ["id": id, "uri": "proof/card.png", "kind": "screenshot"],
    ])
    guard case .found(let owner) = try await search.value else { return XCTFail("The proof was not found") }
    XCTAssertEqual(owner.place, helperCopy.place)
    XCTAssertEqual(asked, ["Windows"], "The helper's copy has it, so no other computer is asked")

    // Known now: the next citation asks nobody.
    let again = try await owners.find(id, peers: [otherCopy, helperCopy], ask: ask)
    XCTAssertEqual(again, .found(owner))
    XCTAssertEqual(asked, ["Windows"])

    // The file comes from the owner's project, not from the open one.
    let filesBefore = service.capturedOutboundRequestIdsForTesting(type: "file_request").count
    let read = Task { @MainActor in
      try await SyncFleetTaskRoute.$chat.withValue(owner.place) {
        try await service.readArtifact(artifactId: id, uri: owner.artifact.uri)
      }
    }
    let fileRequest = try await nextRequest("file_request", after: filesBefore)
    XCTAssertEqual(service.capturedOutboundProjectIdForTesting(requestId: fileRequest), "helper-project")
    service.failCapturedRequestForTesting(requestId: fileRequest, error: CancellationError())
    _ = try? await read.value

    // Another account never sees who had it.
    owners.removeAll()
    XCTAssertNil(owners.owner(of: id))

    // A record that synced without its file stays in the chat's list, and is
    // not the proof: a citation of it looks on the other computers.
    WorkChatProofMetadataCache.shared.removeAll()
    defer { WorkChatProofMetadataCache.shared.removeAll() }
    let listsBefore = service.capturedOutboundRequestIdsForTesting(type: "command").count
    let list = Task { @MainActor in try await service.fetchChatProofArtifacts(sessionId: "lead-chat") }
    let listRequest = try await nextRequest("command", after: listsBefore)
    service.completeCapturedRequestForTesting(requestId: listRequest, result: [
      ["id": id, "uri": "proof/card.png", "kind": "screenshot", "availability": "missing_file"],
      ["id": "here", "uri": "proof/here.png", "kind": "screenshot", "availability": "available"],
    ])
    guard case .loaded(let listed) = try await list.value else { return XCTFail("The list did not load") }
    XCTAssertEqual(Set(listed.map(\.id)), [id, "here"])
    XCTAssertNil(service.cachedOwnerProofArtifact(sessionId: "lead-chat", artifactId: id))
    XCTAssertNil(service.cachedOwnerProofArtifact(sessionId: "other-chat", artifactId: id))
    XCTAssertEqual(service.cachedOwnerProofArtifact(sessionId: "lead-chat", artifactId: "here")?.id, "here")
  }

  @MainActor
  func testCitedProofThatNoCopyHasIsNotAskedForAgainAtOnce() async throws {
    func peer(_ name: String, link: String = "1") -> WorkProofPeer {
      WorkProofPeer(
        place: SyncRemoteMachineChat(machineKey: "machine:\(name)", projectId: "p", rootPath: ""),
        machineName: name, tier: 1, link: link
      )
    }
    let owners = WorkProofOwners()
    var asked: [String] = []
    var failing: Set<String> = ["Mac"]
    let ask: WorkProofOwners.Ask = { peer in
      asked.append(peer.machineName)
      if failing.contains(peer.machineName) { throw URLError(.timedOut) }
      return nil
    }
    let first = try await owners.find("bogus", peers: [peer("Windows"), peer("Mac")], ask: ask)
    XCTAssertEqual(first, .unanswered(machineNames: ["Mac"]))
    failing = []
    // Only the computer that gave no answer is asked again.
    let second = try await owners.find("bogus", peers: [peer("Windows"), peer("Mac")], ask: ask)
    XCTAssertEqual(second, .absent)
    XCTAssertEqual(asked.sorted(), ["Mac", "Mac", "Windows"])
    // On a new connection the proof can be there by now.
    _ = try await owners.find("bogus", peers: [peer("Windows", link: "2"), peer("Mac")], ask: ask)
    XCTAssertEqual(asked.last, "Windows")
  }

  @MainActor
  func testQueuePolicyFollowsItsMachineWhenAnotherCheckoutOpens() throws {
    let defaults = UserDefaults.standard
    let a = UUID().uuidString.lowercased()
    let b = UUID().uuidString.lowercased()
    let keys = ["ade.sync.hostProfile", "ade.sync.hostProfiles", "ade.sync.remoteCommandDescriptors",
                "ade.sync.remoteCommandDescriptorsDigest"]
    let saved = keys.map { defaults.object(forKey: $0) }
    keys.forEach { defaults.removeObject(forKey: $0) }
    let (service, database, baseURL) = try makeService()
    defer {
      service.disconnect(clearCredentials: false, suspendAutoReconnect: false)
      for id in [a, b] { SyncSavedActions.remove("machine:" + id) }
      for (key, value) in zip(keys, saved) { defaults.set(value, forKey: key) }
      database.close()
      try? FileManager.default.removeItem(at: baseURL)
    }
    let action = "lanes.archive"
    func connect(_ machine: String, queueable: Bool) throws -> HostConnectionProfile {
      let descriptor: [String: Any] = [
        "action": action, "scope": "project",
        "policy": ["viewerAllowed": true, "queueable": queueable],
      ]
      try service.applyHelloPayloadForTesting([
        "brain": ["deviceId": machine, "deviceName": "Same name"],
        "features": [
          "mobileCacheV1": ["enabled": true],
          "commandRouting": ["mode": "allowlisted", "actions": [descriptor]],
        ],
      ])
      return try XCTUnwrap(service.loadProfile())
    }
    let first = try connect(a, queueable: true)
    XCTAssertTrue(service.isRemoteActionQueueable(action))
    let second = try connect(b, queueable: false)
    XCTAssertFalse(service.isRemoteActionQueueable(action))
    func offlineLink(_ id: String, profile: HostConnectionProfile) -> MachineConnection {
      MachineConnection(machineKey: "machine:" + id, profile: profile, syncService: service, registry: service.chatThreadRegistry)
    }
    // Neither peer has received a new hello. The persisted policies must
    // still apply to their own computers before either one reconnects.
    XCTAssertEqual(offlineLink(a, profile: first).commandDescriptor(for: action)?.policy.queueable, true)
    XCTAssertEqual(offlineLink(b, profile: second).commandDescriptor(for: action)?.policy.queueable, false)
    XCTAssertEqual(service.workspaceMachineKey, "machine:" + b)
  }

  @MainActor
  func testLaneDetailAddressResolvesNamespacedOpenProjectLaneAndFailsClosed() async throws {
    let defaults = UserDefaults.standard
    let keys = ["ade.sync.hostProfile", "ade.sync.hostProfiles"]
    let saved = keys.map { defaults.object(forKey: $0) }
    keys.forEach { defaults.removeObject(forKey: $0) }
    let (service, database, baseURL) = try makeService()
    service.beginOutboundEnvelopeCaptureForTesting()
    service.configureConnectedTransportForTesting()
    defer {
      service.endOutboundEnvelopeCaptureForTesting()
      service.disconnect(clearCredentials: false, suspendAutoReconnect: false)
      SyncSavedActions.remove("machine:host-lanes")
      for (key, value) in zip(keys, saved) { defaults.set(value, forKey: key) }
      database.close()
      try? FileManager.default.removeItem(at: baseURL)
    }
    try service.applyHelloPayloadForTesting([
      "brain": ["deviceId": "host-lanes", "deviceName": "Desktop"],
      "features": ["crossProjectChat": true],
    ])
    service.seedRemoteProjectCatalogForTesting(["main", "clone"].map { id in
      MobileProjectSummary(
        id: id, displayName: "Repo", rootPath: "/\(id)/Repo", repoOwner: "owner", repoName: "repo",
        laneCount: 2, isAvailable: true, isCached: true
      )
    })
    service.setActiveProjectForTesting(projectId: "main", rootPath: "/main/Repo")
    service.applyRosterSnapshot(RemoteRosterSnapshotPayload(seq: 1, projects: ["main", "clone"].map { id in
      RemoteRosterProject(
        projectId: id, rootPath: "/\(id)/Repo", displayName: "Repo", iconDataUrl: nil, lastOpenedAt: nil,
        booted: true, runningCount: 0, attentionCount: 0,
        lanes: ["lane-\(id)", "lane-both"].map {
          RemoteRosterLane(id: $0, name: $0, color: nil, icon: nil, laneType: "worktree", branchRef: $0)
        },
        chats: [],
        repoOriginUrl: "https://github.com/owner/repo.git"
      )
    }))

    let plain = try service.laneDetailAddress("lane-main")
    XCTAssertEqual(plain, LaneDetailAddress(machine: "machine:host-lanes", project: "main", id: "lane-main", routed: false))

    let openTagged = workRemoteLaneId(machineKey: "machine:host-lanes", laneId: "lane-main")
    let openResolved = try service.laneDetailAddress(openTagged)
    XCTAssertFalse(openResolved.routed)
    XCTAssertEqual(openResolved.machine, "machine:host-lanes")
    XCTAssertEqual(openResolved.project, "main")
    XCTAssertEqual(openResolved.displayId, "lane-main")
    XCTAssertEqual(openResolved.key, plain.key)

    let openExplicit = workRemoteLaneId(machineKey: "machine:host-lanes", laneId: "lane-both", checkoutProjectId: "main")
    let openExplicitResolved = try service.laneDetailAddress(openExplicit)
    XCTAssertFalse(openExplicitResolved.routed)
    XCTAssertEqual(openExplicitResolved.project, "main")
    XCTAssertEqual(openExplicitResolved.displayId, "lane-both")

    let cloneTagged = workRemoteLaneId(machineKey: "machine:host-lanes", laneId: "lane-clone")
    let cloneResolved = try service.laneDetailAddress(cloneTagged)
    XCTAssertTrue(cloneResolved.routed)
    XCTAssertEqual(cloneResolved.project, "clone")

    // Files opened inside a chat must read the selected checkout even when
    // the chat has a different ambient route on this same computer.
    let preview = Task { @MainActor in
      try await SyncFleetTaskRoute.$project.withValue("main") {
        try await service.readLaneProof(artifactId: "proof", uri: "proof/image.png", owner: cloneResolved)
      }
    }
    defer { preview.cancel() }
    let deadline = ContinuousClock.now + .seconds(3)
    while service.capturedOutboundRequestIdsForTesting(type: "file_request").isEmpty && ContinuousClock.now < deadline {
      await Task.yield()
    }
    let requestId = try XCTUnwrap(service.capturedOutboundRequestIdsForTesting(type: "file_request").first)
    XCTAssertEqual(service.capturedOutboundProjectIdForTesting(requestId: requestId), "clone")
    service.completeCapturedRequestForTesting(requestId: requestId, result: [
      "path": "proof/image.png", "size": 1, "encoding": "base64", "isBinary": true, "content": "AQ==",
    ])
    let blob = try await preview.value
    XCTAssertEqual(blob.content, "AQ==")
    XCTAssertEqual(service.activeProjectId, "main")

    // Ambiguous checkout, unknown checkout, and foreign machine must all fail closed.
    XCTAssertThrowsError(try service.laneDetailAddress(workRemoteLaneId(machineKey: "machine:host-lanes", laneId: "lane-both")))
    XCTAssertThrowsError(try service.laneDetailAddress(workRemoteLaneId(machineKey: "machine:host-lanes", laneId: "lane-main", checkoutProjectId: "unknown")))
    XCTAssertThrowsError(try service.laneDetailAddress(workRemoteLaneId(machineKey: "machine:other", laneId: "lane-main")))
  }

  @MainActor
  func testOfflineCliQueuesOnlyTextForItsOwnCloudComputer() throws {
    let cloud = "machine:cli-cloud"
    let local = "machine:cli-desktop"
    let defaultsKey = SyncService.cloudMachineFleetKeysDefaultsKey
    let previous = UserDefaults.standard.object(forKey: defaultsKey)
    UserDefaults.standard.set([cloud], forKey: defaultsKey)
    defer { UserDefaults.standard.set(previous, forKey: defaultsKey) }
    let (service, database, baseURL) = try makeService()
    defer {
      database.close()
      try? FileManager.default.removeItem(at: baseURL)
    }
    service.cloudAccountKeyByFleetKey[cloud] = "account-cloud"
    service.setRemoteMachineChatScope(sessionId: "cli", machineKey: cloud, projectId: "project", projectRootPath: nil)
    let target = try XCTUnwrap(service.cloudCliQueueTarget(sessionId: "cli", machineKey: cloud, attachments: []))
    XCTAssertEqual(target.machineKey, "account-cloud")
    XCTAssertEqual(target.chatId, "cli")
    let file = AgentChatFileRef(path: "/project/file.txt", type: "file")
    XCTAssertNil(service.cloudCliQueueTarget(sessionId: "cli", machineKey: cloud, attachments: [file]))
    XCTAssertNil(service.cloudCliQueueTarget(sessionId: "cli", machineKey: local, attachments: []))

    service.setRemoteMachineChatScope(sessionId: "cli", machineKey: local, projectId: "project", projectRootPath: nil)
    XCTAssertNil(service.cloudCliQueueTarget(sessionId: "cli", machineKey: local, attachments: []))
  }

  @MainActor
  func testOfflineChatCreationStripsFleetScopeAndMigratesLegacyOutboxFailingClosed() async throws {
    let defaults = UserDefaults.standard
    let pendingOpsKey = "ade.sync.pendingOperations"
    let pendingChatsKey = "ade.sync.pendingChatCreations.v1"
    let keys = ["ade.sync.hostProfile", "ade.sync.hostProfiles", pendingOpsKey]
    let saved = keys.map { defaults.object(forKey: $0) }
    let savedChats = ADESharedContainer.defaults.object(forKey: pendingChatsKey)
    keys.forEach { defaults.removeObject(forKey: $0) }
    ADESharedContainer.defaults.removeObject(forKey: pendingChatsKey)
    let (service, database, baseURL) = try makeService()
    defer {
      service.disconnect(clearCredentials: false, suspendAutoReconnect: false)
      SyncSavedActions.remove("machine:host-outbox")
      for (key, value) in zip(keys, saved) { defaults.set(value, forKey: key) }
      ADESharedContainer.defaults.set(savedChats, forKey: pendingChatsKey)
      database.close()
      try? FileManager.default.removeItem(at: baseURL)
    }

    try service.applyHelloPayloadForTesting([
      "brain": ["deviceId": "host-outbox", "deviceName": "Desktop"],
      "features": ["mobileCacheV1": ["enabled": true]],
    ])
    service.setActiveProjectForTesting(projectId: "proj-open", rootPath: "/work/open")
    service.disconnect(clearCredentials: false, suspendAutoReconnect: false)

    let markedProject = syncFleetMarkedProjectId(machineKey: "machine:host-outbox", projectId: "proj-2")
    let taggedLane = workRemoteLaneId(machineKey: "machine:host-outbox", laneId: "lane-2", checkoutProjectId: "proj-2")
    do {
      _ = try await service.createChatSession(
        laneId: taggedLane,
        provider: "claude",
        targetProjectId: markedProject,
        targetProjectRootPath: "/work/proj-2"
      )
      XCTFail("Expected offline chat.create to throw QueuedRemoteCommandError.")
    } catch is QueuedRemoteCommandError {
      // Expected.
    }

    let queued = service.pendingOperationsForTesting()
    XCTAssertEqual(queued.count, 1)
    let queuedCreation = try XCTUnwrap(queued.first)
    XCTAssertEqual(queuedCreation.projectId, "proj-2")
    XCTAssertEqual(queuedCreation.projectRootPath, "/work/proj-2")
    XCTAssertEqual(queuedCreation.fallbackToActiveProjectScope, false)
    XCTAssertEqual(service.pendingChatCreations.first?.projectId, "proj-2")

    struct StoredOp: Codable {
      let id: String
      let kind: String
      let action: String
      let payload: Data
      let queuedAt: String
      let hostId: String?
      let ownerKey: String?
      let projectId: String?
      let projectRootPath: String?
      let fallbackToActiveProjectScope: Bool?
    }
    let storedData = try XCTUnwrap(defaults.data(forKey: pendingOpsKey))
    let storedOps = try JSONDecoder().decode([StoredOp].self, from: storedData)
    let storedArgs = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(storedOps.first).payload) as? [String: Any])
    XCTAssertEqual(storedArgs["laneId"] as? String, "lane-2")
    XCTAssertEqual(try XCTUnwrap(storedOps.first).ownerKey, "machine:host-outbox")

    // Conflicting checkout and ambiguous namespaced lane must fail closed without queueing.
    do {
      _ = try await service.createChatSession(
        laneId: workRemoteLaneId(machineKey: "machine:host-outbox", laneId: "lane-2", checkoutProjectId: "proj-other"),
        provider: "claude",
        targetProjectId: markedProject,
        targetProjectRootPath: "/work/proj-2"
      )
      XCTFail("Expected conflicting checkout to fail closed.")
    } catch is QueuedRemoteCommandError {
      XCTFail("Conflicting checkout must not queue.")
    } catch {
      // Expected.
    }
    do {
      _ = try await service.createChatSession(
        laneId: workRemoteLaneId(machineKey: "machine:host-outbox", laneId: "lane-ambig"),
        provider: "claude"
      )
      XCTFail("Expected ambiguous namespaced lane without project scope to fail closed.")
    } catch is QueuedRemoteCommandError {
      XCTFail("Ambiguous namespaced lane must not queue.")
    } catch {
      // Expected.
    }
    XCTAssertEqual(service.pendingOperationsForTesting().count, 1)

    // Verify persisted outbox migration: unambiguous entries migrate cleanly;
    // ambiguous or contradictory entries are dropped (fail closed).
    func payloadData(_ dict: [String: Any]) throws -> Data {
      try JSONSerialization.data(withJSONObject: dict)
    }
    let legacyEntries: [StoredOp] = [
      StoredOp(
        id: "op-migrate-marked", kind: "command", action: "chat.create",
        payload: try payloadData(["laneId": workRemoteLaneId(machineKey: "machine:host-outbox", laneId: "lane-a", checkoutProjectId: "proj-a")]),
        queuedAt: "2026-12-28T00:00:00Z", hostId: "machine:host-outbox", ownerKey: "machine:host-outbox",
        projectId: syncFleetMarkedProjectId(machineKey: "machine:host-outbox", projectId: "proj-a"),
        projectRootPath: "/work/a", fallbackToActiveProjectScope: true
      ),
      StoredOp(
        id: "op-migrate-legacy-host", kind: "command", action: "chat.create",
        payload: try payloadData(["laneId": "lane-legacy"]),
        queuedAt: "2026-12-28T00:00:00Z", hostId: "host-outbox", ownerKey: nil,
        projectId: syncFleetMarkedProjectId(machineKey: "machine:host-outbox", projectId: "proj-legacy"),
        projectRootPath: "/work/legacy", fallbackToActiveProjectScope: true
      ),
      StoredOp(
        id: "op-drop-missing-owner", kind: "command", action: "chat.create",
        payload: try payloadData(["laneId": "lane-x"]),
        queuedAt: "2026-12-28T00:00:00Z", hostId: nil, ownerKey: nil,
        projectId: syncFleetMarkedProjectId(machineKey: "machine:host-outbox", projectId: "proj-x"),
        projectRootPath: nil, fallbackToActiveProjectScope: true
      ),
      StoredOp(
        id: "op-drop-wrong-owner", kind: "command", action: "chat.create",
        payload: try payloadData(["laneId": "lane-y"]),
        queuedAt: "2026-12-28T00:00:00Z", hostId: "machine:host-outbox", ownerKey: "machine:host-outbox",
        projectId: syncFleetMarkedProjectId(machineKey: "machine:other", projectId: "proj-y"),
        projectRootPath: nil, fallbackToActiveProjectScope: true
      ),
      StoredOp(
        id: "op-drop-ambig-checkout", kind: "command", action: "chat.create",
        payload: try payloadData(["laneId": workRemoteLaneId(machineKey: "machine:host-outbox", laneId: "lane-z")]),
        queuedAt: "2026-12-28T00:00:00Z", hostId: "machine:host-outbox", ownerKey: "machine:host-outbox",
        projectId: nil, projectRootPath: nil, fallbackToActiveProjectScope: true
      ),
      StoredOp(
        id: "op-drop-inferred-checkout", kind: "command", action: "chat.create",
        payload: try payloadData(["laneId": workRemoteLaneId(machineKey: "machine:host-outbox", laneId: "lane-z")]),
        queuedAt: "2026-12-28T00:00:00Z", hostId: "machine:host-outbox", ownerKey: "machine:host-outbox",
        projectId: "proj-open", projectRootPath: "/work/open", fallbackToActiveProjectScope: true
      ),
      StoredOp(
        id: "op-drop-conflict-checkout", kind: "command", action: "chat.create",
        payload: try payloadData(["laneId": workRemoteLaneId(machineKey: "machine:host-outbox", laneId: "lane-c", checkoutProjectId: "proj-2")]),
        queuedAt: "2026-12-28T00:00:00Z", hostId: "machine:host-outbox", ownerKey: "machine:host-outbox",
        projectId: "proj-1", projectRootPath: nil, fallbackToActiveProjectScope: false
      ),
    ]
    defaults.set(try JSONEncoder().encode(legacyEntries), forKey: pendingOpsKey)
    let orphanSnapshot = PendingChatCreation(
      id: "op-drop-missing-owner", projectId: "proj-x", projectRootPath: nil,
      laneId: "lane-x", name: "Orphan", provider: "claude", model: "", queuedAt: "2026-12-28T00:00:00Z"
    )
    ADESharedContainer.defaults.set(try JSONEncoder().encode([orphanSnapshot]), forKey: pendingChatsKey)

    let migrated = service.pendingOperationsForTesting()
    XCTAssertEqual(migrated.map(\.id), ["op-migrate-marked", "op-migrate-legacy-host"])
    XCTAssertEqual(try XCTUnwrap(migrated.first).projectId, "proj-a")
    XCTAssertEqual(try XCTUnwrap(migrated.first).fallbackToActiveProjectScope, false)
    XCTAssertEqual(try XCTUnwrap(migrated.dropFirst().first).projectId, "proj-legacy")
    XCTAssertEqual(try XCTUnwrap(migrated.dropFirst().first).fallbackToActiveProjectScope, false)
    XCTAssertTrue(service.pendingChatCreations.isEmpty)

    let persistedAfterMigration = try JSONDecoder().decode([StoredOp].self, from: try XCTUnwrap(defaults.data(forKey: pendingOpsKey)))
    XCTAssertEqual(persistedAfterMigration.map(\.ownerKey), ["machine:host-outbox", "machine:host-outbox"])
    let firstMigratedArgs = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(persistedAfterMigration.first).payload) as? [String: Any])
    XCTAssertEqual(firstMigratedArgs["laneId"] as? String, "lane-a")
  }

  @MainActor
  private func makeService() throws -> (SyncService, DatabaseService, URL) {
    let baseURL = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: baseURL, withIntermediateDirectories: true)
    let database = DatabaseService(baseURL: baseURL)
    return (SyncService(database: database), database, baseURL)
  }
}
